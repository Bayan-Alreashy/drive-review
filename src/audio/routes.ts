import { canSee, videoCtx, viewerFor } from "../notes/visibility";
import { Hono } from "hono";
import type { AppEnv } from "../core/env";
import { apiError } from "../core/http";
import { requireUser } from "../core/session";
import { rateLimit } from "../core/ratelimit";
import { ID_PATTERN, randomId } from "../core/crypto";
import { getBool, SETTING } from "../core/settings";
import { now } from "../core/time";
import {
  baseMime,
  EXT,
  magicMatches,
  MAX_AUDIO_BYTES,
  MAX_DURATION,
  parseDuration,
  parseRange,
  readCapped,
  type AudioMime,
} from "./format";
import { checkDuration } from "./duration";
import { deleteObjects } from "./cron";
import {
  evictOldUnattached,
  GLOBAL_DAILY_UPLOADS,
  spendTranscriptionSeconds,
  spendUploadSlot,
  TRANSCRIBE_DAILY_SECONDS,
  usageLast24h,
  USER_DAILY_UPLOADS,
} from "./quota";
import { transcribeUpload } from "./transcribe";

/**
 * Voice notes: upload, playback and transcription. Mounted under /api.
 * POST /audio uploads a recording; GET /audio/:noteId streams a note's audio.
 */
export const routes = new Hono<AppEnv>();

routes.post("/audio", requireUser, rateLimit("audio", 20, 600), async (c) => {
  const mime = baseMime(c.req.header("Content-Type"));
  if (!mime) return apiError(c, 415, "unsupported_type", "Use audio/mp4, audio/webm, audio/ogg or audio/mpeg");

  const declared = c.req.header("Content-Length");
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > MAX_AUDIO_BYTES) {
    return apiError(c, 413, "too_large", "Audio is larger than 5 MB");
  }

  const duration = parseDuration(c.req.header("X-Audio-Duration"));
  if (duration === "too_long") return apiError(c, 422, "too_long", "Audio is longer than 3 minutes");
  if (duration === null) return apiError(c, 422, "invalid_input", "X-Audio-Duration must be 0.3 to 180 seconds");

  const bytes = await readCapped(c.req.raw.body, MAX_AUDIO_BYTES);
  if (!bytes) return apiError(c, 413, "too_large", "Audio is larger than 5 MB");
  if (bytes.byteLength < 16) return apiError(c, 422, "invalid_input", "Audio body is empty");
  if (!magicMatches(mime, bytes)) return apiError(c, 415, "unsupported_type", "File content does not match its type");

  const verdict = checkDuration(mime, bytes, duration, MAX_DURATION);
  if (!verdict.ok) return apiError(c, 422, verdict.code, verdict.message);
  const stored = verdict.duration;

  // Account-wide free quotas (KV writes, Workers AI): anyone with a Google
  // account can sign in, so per-user limits alone are not enough.
  const userId = c.get("user")!.id;
  const usage = await usageLast24h(c.env, userId);
  if (usage.mine >= USER_DAILY_UPLOADS || usage.total >= GLOBAL_DAILY_UPLOADS) {
    return apiError(c, 429, "rate_limited", "Daily recording limit reached, try again tomorrow");
  }
  if (!(await spendUploadSlot(c.env, userId))) {
    return apiError(c, 429, "rate_limited", "Daily recording limit reached, try again tomorrow");
  }

  // At most 5 unattached uploads per user: replace the oldest.
  const evicted = await evictOldUnattached(c.env, userId);
  if (evicted.length) await deleteObjects(c.env, evicted);

  let transcribe = await getBool(c.env, SETTING.transcriptionEnabled);
  if (transcribe) {
    transcribe =
      usage.transcribedSeconds < TRANSCRIBE_DAILY_SECONDS && (await spendTranscriptionSeconds(c.env, stored));
  }

  const key = `audio/${randomId()}.${EXT[mime]}`;
  await c.env.AUDIO.put(key, bytes, { httpMetadata: { contentType: mime } });
  try {
    await c.env.DB.prepare(
      `INSERT INTO audio_uploads (key, uploader_id, mime, size, duration, transcript, transcript_status, note_id, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
    )
      .bind(key, userId, mime, bytes.byteLength, stored, transcribe ? "pending" : "disabled", now())
      .run();
  } catch (err) {
    await c.env.AUDIO.delete(key).catch(() => {});
    throw err;
  }

  if (transcribe) c.executionCtx.waitUntil(transcribeUpload(c.env, key, bytes));

  return c.json({ audioKey: key, mime, size: bytes.byteLength, duration: stored }, 201);
});

routes.get("/audio/:noteId", async (c) => {
  const noteId = c.req.param("noteId");
  if (!ID_PATTERN.test(noteId)) return apiError(c, 404, "not_found", "No such audio");

  const row = await c.env.DB.prepare(
    `SELECT a.key, a.mime, a.size, n.author_id, n.video_id FROM notes n JOIN audio_uploads a ON a.key = n.audio_key WHERE n.id = ?`,
  )
    .bind(noteId)
    .first<{ key: string; mime: string; size: number; author_id: string; video_id: string }>();
  if (!row) return apiError(c, 404, "not_found", "No such audio");
  // Same rule as the note itself; hidden means "no such audio".
  const viewer = await viewerFor(c.env, c.get("user"));
  if (!canSee(viewer, row.author_id, await videoCtx(c.env, viewer.mode, row.video_id))) {
    return apiError(c, 404, "not_found", "No such audio");
  }

  const size = row.size;
  const range = parseRange(c.req.header("Range"), size);
  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes", "Cache-Control": "no-store" },
    });
  }

  const obj = await c.env.AUDIO.get(row.key, range ? { range } : undefined);
  if (!obj) return apiError(c, 404, "not_found", "No such audio");

  const mime = (baseMime(row.mime) ?? "audio/mpeg") as AudioMime;
  const ext = row.key.split(".").pop() ?? EXT[mime];
  const disposition = c.req.query("download") === "1" ? "attachment" : "inline";
  const headers = new Headers({
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Content-Disposition": `${disposition}; filename="note-${noteId}.${ext}"`,
    "Cache-Control": "private, no-store",
    ETag: obj.httpEtag,
  });
  if (range) {
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`);
    headers.set("Content-Length", String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(size));
  return new Response(obj.body, { status: 200, headers });
});
