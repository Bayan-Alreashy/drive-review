import { Hono, type Context } from "hono";
import type { AppEnv, Env } from "../core/env";
import { randomId } from "../core/crypto";
import { apiError, readJson } from "../core/http";
import { rateLimit } from "../core/ratelimit";
import { requireRole, requireUser } from "../core/session";
import { DAY, now } from "../core/time";
import { FOLDER_MIME, listFolderFiles, toVideo, type DriveFile } from "../drive/api";
import { folderTree, getStreamMeta, getTrustedFile, keepTrusted, TrustChecker, type FolderTree } from "../drive/trust";
import { folderUrl, isDriveId } from "../drive/links";
import { driveFailure } from "../drive/routes";
import { deleteNotes, deleteNotesWhere } from "./delete";
import { getNote, listNotes, SELECT_NOTE, SELECT_REPLY, toReply, withTags, type NoteRow, type ReplyRow, type Tag } from "./model";
import { hooks, type ReplyCreated } from "../notify/hooks";
import { ctxOf, hasDriveCtx, perms, readScope, rememberCtx, replyPerms, videoCtx, viewerFor, type VideoCtx, type Viewer } from "./visibility";
import { hit } from "../core/ratelimit";
import {
  AUDIO_KEY_RE,
  InvalidInput,
  MAX_BULK_IDS,
  OLDER_THAN_DAYS,
  URGENT_TAG_ID,
  chunk,
  isNoteId,
  isTagId,
  isVideoId,
  parseAt,
  parseBody,
  parseCaption,
  parseColor,
  parseReplyBody,
  parseStatus,
  parseTagIds,
  parseTagName,
  placeholders,
} from "./validate";

/**
 * Notes, tags and deletion. Mounted under /api. Endpoints: docs/API.md, "Notes".
 *
 * Note: no `routes.use(...)` here. Middleware on a sub-app mounted at /api
 * would run for every module's /api routes, so it is attached per route.
 */
export const routes = new Hono<AppEnv>();

type C = Context<AppEnv>;

/** Shared by every write route that a signed-in person triggers by hand (notes, links). */
export const writeLimit = rateLimit("notes", 60, 60);
const staff = requireRole("host", "editor");

const invalid = (c: C, message: string) => apiError(c, 422, "invalid_input", message);
const notFound = (c: C, message = "Not found") => apiError(c, 404, "not_found", message);
const forbidden = (c: C, message = "Not allowed") => apiError(c, 403, "forbidden", message);

/** Turns InvalidInput thrown by the parsers into 422 responses. */
function guard(handler: (c: C) => Promise<Response>) {
  return async (c: C): Promise<Response> => {
    try {
      return await handler(c);
    } catch (err) {
      if (err instanceof InvalidInput) return invalid(c, err.message);
      throw err;
    }
  };
}

async function body(c: C): Promise<Record<string, unknown>> {
  const b = await readJson(c);
  if (!b) throw new InvalidInput("Expected a JSON object body");
  return b;
}

/** 422 unless every tag ID exists (at most 20 IDs, so one statement). */
async function assertTagsExist(env: Env, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const { results } = await env.DB.prepare(`SELECT id FROM tags WHERE id IN (${placeholders(ids.length)})`)
    .bind(...ids)
    .all<{ id: string }>();
  if (results.length !== ids.length) throw new InvalidInput("Unknown tag");
}

/** Notes one video may hold. */
export const MAX_NOTES_PER_VIDEO = 2000;
/** Notes one user may create in 24 hours (account-wide D1 quotas are shared by every member). */
export const MAX_NOTES_PER_USER_DAY = 300;
/** Notes all guests together may write in a day, so new guests cannot multiply the D1 write budget. */
export const GUEST_NOTES_PER_DAY = 1500;

/**
 * Counts toward the caps (replies included: they are rows too), bounded by LIMIT so a full video or a busy user
 * reads at most the cap in rows.
 */
async function capCounts(env: Env, videoId: string, userId: string): Promise<{ video: number; user: number }> {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM (SELECT 1 FROM notes WHERE video_id = ? LIMIT ${MAX_NOTES_PER_VIDEO})) AS video,
       (SELECT COUNT(*) FROM (SELECT 1 FROM notes WHERE author_id = ? AND created_at > ? LIMIT ${MAX_NOTES_PER_USER_DAY})) AS user`,
  )
    .bind(videoId, userId, now() - DAY)
    .first<{ video: number; user: number }>();
  return { video: row?.video ?? 0, user: row?.user ?? 0 };
}

function tagLinkStmt(env: Env, noteId: string, tagIds: string[]) {
  // Guarded by EXISTS so a conditional note insert that inserted nothing adds no links.
  return env.DB.prepare(
    `INSERT OR IGNORE INTO note_tags (note_id, tag_id)
     SELECT ?, id FROM tags WHERE id IN (${placeholders(tagIds.length)}) AND EXISTS (SELECT 1 FROM notes WHERE id = ?)`,
  ).bind(noteId, ...tagIds, noteId);
}

// ---------------------------------------------------------------- notes: read

routes.get(
  "/videos/:videoId/notes",
  guard(async (c) => {
    const videoId = c.req.param("videoId");
    if (!isVideoId(videoId)) return invalid(c, "Bad video ID");
    const tag = c.req.query("tag");
    const status = c.req.query("status");
    if (tag !== undefined && tag !== "" && !isTagId(tag)) return invalid(c, "Bad tag ID");
    const filter = {
      tag: tag || undefined,
      status: status === undefined || status === "" ? undefined : parseStatus(status),
    };
    return c.json({ notes: await listNotes(c.env, videoId, filter, await viewerFor(c.env, c.get("user"))) });
  }),
);

/** Most notes the folder endpoint returns (newest first when cut). */
export const MAX_FOLDER_NOTES = 5000;

/**
 * Everything the folder page needs in one call: the videos, the notes this
 * person may see on them, and per-video counts of those notes. One Drive
 * listing gives owners and parents of every video, so no per-video lookups.
 */
routes.get(
  "/folders/:folderId/notes",
  guard(async (c) => {
    const folderId = c.req.param("folderId");
    if (!isDriveId(folderId)) return apiError(c, 422, "bad_link", "No Drive ID found");
    let files: DriveFile[];
    let folder: { id: string; name: string; driveUrl: string };
    let tree: FolderTree;
    try {
      const check = new TrustChecker(c.env); // one trust budget for the folder and its listing
      const f = await getTrustedFile(c.env, folderId, check);
      if (f.mimeType !== FOLDER_MIME) return apiError(c, 422, "bad_link", "Not a folder");
      folder = { id: f.id, name: f.name, driveUrl: folderUrl(f.id) };
      files = await keepTrusted(c.env, f, await listFolderFiles(c.env, f.id), check);
      tree = await folderTree(c.env, f, check);
    } catch (err) {
      return driveFailure(c, err);
    }
    const viewer = await viewerFor(c.env, c.get("user"));
    const ctx = new Map<string, VideoCtx>();
    for (const f of files) {
      const x = ctxOf(f);
      ctx.set(f.id, x);
      // Stand-ins for shortcuts carry no owners/parents: never cache them as "nobody".
      if (hasDriveCtx(f)) rememberCtx(f.id, x);
    }

    // Each chunk's newest notes (one past the cap), then the newest overall.
    // People who can only see their own notes are filtered in SQL.
    const scope = readScope(viewer);
    const rows: NoteRow[] = [];
    if (scope !== "none") {
      for (const part of chunk(files.map((f) => f.id), 90)) {
        const own = scope ? " AND n.author_id = ?" : "";
        const { results } = await c.env.DB.prepare(
          `${SELECT_NOTE} WHERE n.video_id IN (${placeholders(part.length)}) AND n.parent_id IS NULL${own} ORDER BY n.created_at DESC LIMIT ${MAX_FOLDER_NOTES + 1}`,
        )
          .bind(...part, ...(scope ? [scope] : []))
          .all<NoteRow>();
        rows.push(...results);
      }
    }
    const visible = rows.filter((r) => perms(viewer, r.author_id, ctx.get(r.video_id)!).see);
    visible.sort((a, b) => b.created_at - a.created_at);
    const truncated = visible.length > MAX_FOLDER_NOTES;
    const kept = visible.slice(0, MAX_FOLDER_NOTES);

    const order = new Map(files.map((f, i) => [f.id, i]));
    kept.sort((a, b) => order.get(a.video_id)! - order.get(b.video_id)! || a.at_seconds - b.at_seconds || a.created_at - b.created_at);
    const notes = await withTags(c.env, kept, (id) => ctx.get(id)!, viewer);

    const summary: Record<string, { open: number; urgent: number; total: number }> = {};
    for (const f of files) summary[f.id] = { open: 0, urgent: 0, total: 0 };
    for (const n of notes) {
      const s = summary[n.videoId]!;
      s.total++;
      if (n.status === "open") {
        s.open++;
        if (n.tags.some((t) => t.id === URGENT_TAG_ID)) s.urgent++;
      }
    }
    return c.json({ folder, videos: files.map(toVideo), notes, summary, truncated, subfolders: tree.subfolders, parent: tree.parent });
  }),
);

// --------------------------------------------------------------- notes: write

routes.post(
  "/videos/:videoId/notes",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const videoId = c.req.param("videoId");
    if (!isVideoId(videoId)) return invalid(c, "Bad video ID");
    const b = await body(c);
    const user = c.get("user")!;
    const at = parseAt(b.at);
    const tagIds = b.tagIds === undefined ? [] : parseTagIds(b.tagIds);
    if (b.kind !== "text" && b.kind !== "audio") return invalid(c, "kind must be text or audio");
    const text = b.kind === "text" ? parseBody(b.body) : null;
    const caption = b.kind === "audio" ? parseCaption(b.body) : null;
    if (b.kind === "audio" && (typeof b.audioKey !== "string" || !AUDIO_KEY_RE.test(b.audioKey))) {
      return invalid(c, "Bad audioKey");
    }
    await assertTagsExist(c.env, tagIds);

    const caps = await capCounts(c.env, videoId, user.id);
    if (caps.user >= MAX_NOTES_PER_USER_DAY) {
      return apiError(c, 429, "rate_limited", `At most ${MAX_NOTES_PER_USER_DAY} notes per user in 24 hours`);
    }
    if (caps.video >= MAX_NOTES_PER_VIDEO) {
      return invalid(c, `This video already has the maximum of ${MAX_NOTES_PER_VIDEO} notes`);
    }
    if (user.guest && !(await hit(c.env, "guest-notes:all", GUEST_NOTES_PER_DAY, DAY))) {
      return apiError(c, 429, "rate_limited", "Too many notes without an account today; sign in with Google to continue");
    }
    // Only trusted videos the service account can read (cached per isolate, like the stream route).
    try {
      if (!(await getStreamMeta(c.env, videoId))) return apiError(c, 415, "not_video", "This file is not a video");
    } catch (err) {
      return driveFailure(c, err);
    }

    const id = randomId();
    const t = now();
    const db = c.env.DB;
    const stmts: D1PreparedStatement[] = [];

    if (b.kind === "text") {
      stmts.push(
        db.prepare(
          `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
           VALUES (?, ?, ?, 'text', ?, NULL, 'open', ?, ?, ?, ?)`,
        ).bind(id, videoId, at, text, user.id, user.name, t, t),
      );
    } else {
      const key = b.audioKey as string;
      // Insert only if the upload is the caller's and unattached, then attach it, atomically.
      stmts.push(
        db.prepare(
          `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
           SELECT ?, ?, ?, 'audio', ?, ?, 'open', ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM audio_uploads WHERE key = ? AND uploader_id = ? AND note_id IS NULL)`,
        ).bind(id, videoId, at, caption, key, user.id, user.name, t, t, key, user.id),
        db.prepare(
          `UPDATE audio_uploads SET note_id = ?
           WHERE key = ? AND uploader_id = ? AND note_id IS NULL AND EXISTS (SELECT 1 FROM notes WHERE id = ?)`,
        ).bind(id, key, user.id, id),
      );
    }
    if (tagIds.length) stmts.push(tagLinkStmt(c.env, id, tagIds));

    const [ins] = await db.batch(stmts);
    if (!ins?.meta.changes) return invalid(c, "audioKey is not an unattached upload of yours");
    return c.json({ note: await getNote(c.env, id, await viewerFor(c.env, user)) }, 201);
  }),
);

routes.patch(
  "/notes/:id",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isNoteId(id)) return invalid(c, "Bad note ID");
    // Replies have their own routes: here they answer like a missing note.
    const row = await c.env.DB.prepare("SELECT author_id, video_id, kind FROM notes WHERE id = ? AND parent_id IS NULL")
      .bind(id)
      .first<{ author_id: string; video_id: string; kind: "text" | "audio" }>();
    if (!row) return notFound(c, "Note not found");
    const user = c.get("user")!;
    const viewer = await viewerFor(c.env, user);
    const p = perms(viewer, row.author_id, await videoCtx(c.env, viewer.mode, row.video_id));
    if (!p.see) return notFound(c, "Note not found");
    const b = await body(c);
    const mayEdit = p.edit;
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    let tagIds: string[] | null = null;

    if (b.body !== undefined) {
      if (!mayEdit) return forbidden(c, "Only the author can edit this note");
      sets.push("body = ?");
      params.push(row.kind === "text" ? parseBody(b.body) : parseCaption(b.body));
    }
    if (b.at !== undefined) {
      if (!mayEdit) return forbidden(c, "Only the author can edit this note");
      sets.push("at_seconds = ?");
      params.push(parseAt(b.at));
    }
    if (b.status !== undefined) {
      if (!p.status) return forbidden(c, "Not allowed to change the status of this note");
      // Who closed or reopened it (only on a real change; the RHS reads the old status).
      const st = parseStatus(b.status);
      sets.push(
        "status_by = CASE WHEN status <> ? THEN ? ELSE status_by END",
        "status_at = CASE WHEN status <> ? THEN ? ELSE status_at END",
        "status = ?",
      );
      params.push(st, user.id, st, now(), st);
    }
    if (b.tagIds !== undefined) {
      if (!mayEdit) return forbidden(c, "Only the author can change tags");
      tagIds = parseTagIds(b.tagIds);
      await assertTagsExist(c.env, tagIds);
    }
    if (!sets.length && tagIds === null) return invalid(c, "Nothing to change");

    const db = c.env.DB;
    const stmts: D1PreparedStatement[] = [
      db.prepare(`UPDATE notes SET ${[...sets, "updated_at = ?"].join(", ")} WHERE id = ?`).bind(...params, now(), id),
    ];
    if (tagIds !== null) {
      stmts.push(db.prepare("DELETE FROM note_tags WHERE note_id = ?").bind(id));
      if (tagIds.length) stmts.push(tagLinkStmt(c.env, id, tagIds));
    }
    await db.batch(stmts);
    const note = await getNote(c.env, id, viewer);
    return note ? c.json({ note }) : notFound(c, "Note not found");
  }),
);

routes.delete(
  "/notes/:id",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isNoteId(id)) return invalid(c, "Bad note ID");
    const row = await c.env.DB.prepare("SELECT author_id, video_id FROM notes WHERE id = ? AND parent_id IS NULL")
      .bind(id)
      .first<{ author_id: string; video_id: string }>();
    if (!row) return notFound(c, "Note not found");
    const viewer = await viewerFor(c.env, c.get("user"));
    const p = perms(viewer, row.author_id, await videoCtx(c.env, viewer.mode, row.video_id));
    if (!p.see) return notFound(c, "Note not found");
    if (!p.del) return forbidden(c, "Not allowed to delete this note");
    return c.json({ deleted: await deleteNotes(c.env, [id]) });
  }),
);

/** Most distinct videos one `{ ids }` request may span outside "editors" mode (one Drive lookup each). */
export const MAX_BULK_VIDEOS = 20;

/** 1..MAX_BULK_IDS note IDs, deduplicated; 422 otherwise. */
function parseIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_BULK_IDS || !v.every(isNoteId)) {
    throw new InvalidInput(`ids must be 1..${MAX_BULK_IDS} note IDs`);
  }
  return [...new Set(v as string[])];
}

/**
 * The response to send when the caller lacks `need` on any existing note in
 * `ids`, or null when every existing note is allowed. The host holds every
 * permission. Unknown IDs and reply IDs are ignored (the bulk writes skip replies too). Outside "editors" mode other people's
 * notes may span at most MAX_BULK_VIDEOS videos (one Drive lookup each).
 */
async function bulkDenied(c: C, viewer: Viewer, ids: string[], need: "del" | "status", message: string): Promise<Response | null> {
  const user = viewer.user!;
  if (user.role === "host") return null;
  const rows: { author_id: string; video_id: string }[] = [];
  for (const part of chunk(ids, 90)) {
    const { results } = await c.env.DB.prepare(`SELECT author_id, video_id FROM notes WHERE id IN (${placeholders(part.length)}) AND parent_id IS NULL`)
      .bind(...part)
      .all<{ author_id: string; video_id: string }>();
    rows.push(...results);
  }
  const others = rows.filter((r) => r.author_id !== user.id);
  const videos = [...new Set(others.map((r) => r.video_id))];
  if (viewer.mode !== "editors" && videos.length > MAX_BULK_VIDEOS) {
    return apiError(c, 422, "too_many_videos", `At most ${MAX_BULK_VIDEOS} videos per request`);
  }
  const ctx = new Map<string, VideoCtx>();
  for (const v of videos) ctx.set(v, await videoCtx(c.env, viewer.mode, v));
  if (others.some((r) => !perms(viewer, r.author_id, ctx.get(r.video_id)!)[need])) return forbidden(c, message);
  return null;
}

/**
 * Bulk delete. The host: any notes. Everyone else: only notes they may delete
 * (their own, or every note on a video they are staff for).
 * - `{ ids }`: any existing note the caller may not delete gives 403 and
 *   nothing is deleted. Unknown IDs and reply IDs are ignored; a note's
 *   replies go with it.
 * - `{ videoId, all: true }`: staff for that video delete all its notes,
 *   anyone else only their own. Each request deletes at most REQUEST_ROUNDS
 *   rounds of 90 and answers `{ deleted, more }`; repeat while `more`.
 * - `{ olderThanDays }`: host only.
 */
routes.post(
  "/notes/delete",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const b = await body(c);
    const user = c.get("user")!;
    const isHost = user.role === "host";
    const viewer = await viewerFor(c.env, user);

    if (b.ids !== undefined) {
      const ids = parseIds(b.ids);
      const denied = await bulkDenied(c, viewer, ids, "del", "You can only delete notes you are allowed to delete");
      if (denied) return denied;
      return c.json({ deleted: await deleteNotes(c.env, ids) });
    }

    if (b.videoId !== undefined || b.all !== undefined) {
      if (!isVideoId(b.videoId) || b.all !== true) return invalid(c, "Send { videoId, all: true }");
      const videoId = b.videoId as string;
      // Staff for the video may delete a note by anyone, so they clear it all; others only their own.
      const everyone = isHost || perms(viewer, "", await videoCtx(c.env, viewer.mode, videoId)).del;
      const own = everyone ? "" : " AND author_id = ?";
      const ownParam = everyone ? [] : [user.id];
      // At most a few rounds per request; the caller repeats while `more` is true.
      const res = await deleteNotesWhere(c.env, `video_id = ?${own}`, [videoId, ...ownParam]);
      if (!everyone) {
        // "All my notes on this video" covers the caller's own replies under other people's notes too.
        await c.env.DB.prepare("DELETE FROM notes WHERE video_id = ? AND author_id = ? AND parent_id IS NOT NULL").bind(videoId, user.id).run();
      }
      return c.json(res);
    }

    if (b.olderThanDays !== undefined) {
      if (!isHost) return forbidden(c, "Only the host can delete notes by age");
      const days = b.olderThanDays;
      if (!(OLDER_THAN_DAYS as readonly unknown[]).includes(days)) return invalid(c, "olderThanDays must be 30, 60 or 90");
      const cutoff = now() - (days as number) * DAY;
      if (b.dryRun === true) {
        // Count only, so the confirmation can say how many notes would go.
        const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE created_at < ? AND parent_id IS NULL")
          .bind(cutoff)
          .first<{ n: number }>();
        return c.json({ count: row?.n ?? 0 });
      }
      return c.json(await deleteNotesWhere(c.env, "created_at < ?", [cutoff]));
    }

    return invalid(c, "Send ids, { videoId, all: true } or olderThanDays");
  }),
);

/**
 * Bulk open/done. Same rules as `{ ids }` above: any existing note the caller
 * may not change gives 403 and nothing changes; unknown IDs and reply IDs are ignored.
 * At most 6 UPDATE statements (chunks of 90), sent as one batch.
 */
routes.post(
  "/notes/status",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const b = await body(c);
    const ids = parseIds(b.ids);
    const status = parseStatus(b.status);
    const viewer = await viewerFor(c.env, c.get("user"));
    const denied = await bulkDenied(c, viewer, ids, "status", "You can only change the status of notes you are allowed to");
    if (denied) return denied;
    const t = now();
    const by = c.get("user")!.id;
    const res = await c.env.DB.batch(
      chunk(ids, 90).map((part) =>
        c.env.DB.prepare(
          `UPDATE notes SET status_by = CASE WHEN status <> ?1 THEN ?2 ELSE status_by END,
             status_at = CASE WHEN status <> ?1 THEN ?3 ELSE status_at END, status = ?1, updated_at = ?3
           WHERE id IN (${part.map((_, i) => `?${i + 4}`).join(", ")}) AND parent_id IS NULL`,
        ).bind(status, by, t, ...part),
      ),
    );
    return c.json({ updated: res.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0) });
  }),
);

// ------------------------------------------------------------------- replies

/** The request's execution context, or null (tests and some callers have none). */
function execCtx(c: C): ExecutionContext | null {
  try {
    return c.executionCtx as ExecutionContext;
  } catch {
    return null;
  }
}

/**
 * Reply to a note. Anyone who sees the note may reply (guests included: they
 * see their own notes). Hidden or missing note: 404. Replying to a reply: 422
 * when the caller may see that reply, 404 otherwise.
 */
routes.post(
  "/notes/:id/replies",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isNoteId(id)) return invalid(c, "Bad note ID");
    const text = parseReplyBody((await body(c)).body);
    const user = c.get("user")!;
    const row = await c.env.DB.prepare(
      `SELECT n.author_id, n.video_id, n.body, n.parent_id, p.author_id AS parent_author
       FROM notes n LEFT JOIN notes p ON p.id = n.parent_id WHERE n.id = ?`,
    )
      .bind(id)
      .first<{ author_id: string; video_id: string; body: string | null; parent_id: string | null; parent_author: string | null }>();
    if (!row) return notFound(c, "Note not found");
    const viewer = await viewerFor(c.env, user);
    const ctx = await videoCtx(c.env, viewer.mode, row.video_id);
    if (row.parent_id) {
      if (!row.parent_author || !replyPerms(viewer, row.author_id, row.parent_author, ctx).see) return notFound(c, "Note not found");
      return invalid(c, "A reply cannot be replied to");
    }
    if (!perms(viewer, row.author_id, ctx).see) return notFound(c, "Note not found");

    const caps = await capCounts(c.env, row.video_id, user.id);
    if (caps.user >= MAX_NOTES_PER_USER_DAY) {
      return apiError(c, 429, "rate_limited", `At most ${MAX_NOTES_PER_USER_DAY} notes per user in 24 hours`);
    }
    if (caps.video >= MAX_NOTES_PER_VIDEO) {
      return invalid(c, `This video already has the maximum of ${MAX_NOTES_PER_VIDEO} notes`);
    }
    if (user.guest && !(await hit(c.env, "guest-notes:all", GUEST_NOTES_PER_DAY, DAY))) {
      return apiError(c, 429, "rate_limited", "Too many notes without an account today; sign in with Google to continue");
    }
    const replyId = randomId();
    const t = now();
    // Copies the parent's video and time; inserts nothing if the parent went away meanwhile.
    const ins = await c.env.DB.prepare(
      `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at, parent_id)
       SELECT ?, video_id, at_seconds, 'text', ?, NULL, 'open', ?, ?, ?, ?, id FROM notes WHERE id = ? AND parent_id IS NULL`,
    )
      .bind(replyId, text, user.id, user.name, t, t, id)
      .run();
    if (!ins.meta.changes) return notFound(c, "Note not found");
    const replyRow: ReplyRow = { id: replyId, parent_id: id, body: text, author_id: user.id, author_name: user.name, created_at: t, updated_at: t };
    const reply = toReply(replyRow, row.author_id, viewer, ctx);

    const event: ReplyCreated = {
      parent: { id, videoId: row.video_id, authorId: row.author_id, body: row.body },
      reply: { id: replyId, noteId: id, body: text, author: reply.author, createdAt: t },
    };
    // The reply is stored: nothing the hook does (a sync throw or a rejection) may fail this request.
    const ectx = execCtx(c);
    const done = new Promise<void>((resolve) => resolve(hooks.onReplyCreated(c.env, ectx, event))).catch((err: unknown) =>
      console.error("onReplyCreated failed", err),
    );
    if (ectx) ectx.waitUntil(done);
    else await done;
    return c.json({ reply }, 201);
  }),
);

/** A reply with its parent's author and video, or null when the ID is not a reply. */
async function replyRow(env: Env, id: string) {
  return env.DB.prepare(
    `SELECT r.author_id, r.video_id, p.author_id AS parent_author
     FROM notes r JOIN notes p ON p.id = r.parent_id WHERE r.id = ?`,
  )
    .bind(id)
    .first<{ author_id: string; video_id: string; parent_author: string }>();
}

routes.patch(
  "/replies/:id",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isNoteId(id)) return invalid(c, "Bad reply ID");
    const row = await replyRow(c.env, id);
    if (!row) return notFound(c, "Reply not found");
    const viewer = await viewerFor(c.env, c.get("user"));
    const ctx = await videoCtx(c.env, viewer.mode, row.video_id);
    const p = replyPerms(viewer, row.author_id, row.parent_author, ctx);
    if (!p.see) return notFound(c, "Reply not found");
    if (!p.edit) return forbidden(c, "Only the author can edit this reply");
    const text = parseReplyBody((await body(c)).body);
    await c.env.DB.prepare("UPDATE notes SET body = ?, updated_at = ? WHERE id = ? AND parent_id IS NOT NULL").bind(text, now(), id).run();
    const r = await c.env.DB.prepare(`${SELECT_REPLY} WHERE id = ? AND parent_id IS NOT NULL`).bind(id).first<ReplyRow>();
    if (!r) return notFound(c, "Reply not found");
    return c.json({ reply: toReply(r, row.parent_author, viewer, ctx) });
  }),
);

routes.delete(
  "/replies/:id",
  requireUser,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isNoteId(id)) return invalid(c, "Bad reply ID");
    const row = await replyRow(c.env, id);
    if (!row) return notFound(c, "Reply not found");
    const viewer = await viewerFor(c.env, c.get("user"));
    const p = replyPerms(viewer, row.author_id, row.parent_author, await videoCtx(c.env, viewer.mode, row.video_id));
    if (!p.see) return notFound(c, "Reply not found");
    if (!p.del) return forbidden(c, "Not allowed to delete this reply");
    const res = await c.env.DB.prepare("DELETE FROM notes WHERE id = ? AND parent_id IS NOT NULL").bind(id).run();
    if (!res.meta.changes) return notFound(c, "Reply not found");
    return c.json({ deleted: 1 });
  }),
);

// ------------------------------------------------------------------------ tags

async function nameTaken(env: Env, name: string, exceptId?: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT id FROM tags WHERE name = ? AND id != ?")
    .bind(name, exceptId ?? "")
    .first();
  return !!row;
}

const isUniqueError = (err: unknown) => err instanceof Error && /UNIQUE constraint failed/i.test(err.message);

routes.get("/tags", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, name, color FROM tags ORDER BY created_at, rowid").all<Tag>();
  return c.json({ tags: results });
});

routes.post(
  "/tags",
  staff,
  writeLimit,
  guard(async (c) => {
    const b = await body(c);
    const name = parseTagName(b.name);
    const color = parseColor(b.color);
    if (await nameTaken(c.env, name)) return apiError(c, 409, "tag_exists", "A tag with this name exists");
    const tag: Tag = { id: randomId(), name, color };
    try {
      await c.env.DB.prepare("INSERT INTO tags (id, name, color, created_at) VALUES (?, ?, ?, ?)")
        .bind(tag.id, name, color, now())
        .run();
    } catch (err) {
      if (isUniqueError(err)) return apiError(c, 409, "tag_exists", "A tag with this name exists");
      throw err;
    }
    return c.json({ tag }, 201);
  }),
);

routes.patch(
  "/tags/:id",
  staff,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isTagId(id)) return invalid(c, "Bad tag ID");
    const current = await c.env.DB.prepare("SELECT id, name, color FROM tags WHERE id = ?").bind(id).first<Tag>();
    if (!current) return notFound(c, "Tag not found");
    const b = await body(c);
    if (b.name === undefined && b.color === undefined) return invalid(c, "Nothing to change");
    const name = b.name === undefined ? current.name : parseTagName(b.name);
    const color = b.color === undefined ? current.color : parseColor(b.color);
    if (await nameTaken(c.env, name, id)) return apiError(c, 409, "tag_exists", "A tag with this name exists");
    try {
      await c.env.DB.prepare("UPDATE tags SET name = ?, color = ? WHERE id = ?").bind(name, color, id).run();
    } catch (err) {
      if (isUniqueError(err)) return apiError(c, 409, "tag_exists", "A tag with this name exists");
      throw err;
    }
    return c.json({ tag: { id, name, color } });
  }),
);

routes.delete(
  "/tags/:id",
  staff,
  writeLimit,
  guard(async (c) => {
    const id = c.req.param("id");
    if (!isTagId(id)) return invalid(c, "Bad tag ID");
    const [, res] = await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM note_tags WHERE tag_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM tags WHERE id = ?").bind(id),
    ]);
    if (!res?.meta.changes) return notFound(c, "Tag not found");
    return c.json({ ok: true });
  }),
);

// ----------------------------------------------------------------------- usage

routes.get("/admin/usage", requireRole("host"), async (c) => {
  const res = await c.env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM notes WHERE parent_id IS NULL) AS notes,
            (SELECT COUNT(*) FROM notes WHERE parent_id IS NOT NULL) AS replies,
            (SELECT COUNT(*) FROM audio_uploads) AS audioFiles,
            (SELECT COALESCE(SUM(size), 0) FROM audio_uploads) AS audioBytes`,
  ).all<{ notes: number; replies: number; audioFiles: number; audioBytes: number }>();
  const row = res.results[0] ?? { notes: 0, replies: 0, audioFiles: 0, audioBytes: 0 };
  const d1Bytes = (res.meta as { size_after?: number }).size_after;
  return c.json({ ...row, ...(typeof d1Bytes === "number" ? { d1Bytes } : {}) });
});

