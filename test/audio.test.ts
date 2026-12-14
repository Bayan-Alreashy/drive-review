import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomId } from "../src/core/crypto";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { whisper, cleanTranscript } from "../src/audio/transcribe";
import { toBase64 } from "../src/audio/transcribe";
import { parseRange } from "../src/audio/format";
import { checkDuration, probeDuration } from "../src/audio/duration";
import { dailyJob } from "../src/audio/cron";
import { MAX_UNATTACHED_PER_USER, USER_DAILY_UPLOADS } from "../src/audio/quota";
import { call, freezeClock, loginAs, type Jar } from "./helpers";

// Workers AI is never reachable from tests: fail loudly if a test forgets to mock it.
beforeEach(() => {
  vi.spyOn(whisper, "run").mockRejectedValue(new Error("unexpected Workers AI call in test"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await setSetting(env, SETTING.transcriptionEnabled, "1");
  invalidateSettingsCache();
});

const HEADERS = {
  webm: [0x1a, 0x45, 0xdf, 0xa3],
  mp4: [0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20],
  ogg: [0x4f, 0x67, 0x67, 0x53],
  id3: [0x49, 0x44, 0x33, 0x04],
  sync: [0xff, 0xfb, 0x90, 0x64],
};

// Big enough that the default declared duration implies a believable bitrate.
function audioBytes(head: number[], size = 12_000): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < b.length; i++) b[i] = (i * 31 + 7) & 0xff;
  b.set(head, 0);
  return b;
}

async function freshUser(): Promise<{ jar: Jar; sub: string }> {
  const sub = `u${randomId(8)}`;
  return { jar: await loginAs({ sub, email: `${sub}@example.test` }), sub };
}

function upload(jar: Jar | undefined, body: BodyInit, type: string, duration: string | null = "1.5", extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { "Content-Type": type, ...extra };
  if (duration !== null) headers["X-Audio-Duration"] = duration;
  return call("/api/audio", { method: "POST", body, headers, jar });
}

async function errCode(r: Response): Promise<string> {
  return ((await r.json()) as { error: { code: string } }).error.code;
}

function mockWhisper(result: unknown) {
  return vi.spyOn(whisper, "run").mockResolvedValue(result as never);
}

async function row(key: string) {
  return env.DB.prepare("SELECT * FROM audio_uploads WHERE key = ?").bind(key).first<{
    key: string;
    uploader_id: string;
    mime: string;
    size: number;
    duration: number;
    transcript: string | null;
    transcript_status: string;
    note_id: string | null;
  }>();
}

describe("POST /api/audio validation", () => {
  it("requires sign-in", async () => {
    const r = await upload(undefined, audioBytes(HEADERS.webm), "audio/webm");
    expect(r.status).toBe(401);
    expect(await errCode(r)).toBe("login_required");
  });

  it("rejects unsupported and missing types", async () => {
    const { jar } = await freshUser();
    for (const t of ["video/webm", "audio/wav", "application/octet-stream", ""]) {
      const r = await upload(jar, audioBytes(HEADERS.webm), t);
      expect(r.status, t).toBe(415);
      expect(await errCode(r)).toBe("unsupported_type");
    }
  });

  it("rejects content whose magic bytes do not match the declared type", async () => {
    const { jar } = await freshUser();
    const cases: [number[], string][] = [
      [HEADERS.ogg, "audio/webm"],
      [HEADERS.webm, "audio/mp4"],
      [HEADERS.mp4, "audio/ogg"],
      [[0x3c, 0x68, 0x74, 0x6d, 0x6c], "audio/mpeg"], // "<html"
    ];
    for (const [head, type] of cases) {
      const r = await upload(jar, audioBytes(head), type);
      expect(r.status, type).toBe(415);
      expect(await errCode(r)).toBe("unsupported_type");
    }
  });

  it("rejects bodies over 5 MB, with or without Content-Length", async () => {
    const { jar } = await freshUser();
    const big = audioBytes(HEADERS.webm, 5 * 1024 * 1024 + 1);
    const r = await upload(jar, big, "audio/webm");
    expect(r.status).toBe(413);
    expect(await errCode(r)).toBe("too_large");

    const stream = new ReadableStream<Uint8Array>({
      start(ctl) {
        for (let i = 0; i < 6; i++) ctl.enqueue(audioBytes(i === 0 ? HEADERS.webm : [], 1024 * 1024));
        ctl.close();
      },
    });
    const r2 = await call("/api/audio", {
      method: "POST",
      body: stream,
      headers: { "Content-Type": "audio/webm", "X-Audio-Duration": "3" },
      jar,
      // @ts-expect-error duplex is required by fetch for stream bodies
      duplex: "half",
    });
    expect(r2.status).toBe(413);
  });

  it("checks X-Audio-Duration", async () => {
    const { jar } = await freshUser();
    const bytes = audioBytes(HEADERS.webm);
    expect(await errCode(await upload(jar, bytes, "audio/webm", "180.5"))).toBe("too_long");
    for (const d of [null, "0.1", "abc", "-3", "NaN", "1e3"]) {
      const r = await upload(jar, bytes, "audio/webm", d);
      expect(r.status, String(d)).toBe(422);
      expect(await errCode(r)).toBe("invalid_input");
    }
  });

  it("rejects an empty body", async () => {
    const { jar } = await freshUser();
    const r = await upload(jar, new Uint8Array(0), "audio/webm");
    expect(r.status).toBe(422);
    expect(await errCode(r)).toBe("invalid_input");
  });
});

describe("POST /api/audio storage and transcription", () => {
  it("stores the recording and a pending row, then saves the transcript", async () => {
    const spy = mockWhisper({ text: "  هذا مشهد جيد  ", segments: [{ text: " هذا مشهد جيد ", no_speech_prob: 0.01, avg_logprob: -0.2 }] });
    const { jar, sub } = await freshUser();
    const bytes = audioBytes(HEADERS.webm, 30_000);
    const r = await upload(jar, bytes, "audio/webm;codecs=opus", "12.345");
    expect(r.status).toBe(201);
    const body = (await r.json()) as { audioKey: string; mime: string; size: number; duration: number };
    expect(body.audioKey).toMatch(/^audio\/[A-Za-z0-9_-]{22}\.webm$/);
    expect(body).toMatchObject({ mime: "audio/webm", size: 30_000, duration: 12.35 });

    const obj = await env.AUDIO.get(body.audioKey);
    expect(obj).not.toBeNull();
    expect(obj!.httpMetadata?.contentType).toBe("audio/webm");
    expect(new Uint8Array(await new Response(obj!.body).arrayBuffer())).toEqual(bytes);

    const rec = await row(body.audioKey);
    expect(rec).toMatchObject({ uploader_id: sub, mime: "audio/webm", size: 30_000, note_id: null });
    expect(rec!.transcript_status).toBe("done");
    expect(rec!.transcript).toBe("هذا مشهد جيد");
    expect(spy).toHaveBeenCalledOnce();
    expect(typeof spy.mock.calls[0]![1]).toBe("string"); // base64
    expect(atob(spy.mock.calls[0]![1]).length).toBe(30_000);
  });

  it("accepts every allowed container", async () => {
    mockWhisper({ text: "نص" });
    const { jar } = await freshUser();
    const cases: [number[], string, string][] = [
      [HEADERS.mp4, "audio/mp4", "m4a"],
      [HEADERS.ogg, "audio/ogg; codecs=opus", "ogg"],
      [HEADERS.id3, "audio/mpeg", "mp3"],
      [HEADERS.sync, "audio/mpeg", "mp3"],
    ];
    for (const [head, type, ext] of cases) {
      const r = await upload(jar, audioBytes(head), type);
      expect(r.status, type).toBe(201);
      const b = (await r.json()) as { audioKey: string };
      expect(b.audioKey.endsWith(`.${ext}`)).toBe(true);
    }
  });

  it("marks the transcript failed when Workers AI throws", async () => {
    vi.spyOn(whisper, "run").mockRejectedValue(new Error("AI down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { jar } = await freshUser();
    const r = await upload(jar, audioBytes(HEADERS.mp4), "audio/mp4");
    expect(r.status).toBe(201);
    const rec = await row(((await r.json()) as { audioKey: string }).audioKey);
    expect(rec).toMatchObject({ transcript_status: "failed", transcript: null });
  });

  it("stores status disabled and never calls AI when transcription is off", async () => {
    await setSetting(env, SETTING.transcriptionEnabled, "0");
    const spy = mockWhisper({ text: "should not run" });
    const { jar } = await freshUser();
    const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
    expect(r.status).toBe(201);
    const rec = await row(((await r.json()) as { audioKey: string }).audioKey);
    expect(rec).toMatchObject({ transcript_status: "disabled", transcript: null });
    expect(spy).not.toHaveBeenCalled();
  });

  it("stores NULL for silence (all segments no-speech) and for empty text", async () => {
    const { jar } = await freshUser();
    mockWhisper({
      text: "اشتركوا في القناة",
      segments: [{ text: "اشتركوا في القناة", no_speech_prob: 0.92, avg_logprob: -0.4 }],
    });
    const r1 = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
    expect(await row(((await r1.json()) as { audioKey: string }).audioKey)).toMatchObject({
      transcript_status: "done",
      transcript: null,
    });

    mockWhisper({ text: "   " });
    const r2 = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
    expect(await row(((await r2.json()) as { audioKey: string }).audioKey)).toMatchObject({
      transcript_status: "done",
      transcript: null,
    });
  });

  it("caps long transcripts at 10,000 characters", async () => {
    mockWhisper({ text: "ا".repeat(12_000) });
    const { jar } = await freshUser();
    const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
    const rec = await row(((await r.json()) as { audioKey: string }).audioKey);
    expect(rec!.transcript!.length).toBe(10_000);
  });

  it("enforces the upload rate limit (20 per 10 minutes)", async () => {
    mockWhisper({ text: "" });
    const { jar } = await freshUser();
    freezeClock(); // one 10-minute window for all 21 uploads
    const bytes = audioBytes(HEADERS.webm, 1000);
    for (let i = 0; i < 20; i++) expect((await upload(jar, bytes, "audio/webm", "0.5")).status).toBe(201);
    const r = await upload(jar, bytes, "audio/webm", "0.5");
    expect(r.status).toBe(429);
  });
});

describe("cleanTranscript", () => {
  it("drops a hallucinated trailing segment but keeps real speech", () => {
    expect(
      cleanTranscript({
        text: "قص المشهد هنا اشتركوا في القناة",
        segments: [
          { text: "قص المشهد هنا", no_speech_prob: 0.05, avg_logprob: -0.3 },
          { text: "اشتركوا في القناة", no_speech_prob: 0.8, avg_logprob: -1.4 },
        ],
      }),
    ).toBe("قص المشهد هنا");
  });
  it("keeps text when no segments are returned", () => {
    expect(cleanTranscript({ text: " مرحبا " })).toBe("مرحبا");
    expect(cleanTranscript({})).toBeNull();
  });
});

describe("GET /api/audio/:noteId", () => {
  async function attachedNote(bytes: Uint8Array, type = "audio/webm") {
    mockWhisper({ text: "" });
    const { jar, sub } = await freshUser();
    const r = await upload(jar, bytes, type);
    const { audioKey } = (await r.json()) as { audioKey: string };
    const noteId = randomId();
    const t = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
         VALUES (?, 'video_abcdefghij', 3.5, 'audio', NULL, ?, 'open', ?, 'Tester', ?, ?)`,
      ).bind(noteId, audioKey, sub, t, t),
      env.DB.prepare("UPDATE audio_uploads SET note_id = ? WHERE key = ?").bind(noteId, audioKey),
    ]);
    return { noteId, audioKey, jar };
  }

  it("streams the whole file inline to people who may see the note", async () => {
    const bytes = audioBytes(HEADERS.webm, 4096);
    const { noteId, jar } = await attachedNote(bytes);
    const r = await call(`/api/audio/${noteId}`, { jar });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("audio/webm");
    expect(r.headers.get("Accept-Ranges")).toBe("bytes");
    expect(r.headers.get("Content-Length")).toBe("4096");
    expect(r.headers.get("Cache-Control")).toBe("private, no-store");
    expect(r.headers.get("Content-Disposition")).toBe(`inline; filename="note-${noteId}.webm"`);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes);
  });

  it("answers Range requests with 206 and Content-Range", async () => {
    const bytes = audioBytes(HEADERS.mp4, 4096);
    const { noteId, jar } = await attachedNote(bytes, "audio/mp4");

    const r = await call(`/api/audio/${noteId}`, { jar, headers: { Range: "bytes=100-199" } });
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Range")).toBe("bytes 100-199/4096");
    expect(r.headers.get("Content-Length")).toBe("100");
    expect(r.headers.get("Content-Type")).toBe("audio/mp4");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes.slice(100, 200));

    const open = await call(`/api/audio/${noteId}`, { jar, headers: { Range: "bytes=4000-" } });
    expect(open.status).toBe(206);
    expect(open.headers.get("Content-Range")).toBe("bytes 4000-4095/4096");
    expect((await open.arrayBuffer()).byteLength).toBe(96);

    const suffix = await call(`/api/audio/${noteId}`, { jar, headers: { Range: "bytes=-10" } });
    expect(suffix.status).toBe(206);
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(bytes.slice(4086));

    const bad = await call(`/api/audio/${noteId}`, { jar, headers: { Range: "bytes=5000-6000" } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get("Content-Range")).toBe("bytes */4096");
    await bad.arrayBuffer();
  });

  it("uses attachment disposition with ?download=1", async () => {
    const { noteId, jar } = await attachedNote(audioBytes(HEADERS.ogg), "audio/ogg");
    const r = await call(`/api/audio/${noteId}?download=1`, { jar });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Disposition")).toBe(`attachment; filename="note-${noteId}.ogg"`);
    await r.arrayBuffer();
  });

  it("404s for unknown notes, bad IDs and text notes", async () => {
    expect((await call(`/api/audio/${randomId()}`)).status).toBe(404);
    expect((await call(`/api/audio/not-an-id`)).status).toBe(404);
    const id = randomId();
    const t = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
       VALUES (?, 'video_abcdefghij', 1, 'text', 'hi', NULL, 'open', 'x', 'X', ?, ?)`,
    )
      .bind(id, t, t)
      .run();
    expect((await call(`/api/audio/${id}`)).status).toBe(404);
  });

  it("does not serve unattached uploads", async () => {
    mockWhisper({ text: "" });
    const { jar } = await freshUser();
    const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
    const { audioKey } = (await r.json()) as { audioKey: string };
    const id = audioKey.slice("audio/".length, -".webm".length);
    expect((await call(`/api/audio/${id}`)).status).toBe(404);
  });
});

describe("parseRange", () => {
  it("handles edge cases", () => {
    expect(parseRange(undefined, 10)).toBeUndefined();
    expect(parseRange("bytes=0-0", 10)).toEqual({ offset: 0, length: 1 });
    expect(parseRange("bytes=5-100", 10)).toEqual({ offset: 5, length: 5 });
    expect(parseRange("bytes=-100", 10)).toEqual({ offset: 0, length: 10 });
    expect(parseRange("bytes=0-1,4-5", 10)).toBeUndefined();
    expect(parseRange("bytes=7-3", 10)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 10)).toBe("unsatisfiable");
  });
});

describe("daily cleanup", () => {
  it("deletes unattached uploads older than a day (row and recording), keeps the rest", async () => {
    const t = Math.floor(Date.now() / 1000);
    const mk = async (age: number, attached: boolean) => {
      const key = `audio/${randomId()}.webm`;
      await env.AUDIO.put(key, audioBytes(HEADERS.webm, 50));
      await env.DB.prepare(
        `INSERT INTO audio_uploads (key, uploader_id, mime, size, duration, transcript_status, note_id, created_at)
         VALUES (?, 'cron-user', 'audio/webm', 50, 2, 'done', NULL, ?)`,
      )
        .bind(key, t - age)
        .run();
      if (attached) {
        const id = randomId();
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
             VALUES (?, 'video_abcdefghij', 0, 'audio', NULL, ?, 'open', 'cron-user', 'C', ?, ?)`,
          ).bind(id, key, t, t),
          env.DB.prepare("UPDATE audio_uploads SET note_id = ? WHERE key = ?").bind(id, key),
        ]);
      }
      return key;
    };
    const oldA = await mk(2 * 86_400, false);
    const oldB = await mk(86_400 + 60, false);
    const recent = await mk(3600, false);
    const oldAttached = await mk(5 * 86_400, true);

    await dailyJob(env);

    for (const k of [oldA, oldB]) {
      expect(await row(k)).toBeNull();
      expect(await env.AUDIO.head(k)).toBeNull();
    }
    for (const k of [recent, oldAttached]) {
      expect(await row(k)).not.toBeNull();
      expect(await env.AUDIO.head(k)).not.toBeNull();
    }
  });
});

// ---------------------------------------------------------------- quotas

const DAY_S = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);
const dayStart = () => nowS() - (nowS() % DAY_S);

/** Inserts `n` upload rows directly (no KV objects) and returns their keys. */
async function seedRows(n: number, opts: { uploader?: string; age?: number; duration?: number; status?: string } = {}) {
  const keys: string[] = [];
  const stmts = [];
  for (let i = 0; i < n; i++) {
    const key = `audio/${randomId()}.webm`;
    keys.push(key);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO audio_uploads (key, uploader_id, mime, size, duration, transcript_status, note_id, created_at)
         VALUES (?, ?, 'audio/webm', 100, ?, ?, NULL, ?)`,
      ).bind(key, opts.uploader ?? "seed-user", opts.duration ?? 1, opts.status ?? "disabled", nowS() - (opts.age ?? 0)),
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return keys;
}

async function dropRows(keys: string[]) {
  for (let i = 0; i < keys.length; i += 90) {
    const part = keys.slice(i, i + 90);
    await env.DB.prepare(`DELETE FROM audio_uploads WHERE key IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .run();
  }
}

async function setCounter(bucket: string, count: number) {
  await env.DB.prepare("INSERT OR REPLACE INTO rate_limits (bucket, count, expires_at) VALUES (?, ?, ?)")
    .bind(`${bucket}:${dayStart()}`, count, dayStart() + DAY_S)
    .run();
}

async function clearCounter(bucket: string) {
  await env.DB.prepare("DELETE FROM rate_limits WHERE bucket = ?").bind(`${bucket}:${dayStart()}`).run();
}

describe("daily upload caps", () => {
  it("refuses a user's upload over USER_DAILY_UPLOADS in 24 h (rolling count on audio_uploads)", async () => {
    const { jar, sub } = await freshUser();
    const keys = await seedRows(USER_DAILY_UPLOADS, { uploader: sub });
    try {
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect(r.status).toBe(429);
      expect(await errCode(r)).toBe("rate_limited");
    } finally {
      await dropRows(keys);
    }
    // Rows older than 24 h do not count.
    const old = await seedRows(USER_DAILY_UPLOADS, { uploader: sub, age: DAY_S + 60 });
    await setSetting(env, SETTING.transcriptionEnabled, "0");
    try {
      expect((await upload(jar, audioBytes(HEADERS.webm), "audio/webm")).status).toBe(201);
    } finally {
      await dropRows(old);
    }
  });

  it("refuses when the per-user day counter is spent, even after rows were deleted", async () => {
    const { jar, sub } = await freshUser();
    await setCounter(`audio-day:${sub}`, USER_DAILY_UPLOADS);
    try {
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect(r.status).toBe(429);
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM audio_uploads WHERE uploader_id = ?")
        .bind(sub)
        .first<{ n: number }>();
      expect(n!.n).toBe(0);
    } finally {
      await clearCounter(`audio-day:${sub}`);
    }
  });

  it("refuses everyone once 400 uploads were made in 24 h", async () => {
    const r0 = await env.DB.prepare("SELECT COUNT(*) AS n FROM audio_uploads WHERE created_at > ?")
      .bind(nowS() - DAY_S)
      .first<{ n: number }>();
    const keys = await seedRows(Math.max(0, 400 - r0!.n));
    try {
      const { jar } = await freshUser();
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect(r.status).toBe(429);
      expect(await errCode(r)).toBe("rate_limited");
    } finally {
      await dropRows(keys);
    }
  });

  it("refuses everyone when the global day counter is spent", async () => {
    await setCounter("audio-day:all", 400);
    try {
      const { jar } = await freshUser();
      expect((await upload(jar, audioBytes(HEADERS.webm), "audio/webm")).status).toBe(429);
    } finally {
      await clearCounter("audio-day:all");
    }
  });

  it("keeps at most MAX unattached uploads per user, replacing the oldest", async () => {
    await setSetting(env, SETTING.transcriptionEnabled, "0");
    const { jar, sub } = await freshUser();
    const keys: string[] = [];
    for (let i = 0; i < MAX_UNATTACHED_PER_USER; i++) {
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect(r.status).toBe(201);
      keys.push(((await r.json()) as { audioKey: string }).audioKey);
    }
    // Make the order unambiguous: keys[0] is the oldest.
    for (let i = 0; i < MAX_UNATTACHED_PER_USER; i++) {
      await env.DB.prepare("UPDATE audio_uploads SET created_at = ? WHERE key = ?")
        .bind(nowS() - 300 + i * 10, keys[i])
        .run();
    }
    // An attached upload is never touched and does not count.
    const [attached] = await seedRows(1, { uploader: sub, age: 3600 });
    await env.DB.prepare("UPDATE audio_uploads SET note_id = ? WHERE key = ?").bind(randomId(), attached).run();

    const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
    expect(r.status).toBe(201);
    const fresh = ((await r.json()) as { audioKey: string }).audioKey;

    expect(await row(keys[0]!)).toBeNull();
    expect(await env.AUDIO.head(keys[0]!)).toBeNull();
    for (const k of [...keys.slice(1), fresh]) {
      expect(await row(k)).not.toBeNull();
      expect(await env.AUDIO.head(k)).not.toBeNull();
    }
    expect(await row(attached!)).not.toBeNull();
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM audio_uploads WHERE uploader_id = ? AND note_id IS NULL")
      .bind(sub)
      .first<{ n: number }>();
    expect(n!.n).toBe(MAX_UNATTACHED_PER_USER);
    await dropRows([attached!]);
  });
});

describe("transcription budget", () => {
  it("stores disabled (no AI call) once 150 minutes were transcribed in 24 h", async () => {
    const spy = mockWhisper({ text: "نص" });
    const keys = await seedRows(1, { duration: 150 * 60, status: "done" });
    try {
      const { jar } = await freshUser();
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect(r.status).toBe(201);
      const rec = await row(((await r.json()) as { audioKey: string }).audioKey);
      expect(rec).toMatchObject({ transcript_status: "disabled", transcript: null });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await dropRows(keys);
    }
  });

  it("transcribes while under budget, and the day counter survives row deletion", async () => {
    const spy = mockWhisper({ text: "نص" });
    // Earlier tests in this file already transcribed a little; top up to 10 s under budget.
    const used = await env.DB.prepare(
      "SELECT COALESCE(SUM(duration), 0) AS s FROM audio_uploads WHERE created_at > ? AND transcript_status IN ('pending', 'done', 'failed')",
    )
      .bind(nowS() - DAY_S)
      .first<{ s: number }>();
    await clearCounter("audio-ai-sec");
    const keys = await seedRows(1, { duration: 150 * 60 - 10 - used!.s, status: "done" });
    try {
      const { jar } = await freshUser();
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect((await row(((await r.json()) as { audioKey: string }).audioKey))!.transcript_status).toBe("done");
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      await dropRows(keys);
    }

    await setCounter("audio-ai-sec", 150 * 60);
    try {
      spy.mockClear();
      const { jar } = await freshUser();
      const r = await upload(jar, audioBytes(HEADERS.webm), "audio/webm");
      expect((await row(((await r.json()) as { audioKey: string }).audioKey))!.transcript_status).toBe("disabled");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await clearCounter("audio-ai-sec");
    }
  });
});

// ---------------------------------------------------------------- duration checks

const enc = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** EBML element with an 8-byte size field (or "unknown" size followed by content). */
function el(id: number[], body: number[] | "unknown-size", content: number[] = []): number[] {
  if (body === "unknown-size") return [...id, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, ...content];
  const n = body.length;
  const size = [0x01, 0, 0, 0, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  return [...id, ...size, ...body];
}

function f64(v: number): number[] {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v);
  return [...b];
}

/** WebM: EBML header, Segment (unknown size), Info (+Duration in ms), clusters at the given ms. */
function webm(opts: { durationMs?: number; clusters?: number[]; lastRel?: number; payload?: number }): Uint8Array {
  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], [0x42, 0x86, 0x81, 0x01]);
  const info = el(
    [0x15, 0x49, 0xa9, 0x66],
    [
      0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40,
      ...(opts.durationMs !== undefined ? [0x44, 0x89, 0x88, ...f64(opts.durationMs)] : []),
    ],
  );
  const list = opts.clusters ?? [];
  const clusters: number[] = [];
  list.forEach((tc, i) => {
    const rel = i === list.length - 1 ? (opts.lastRel ?? 0) : 0;
    const block = el([0xa3], [0x81, (rel >> 8) & 0xff, rel & 0xff, 0x80, ...new Array<number>(opts.payload ?? 1000).fill(0)]);
    clusters.push(...el([0x1f, 0x43, 0xb6, 0x75], "unknown-size", [0xe7, 0x82, (tc >> 8) & 0xff, tc & 0xff, ...block]));
  });
  return new Uint8Array([...ebml, ...el([0x18, 0x53, 0x80, 0x67], "unknown-size", [...info, ...clusters])]);
}

const be32 = (v: number) => [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];

function box(type: string, body: number[]): number[] {
  return [...be32(body.length + 8), ...enc(type), ...body];
}

function mp4(opts: { timescale: number; duration: number; version?: 0 | 1; mehd?: number }): Uint8Array {
  const zeros = (n: number) => new Array<number>(n).fill(0);
  const mvhd =
    (opts.version ?? 0) === 0
      ? box("mvhd", [0, 0, 0, 0, ...be32(0), ...be32(0), ...be32(opts.timescale), ...be32(opts.duration), ...zeros(80)])
      : box("mvhd", [1, 0, 0, 0, ...zeros(16), ...be32(opts.timescale), ...be32(0), ...be32(opts.duration), ...zeros(80)]);
  const mvex = opts.mehd !== undefined ? box("mvex", box("mehd", [0, 0, 0, 0, ...be32(opts.mehd)])) : [];
  return new Uint8Array([
    ...box("ftyp", [...enc("M4A "), 0, 0, 0, 0]),
    ...box("moov", [...mvhd, ...mvex]),
    ...box("mdat", zeros(1000)),
  ]);
}

const le32 = (x: number) => [x & 0xff, (x >> 8) & 0xff, (x >> 16) & 0xff, (x >>> 24) & 0xff];

function oggPage(granule: number, serial: number, payload: number[]): number[] {
  const lo = granule >>> 0;
  const hi = Math.floor(granule / 0x1_0000_0000);
  const segs: number[] = [];
  let left = payload.length;
  while (left >= 255) {
    segs.push(255);
    left -= 255;
  }
  segs.push(left);
  return [...enc("OggS"), 0, 0, ...le32(lo), ...le32(hi), ...le32(serial), ...le32(0), ...le32(0), segs.length, ...segs, ...payload];
}

function oggOpus(seconds: number, preSkip = 312): Uint8Array {
  const head = [...enc("OpusHead"), 1, 1, preSkip & 0xff, preSkip >> 8, ...le32(48_000), 0, 0, 0];
  return new Uint8Array([
    ...oggPage(0, 7, head),
    ...oggPage(0, 7, [...enc("OpusTags"), 0, 0, 0, 0, 0, 0, 0, 0]),
    ...oggPage(48_000, 7, new Array<number>(2000).fill(0)),
    ...oggPage(Math.round(seconds * 48_000) + preSkip, 7, new Array<number>(2000).fill(0)),
  ]);
}

function oggVorbis(seconds: number, rate = 44_100): Uint8Array {
  const head = [0x01, ...enc("vorbis"), 0, 0, 0, 0, 1, ...le32(rate), ...new Array<number>(12).fill(0), 0xb8, 1];
  return new Uint8Array([...oggPage(0, 3, head), ...oggPage(Math.round(seconds * rate), 3, new Array<number>(3000).fill(0))]);
}

describe("probeDuration", () => {
  it("reads the WebM Info Duration (with TimecodeScale)", () => {
    expect(probeDuration("audio/webm", webm({ durationMs: 12_500 }))).toBeCloseTo(12.5, 3);
  });

  it("falls back to the last WebM cluster's timecode when Duration is missing", () => {
    expect(probeDuration("audio/webm", webm({ clusters: [0, 10_000, 20_000], lastRel: 480 }))).toBeCloseTo(20.48, 3);
    // Both present: the longer one wins.
    expect(probeDuration("audio/webm", webm({ durationMs: 5000, clusters: [0, 30_000] }))).toBeCloseTo(30, 3);
    // Neither present.
    expect(probeDuration("audio/webm", webm({}))).toBeNull();
  });

  it("reads MP4 mvhd (v0 and v1) and mehd for fragmented files", () => {
    expect(probeDuration("audio/mp4", mp4({ timescale: 44_100, duration: 44_100 * 7 }))).toBeCloseTo(7, 5);
    expect(probeDuration("audio/mp4", mp4({ timescale: 1000, duration: 95_000, version: 1 }))).toBeCloseTo(95, 5);
    expect(probeDuration("audio/mp4", mp4({ timescale: 1000, duration: 0, mehd: 4200 }))).toBeCloseTo(4.2, 5);
    expect(probeDuration("audio/mp4", mp4({ timescale: 1000, duration: 0 }))).toBeNull();
  });

  it("reads the last Ogg granule position (Opus at 48 kHz minus pre-skip, Vorbis at its rate)", () => {
    expect(probeDuration("audio/ogg", oggOpus(33.5))).toBeCloseTo(33.5, 3);
    expect(probeDuration("audio/ogg", oggVorbis(8))).toBeCloseTo(8, 3);
  });

  it("returns null for MP3 and for garbage after valid magic bytes", () => {
    expect(probeDuration("audio/mpeg", audioBytes(HEADERS.id3))).toBeNull();
    expect(probeDuration("audio/webm", audioBytes(HEADERS.webm))).toBeNull();
    expect(probeDuration("audio/mp4", audioBytes(HEADERS.mp4))).toBeNull();
    expect(probeDuration("audio/ogg", audioBytes(HEADERS.ogg))).toBeNull();
    expect(probeDuration("audio/webm", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0xff]))).toBeNull();
  });
});

describe("checkDuration", () => {
  it("refuses a container duration over declared + 2 s or over 3 minutes", () => {
    expect(checkDuration("audio/webm", webm({ durationMs: 12_000 }), 10, 180)).toMatchObject({ ok: true, duration: 12 });
    expect(checkDuration("audio/webm", webm({ durationMs: 12_100 }), 10, 180)).toMatchObject({ ok: false, code: "too_long" });
    expect(checkDuration("audio/mp4", mp4({ timescale: 1000, duration: 200_000 }), 180, 180)).toMatchObject({
      ok: false,
      code: "too_long",
    });
    expect(checkDuration("audio/ogg", oggOpus(60), 5, 180)).toMatchObject({ ok: false, code: "too_long" });
  });

  it("stores the declared value when the container is shorter", () => {
    expect(checkDuration("audio/ogg", oggOpus(3), 4, 180)).toMatchObject({ ok: true, duration: 4 });
  });

  it("applies the bitrate floor when the container has no duration (12 kbps, 16 kbps for MP3)", () => {
    // 15,000 bytes = 120,000 bits.
    const webmNoDur = audioBytes(HEADERS.webm, 15_000);
    expect(checkDuration("audio/webm", webmNoDur, 10, 180)).toMatchObject({ ok: true }); // exactly 12 kbps
    expect(checkDuration("audio/webm", webmNoDur, 10.5, 180)).toMatchObject({ ok: false, code: "invalid_input" });
    const mp3 = audioBytes(HEADERS.id3, 15_000);
    expect(checkDuration("audio/mpeg", mp3, 7.5, 180)).toMatchObject({ ok: true }); // exactly 16 kbps
    expect(checkDuration("audio/mpeg", mp3, 8, 180)).toMatchObject({ ok: false, code: "invalid_input" });
  });
});

describe("POST /api/audio duration checks", () => {
  it("refuses a WebM whose clusters run longer than declared", async () => {
    const { jar } = await freshUser();
    const r = await upload(jar, webm({ clusters: [0, 10_000, 20_000], payload: 3000 }), "audio/webm", "5");
    expect(r.status).toBe(422);
    expect(await errCode(r)).toBe("too_long");
  });

  it("accepts a WebM whose clusters match the declared duration", async () => {
    await setSetting(env, SETTING.transcriptionEnabled, "0");
    const { jar } = await freshUser();
    const r = await upload(jar, webm({ clusters: [0, 10_000, 20_000], lastRel: 400, payload: 300 }), "audio/webm", "20.5");
    expect(r.status).toBe(201);
    expect(((await r.json()) as { duration: number }).duration).toBe(20.5);
  });

  it("refuses a duration-less file whose size implies under 12 kbps", async () => {
    const { jar } = await freshUser();
    const r = await upload(jar, audioBytes(HEADERS.webm, 2000), "audio/webm", "60");
    expect(r.status).toBe(422);
    expect(await errCode(r)).toBe("invalid_input");
  });
});

describe("daily job: stale transcriptions", () => {
  it("marks rows pending for over 15 minutes as failed, leaves recent ones", async () => {
    const [stale] = await seedRows(1, { status: "pending", age: 16 * 60 });
    const [recent] = await seedRows(1, { status: "pending", age: 60 });
    const [done] = await seedRows(1, { status: "done", age: 3600 });
    await dailyJob(env);
    expect((await row(stale!))!.transcript_status).toBe("failed");
    expect((await row(recent!))!.transcript_status).toBe("pending");
    expect((await row(done!))!.transcript_status).toBe("done");
    await dropRows([stale!, recent!, done!]);
  });
});

describe("audio store and base64", () => {
  it("head reads metadata only; get streams whole objects and slices ranges", async () => {
    const key = `audio/${randomId()}.webm`;
    const bytes = audioBytes(HEADERS.webm, 5000);
    await env.AUDIO.put(key, bytes, { httpMetadata: { contentType: "audio/webm" } });
    expect(await env.AUDIO.head(key)).toEqual({ size: 5000, httpMetadata: { contentType: "audio/webm" } });
    const whole = await env.AUDIO.get(key);
    expect(whole!.size).toBe(5000);
    expect(whole!.httpEtag).toMatch(/^"[0-9a-f]+-[0-9a-z]+"$/);
    expect(new Uint8Array(await new Response(whole!.body).arrayBuffer())).toEqual(bytes);
    const part = await env.AUDIO.get(key, { range: { offset: 10, length: 20 } });
    expect(new Uint8Array(await new Response(part!.body).arrayBuffer())).toEqual(bytes.slice(10, 30));
    await env.AUDIO.delete(key);
    expect(await env.AUDIO.head(key)).toBeNull();
    expect(await env.AUDIO.get(key)).toBeNull();
  });

  it("toBase64 matches a byte-by-byte encoding across 32 KB slices", () => {
    const b = new Uint8Array(100_003);
    for (let i = 0; i < b.length; i++) b[i] = (i * 131 + 17) & 0xff;
    let ref = "";
    for (const x of b) ref += String.fromCharCode(x);
    expect(toBase64(b)).toBe(btoa(ref));
    expect(toBase64(new Uint8Array(0))).toBe("");
  });
});
