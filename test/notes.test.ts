import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomId } from "../src/core/crypto";
import { deleteSetting, invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches } from "../src/drive/trust";
import { DAILY_ROUNDS, deleteNotes, deleteNotesWhere, retryDeletionFailures } from "../src/notes/delete";
import { dailyJob } from "../src/notes/cron";
import { call, loginAs, type Jar } from "./helpers";

const URGENT = "tag_urgent_000000000000";
const IMPORTANT = "tag_important_000000000";
const DAY = 86_400;

let host: Jar;
let editor: Jar;
let alice: Jar; // member
let bob: Jar; // member
let anon: Jar;

const ALICE = "sub-alice";
const BOB = "sub-bob";

const SA_EMAIL = "notes-sa@test-project.iam.gserviceaccount.com";
let saKeyJson = "";

/**
 * Fake Google for the "video exists" check: IDs starting with `vid` are
 * videos, `pdf` a PDF, `err` a Drive 500; anything else is not shared (404).
 */
interface FakeDrive {
  metaCalls: string[];
}
let drive: FakeDrive;

function mockDrive(): FakeDrive {
  const fake: FakeDrive = { metaCalls: [] };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.href === "https://oauth2.googleapis.com/token") {
      return Response.json({ access_token: "tok-notes", expires_in: 3600 });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const id = decodeURIComponent(m[1]!);
      fake.metaCalls.push(id);
      const err = (status: number, reason: string) =>
        Response.json({ error: { code: status, errors: [{ reason }] } }, { status });
      // Owned by the host: a trusted source (src/drive/trust.ts).
      if (id.startsWith("vid")) return Response.json({ id, name: `${id}.mp4`, mimeType: "video/mp4", owners: [{ emailAddress: "host@example.test" }] });
      if (id.startsWith("pdf")) return Response.json({ id, name: "x.pdf", mimeType: "application/pdf", owners: [{ emailAddress: "host@example.test" }] });
      if (id.startsWith("err")) return err(500, "backendError");
      return err(404, "notFound");
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });
  return fake;
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let bin = "";
  for (const b of der) bin += String.fromCharCode(b);
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----\n`;
  saKeyJson = JSON.stringify({ type: "service_account", client_email: SA_EMAIL, private_key: pem, private_key_id: "kidN" });

  host = await loginAs({ sub: "sub-host", email: "host@example.test", name: "Host", role: "host" });
  editor = await loginAs({ sub: "sub-editor", email: "editor@example.test", name: "Editor", role: "editor" });
  alice = await loginAs({ sub: ALICE, email: "alice@example.test", name: "Alice" });
  bob = await loginAs({ sub: BOB, email: "bob@example.test", name: "Bob" });
  anon = new Map();
});

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  await setSetting(env, SETTING.serviceAccountKey, saKeyJson);
  await setSetting(env, SETTING.serviceAccountEmail, SA_EMAIL);
  drive = mockDrive();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

function vid(): string {
  return "vid" + randomId().replace(/[^A-Za-z0-9]/g, "x");
}

async function post(path: string, jar: Jar, body: unknown) {
  return call(path, { method: "POST", jar, body: JSON.stringify(body) });
}
async function patch(path: string, jar: Jar, body: unknown) {
  return call(path, { method: "PATCH", jar, body: JSON.stringify(body) });
}
async function del(path: string, jar: Jar) {
  return call(path, { method: "DELETE", jar });
}

async function createText(jar: Jar, videoId: string, at: number, body: string, tagIds?: string[]) {
  const r = await post(`/api/videos/${videoId}/notes`, jar, { at, kind: "text", body, ...(tagIds ? { tagIds } : {}) });
  expect(r.status).toBe(201);
  return ((await r.json()) as { note: any }).note;
}

/** Lists as the host by default: the host sees every note. */
async function list(videoId: string, jar: Jar = host, qs = "") {
  const r = await call(`/api/videos/${videoId}/notes${qs}`, { jar });
  expect(r.status).toBe(200);
  return ((await r.json()) as { notes: any[] }).notes;
}

/** Simulates an upload by the audio routes: stored recording + audio_uploads row. */
async function fakeUpload(uploaderId: string, createdAt = Math.floor(Date.now() / 1000)) {
  const key = `audio/${randomId()}.webm`;
  await env.AUDIO.put(key, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]));
  await env.DB.prepare(
    `INSERT INTO audio_uploads (key, uploader_id, mime, size, duration, transcript, transcript_status, note_id, created_at)
     VALUES (?, ?, 'audio/webm', 7, 4.5, 'مرحبا', 'done', NULL, ?)`,
  )
    .bind(key, uploaderId, createdAt)
    .run();
  return key;
}

/** Inserts a note directly (bypasses the API and its rate limit). Optionally with audio. */
async function seedNote(opts: { videoId: string; author?: string; createdAt?: number; audio?: boolean; tag?: string }) {
  const id = randomId();
  const t = opts.createdAt ?? Math.floor(Date.now() / 1000);
  const author = opts.author ?? ALICE;
  let key: string | null = null;
  if (opts.audio) key = await fakeUpload(author, t);
  await env.DB.prepare(
    `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?, 'open', ?, 'x', ?, ?)`,
  )
    .bind(id, opts.videoId, key ? "audio" : "text", key ? null : "seed", key, author, t, t)
    .run();
  if (key) await env.DB.prepare("UPDATE audio_uploads SET note_id = ? WHERE key = ?").bind(id, key).run();
  if (opts.tag) await env.DB.prepare("INSERT INTO note_tags (note_id, tag_id) VALUES (?, ?)").bind(id, opts.tag).run();
  return { id, key };
}

async function noteExists(id: string) {
  return !!(await env.DB.prepare("SELECT 1 FROM notes WHERE id = ?").bind(id).first());
}
async function uploadRowExists(key: string) {
  return !!(await env.DB.prepare("SELECT 1 FROM audio_uploads WHERE key = ?").bind(key).first());
}
async function objectExists(key: string) {
  return (await env.AUDIO.head(key)) !== null;
}
async function expectGone(n: { id: string; key: string | null }) {
  expect(await noteExists(n.id)).toBe(false);
  expect(
    await env.DB.prepare("SELECT COUNT(*) AS c FROM note_tags WHERE note_id = ?").bind(n.id).first<{ c: number }>(),
  ).toEqual({ c: 0 });
  if (n.key) {
    expect(await uploadRowExists(n.key)).toBe(false);
    expect(await objectExists(n.key)).toBe(false);
  }
}
async function expectKept(n: { id: string; key: string | null }) {
  expect(await noteExists(n.id)).toBe(true);
  if (n.key) expect(await objectExists(n.key)).toBe(true);
}

describe("text notes", () => {
  it("creates notes, returns them ordered by position; hidden from anonymous visitors", async () => {
    const v = vid();
    await createText(alice, v, 30.5, "  third  ");
    await createText(alice, v, 2, "first");
    const n = await createText(bob, v, 10, "second", [IMPORTANT]);
    expect(n).toMatchObject({
      videoId: v,
      at: 10,
      kind: "text",
      body: "second",
      status: "open",
      author: { id: BOB, name: "Bob", guest: false },
      audio: null,
      canEdit: true,
      canDelete: true,
      canSetStatus: true,
    });
    expect(n.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(n.tags).toEqual([{ id: IMPORTANT, name: "مهم", color: "orange" }]);

    const notes = await list(v);
    expect(notes.map((x) => x.body)).toEqual(["first", "second", "third"]);
    expect(await list(v, anon)).toEqual([]);

    // Members see only their own notes.
    const asAlice = await list(v, alice);
    expect(asAlice.map((x) => [x.body, x.canEdit])).toEqual([
      ["first", true],
      ["third", true],
    ]);
    // Editors see all, set status and delete, but do not edit others' text.
    const asEditor = await list(v, editor);
    expect(asEditor.length).toBe(3);
    expect(asEditor.every((x) => !x.canEdit && x.canDelete && x.canSetStatus)).toBe(true);
  });

  it("requires sign-in to write", async () => {
    const r = await post(`/api/videos/${vid()}/notes`, anon, { at: 1, kind: "text", body: "hi" });
    expect(r.status).toBe(401);
  });

  it("rejects invalid input", async () => {
    const v = vid();
    const bad: [string, unknown][] = [
      [`/api/videos/short/notes`, { at: 1, kind: "text", body: "x" }],
      [`/api/videos/${v}/notes`, { at: -1, kind: "text", body: "x" }],
      [`/api/videos/${v}/notes`, { at: 86_401, kind: "text", body: "x" }],
      [`/api/videos/${v}/notes`, { at: "5", kind: "text", body: "x" }],
      [`/api/videos/${v}/notes`, { kind: "text", body: "x" }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "text", body: "   " }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "text", body: "a".repeat(5001) }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "video", body: "x" }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "text", body: "x", tagIds: ["nope_no_such_tag"] }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "text", body: "x", tagIds: Array(21).fill(URGENT) }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "text", body: "x", tagIds: "urgent" }],
      [`/api/videos/${v}/notes`, { at: 1, kind: "audio", audioKey: "../etc/passwd" }],
    ];
    for (const [path, body] of bad) {
      const r = await post(path, bob, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(((await r.json()) as any).error.code).toBe("invalid_input");
    }
    const notJson = await call(`/api/videos/${v}/notes`, {
      method: "POST",
      jar: bob,
      body: "at=1",
      headers: { "Content-Type": "text/plain" },
    });
    expect(notJson.status).toBe(422);
    expect(await list(v)).toEqual([]);
    expect((await call(`/api/videos/${v}/notes?status=maybe`)).status).toBe(422);
    expect((await call(`/api/videos/${v}/notes?tag=a%20b`)).status).toBe(422);
    expect((await call(`/api/videos/bad/notes`)).status).toBe(422);
    expect((await patch(`/api/notes/not-an-id`, bob, { status: "done" })).status).toBe(422);
  });

  it("only the author edits body/at; staff and the author set status; others cannot see it", async () => {
    const v = vid();
    const n = await createText(alice, v, 5, "draft");

    const r1 = await patch(`/api/notes/${n.id}`, bob, { body: "hacked" });
    expect(r1.status).toBe(404);
    expect((await patch(`/api/notes/${n.id}`, bob, { status: "done" })).status).toBe(404);
    expect((await patch(`/api/notes/${n.id}`, editor, { at: 1 })).status).toBe(403);
    expect((await patch(`/api/notes/${n.id}`, editor, { tagIds: [URGENT] })).status).toBe(403);
    expect((await patch(`/api/notes/${n.id}`, anon, { status: "done" })).status).toBe(401);

    const r2 = await patch(`/api/notes/${n.id}`, editor, { status: "done" });
    expect(r2.status).toBe(200);
    const done = ((await r2.json()) as any).note;
    expect(done.status).toBe("done");
    expect(done.canEdit).toBe(false);

    const r3 = await patch(`/api/notes/${n.id}`, alice, { body: " final ", at: 7.25, status: "open" });
    expect(r3.status).toBe(200);
    expect(((await r3.json()) as any).note).toMatchObject({ body: "final", at: 7.25, status: "open" });

    expect((await patch(`/api/notes/${n.id}`, editor, { body: "by editor" })).status).toBe(403);
    const r4 = await patch(`/api/notes/${n.id}`, host, { body: "by host", tagIds: [URGENT, IMPORTANT] });
    expect(r4.status).toBe(200);
    const ed = ((await r4.json()) as any).note;
    expect(ed.body).toBe("by host");
    expect(ed.tags.map((t: any) => t.id).sort()).toEqual([IMPORTANT, URGENT].sort());

    expect((await patch(`/api/notes/${n.id}`, alice, { body: "" })).status).toBe(422);
    expect((await patch(`/api/notes/${n.id}`, alice, { status: "closed" })).status).toBe(422);
    expect((await patch(`/api/notes/${n.id}`, alice, {})).status).toBe(422);
    expect((await patch(`/api/notes/${randomId()}`, alice, { status: "done" })).status).toBe(404);

    // Clearing tags.
    const r5 = await patch(`/api/notes/${n.id}`, alice, { tagIds: [] });
    expect(((await r5.json()) as any).note.tags).toEqual([]);
  });
});

describe("audio notes", () => {
  it("attaches an unattached upload of the same user and exposes Audio", async () => {
    const v = vid();
    const key = await fakeUpload(ALICE);
    const r = await post(`/api/videos/${v}/notes`, alice, { at: 12, kind: "audio", audioKey: key, tagIds: [URGENT] });
    expect(r.status).toBe(201);
    const n = ((await r.json()) as any).note;
    expect(n).toMatchObject({
      kind: "audio",
      body: null,
      audio: { url: `/api/audio/${n.id}`, mime: "audio/webm", duration: 4.5, size: 7, transcriptStatus: "done", transcript: "مرحبا" },
    });
    expect(n.tags.map((t: any) => t.id)).toEqual([URGENT]);
    const row = await env.DB.prepare("SELECT note_id FROM audio_uploads WHERE key = ?").bind(key).first<{ note_id: string }>();
    expect(row!.note_id).toBe(n.id);

    // Cannot reuse an attached upload.
    const again = await post(`/api/videos/${v}/notes`, alice, { at: 1, kind: "audio", audioKey: key });
    expect(again.status).toBe(422);
    expect((await list(v)).length).toBe(1);
  });

  it("rejects another user's upload or an unknown key, with nothing written", async () => {
    const v = vid();
    const key = await fakeUpload(ALICE);
    const r = await post(`/api/videos/${v}/notes`, bob, { at: 1, kind: "audio", audioKey: key, body: "cap", tagIds: [URGENT] });
    expect(r.status).toBe(422);
    const r2 = await post(`/api/videos/${v}/notes`, bob, { at: 1, kind: "audio", audioKey: `audio/${randomId()}.webm` });
    expect(r2.status).toBe(422);
    expect(await list(v)).toEqual([]);
    const row = await env.DB.prepare("SELECT note_id FROM audio_uploads WHERE key = ?").bind(key).first<{ note_id: string | null }>();
    expect(row!.note_id).toBeNull();
  });
});

describe("tags", () => {
  it("lists seeded tags; staff create, rename, recolor and delete", async () => {
    const r0 = await call("/api/tags");
    const seeded = ((await r0.json()) as any).tags;
    expect(seeded.slice(0, 3).map((t: any) => t.id)).toEqual([URGENT, IMPORTANT, "tag_dev_note_0000000000"]);

    expect((await post("/api/tags", alice, { name: "لون", color: "green" })).status).toBe(403);
    expect((await post("/api/tags", anon, { name: "لون", color: "green" })).status).toBe(401);

    const r1 = await post("/api/tags", editor, { name: " Sound ", color: "teal" });
    expect(r1.status).toBe(201);
    const tag = ((await r1.json()) as any).tag;
    expect(tag).toMatchObject({ name: "Sound", color: "teal" });

    const dup = await post("/api/tags", host, { name: "sound", color: "blue" });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as any).error.code).toBe("tag_exists");
    expect((await post("/api/tags", host, { name: "x", color: "black" })).status).toBe(422);
    expect((await post("/api/tags", host, { name: "a".repeat(41), color: "red" })).status).toBe(422);
    expect((await post("/api/tags", host, { name: "  ", color: "red" })).status).toBe(422);

    const r2 = await patch(`/api/tags/${tag.id}`, host, { name: "Audio", color: "purple" });
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as any).tag).toEqual({ id: tag.id, name: "Audio", color: "purple" });
    expect((await patch(`/api/tags/${tag.id}`, host, { name: "عاجل" })).status).toBe(409);
    expect((await patch(`/api/tags/${tag.id}`, alice, { color: "red" })).status).toBe(403);
    expect((await patch(`/api/tags/${randomId()}`, host, { color: "red" })).status).toBe(404);

    // Filter notes by tag, then delete the tag (links go with it).
    const v = vid();
    await createText(bob, v, 1, "plain");
    await createText(bob, v, 2, "tagged", [tag.id]);
    await createText(bob, v, 3, "urgent", [URGENT]);
    expect((await list(v, host, `?tag=${tag.id}`)).map((n) => n.body)).toEqual(["tagged"]);
    expect((await list(v, host, `?tag=${URGENT}&status=open`)).map((n) => n.body)).toEqual(["urgent"]);
    expect(await list(v, host, `?status=done`)).toEqual([]);

    expect((await del(`/api/tags/${tag.id}`, alice)).status).toBe(403);
    const r3 = await del(`/api/tags/${tag.id}`, editor);
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ ok: true });
    expect((await del(`/api/tags/${tag.id}`, editor)).status).toBe(404);
    expect(await list(v, host, `?tag=${tag.id}`)).toEqual([]);
    expect((await list(v)).find((n) => n.body === "tagged").tags).toEqual([]);
  });
});

// Per-video summary counts moved to GET /api/folders/:id/notes (see visibility.test.ts).

describe("deletion", () => {
  it("single delete removes row, tags, upload row and stored recording; permissions enforced", async () => {
    const v = vid();
    const n = await seedNote({ videoId: v, author: ALICE, audio: true, tag: URGENT });
    expect(await objectExists(n.key!)).toBe(true);

    expect((await del(`/api/notes/${n.id}`, anon)).status).toBe(401);
    expect((await del(`/api/notes/${n.id}`, bob)).status).toBe(404); // bob cannot see it
    await expectKept(n);

    const r = await del(`/api/notes/${n.id}`, alice);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ deleted: 1 });
    await expectGone(n);
    expect((await del(`/api/notes/${n.id}`, alice)).status).toBe(404);

    const other = await seedNote({ videoId: v, author: BOB, audio: true });
    const re = await del(`/api/notes/${other.id}`, editor);
    expect(await re.json()).toEqual({ deleted: 1 });
    await expectGone(other);
  });

  it("bulk by ids: staff delete any; a member gets 403 for others' notes, nothing deleted", async () => {
    const v = vid();
    const mine = await seedNote({ videoId: v, author: ALICE, audio: true });
    const theirs = await seedNote({ videoId: v, author: BOB, audio: true });

    const r = await post("/api/notes/delete", alice, { ids: [mine.id, theirs.id] });
    expect(r.status).toBe(403);
    await expectKept(mine);
    await expectKept(theirs);

    const own = await post("/api/notes/delete", alice, { ids: [mine.id, randomId()] });
    expect(await own.json()).toEqual({ deleted: 1 });
    await expectGone(mine);

    const ed = await post("/api/notes/delete", editor, { ids: [theirs.id] });
    expect(await ed.json()).toEqual({ deleted: 1 });
    await expectGone(theirs);

    expect((await post("/api/notes/delete", editor, { ids: [] })).status).toBe(422);
    expect((await post("/api/notes/delete", editor, { ids: ["x"] })).status).toBe(422);
    expect((await post("/api/notes/delete", editor, { ids: Array(501).fill(randomId()) })).status).toBe(422);
    expect((await post("/api/notes/delete", host, { olderThanDays: 45 })).status).toBe(422);
    expect((await post("/api/notes/delete", editor, { videoId: v })).status).toBe(422);
    expect((await post("/api/notes/delete", editor, {})).status).toBe(422);
    expect((await post("/api/notes/delete", anon, { ids: [randomId()] })).status).toBe(401);
  });

  it("deleteNotes handles more than 100 ids (chunked)", async () => {
    const v = vid();
    const seeded = [];
    for (let i = 0; i < 150; i++) seeded.push(await seedNote({ videoId: v, audio: i % 10 === 0 }));
    expect(await deleteNotes(env, seeded.map((s) => s.id))).toBe(150);
    for (const s of seeded.filter((s) => s.key)) await expectGone(s);
    expect(await list(v)).toEqual([]);
  });

  it("bulk by video: staff delete all on that video; a member only their own", async () => {
    const v = vid();
    const keep = vid();
    const a1 = await seedNote({ videoId: v, author: ALICE, audio: true });
    const b1 = await seedNote({ videoId: v, author: BOB, audio: true });
    const elsewhere = await seedNote({ videoId: keep, author: ALICE, audio: true });

    const r = await post("/api/notes/delete", alice, { videoId: v, all: true });
    expect(await r.json()).toEqual({ deleted: 1, more: false });
    await expectGone(a1);
    await expectKept(b1);

    const r2 = await post("/api/notes/delete", host, { videoId: v, all: true });
    expect(await r2.json()).toEqual({ deleted: 1, more: false });
    await expectGone(b1);
    await expectKept(elsewhere);
  });

  it("bulk by age: older than 30/60/90 days", async () => {
    const t = Math.floor(Date.now() / 1000);
    const v = vid();
    const old95 = await seedNote({ videoId: v, author: BOB, createdAt: t - 95 * DAY, audio: true });
    const old65 = await seedNote({ videoId: v, author: ALICE, createdAt: t - 65 * DAY, audio: true });
    const old40 = await seedNote({ videoId: v, author: BOB, createdAt: t - 40 * DAY });
    const fresh = await seedNote({ videoId: v, author: BOB, createdAt: t - 5 * DAY, audio: true });

    // Only the host deletes by age.
    expect((await post("/api/notes/delete", alice, { olderThanDays: 30 })).status).toBe(403);
    expect((await post("/api/notes/delete", editor, { olderThanDays: 30 })).status).toBe(403);
    await expectKept(old65);

    const r90 = await post("/api/notes/delete", host, { olderThanDays: 90 });
    expect(((await r90.json()) as any).deleted).toBeGreaterThanOrEqual(1);
    await expectGone(old95);
    await expectKept(old65);
    await expectKept(old40);

    await post("/api/notes/delete", host, { olderThanDays: 30 });
    await expectGone(old65);
    await expectGone(old40);
    await expectKept(fresh);
  });

  it("logs store failures to deletion_failures after one retry; dailyJob retries and clears them", async () => {
    const v = vid();
    const n = await seedNote({ videoId: v, author: ALICE, audio: true });
    const spy = vi.spyOn(env.AUDIO, "delete").mockRejectedValue(new Error("r2 down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const r = await del(`/api/notes/${n.id}`, alice);
    expect(await r.json()).toEqual({ deleted: 1 });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await noteExists(n.id)).toBe(false);
    expect(await uploadRowExists(n.key!)).toBe(false);
    expect(await objectExists(n.key!)).toBe(true);
    const fail = await env.DB.prepare("SELECT audio_key, error, attempts FROM deletion_failures WHERE audio_key = ?")
      .bind(n.key)
      .first<{ audio_key: string; error: string; attempts: number }>();
    expect(fail).toMatchObject({ audio_key: n.key, error: "r2 down", attempts: 2 });

    // Still failing: attempts grow, row kept.
    await dailyJob(env);
    const again = await env.DB.prepare("SELECT attempts FROM deletion_failures WHERE audio_key = ?")
      .bind(n.key)
      .first<{ attempts: number }>();
    expect(again!.attempts).toBe(3);

    spy.mockRestore();
    await dailyJob(env);
    expect(await objectExists(n.key!)).toBe(false);
    expect(await env.DB.prepare("SELECT 1 FROM deletion_failures WHERE audio_key = ?").bind(n.key).first()).toBeNull();
  });

  it("dailyJob auto-deletes notes older than auto_delete_days only when enabled", async () => {
    const t = Math.floor(Date.now() / 1000);
    const v = vid();
    const old = await seedNote({ videoId: v, createdAt: t - 61 * DAY, audio: true });
    const mid = await seedNote({ videoId: v, createdAt: t - 31 * DAY, audio: true });
    const fresh = await seedNote({ videoId: v, createdAt: t - DAY, audio: true });

    await setSetting(env, SETTING.autoDeleteEnabled, "0");
    await dailyJob(env);
    await expectKept(old);

    await setSetting(env, SETTING.autoDeleteEnabled, "1");
    await setSetting(env, SETTING.autoDeleteDays, "60");
    await dailyJob(env);
    await expectGone(old);
    await expectKept(mid);

    await setSetting(env, SETTING.autoDeleteDays, "30");
    await dailyJob(env);
    await expectGone(mid);
    await expectKept(fresh);
    await setSetting(env, SETTING.autoDeleteEnabled, "0");
  });
});

/** Inserts `n` text notes in one statement (bypasses the API). IDs are `<prefix><6 digits>`. */
async function seedMany(n: number, opts: { videoId?: string; author?: string; createdAt?: number }) {
  const prefix = randomId().slice(0, 16);
  const t = opts.createdAt ?? Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?)
     INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
     SELECT ? || printf('%06d', x), COALESCE(?, 'vidMany' || ? || x), x % 500, 'text', 'bulk', NULL, 'open', ?, 'x', ?, ? FROM c`,
  )
    .bind(n, prefix, opts.videoId ?? null, prefix, opts.author ?? ALICE, t, t)
    .run();
  return prefix;
}

async function countNotes(videoId: string) {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE video_id = ?").bind(videoId).first<{ n: number }>())!.n;
}

describe("note creation checks the video and caps", () => {
  it("only accepts videos the service account can read, mapping Drive errors like the Drive routes", async () => {
    const cases: [string, number, string][] = [
      ["hiddenVideo00000", 404, "not_shared"],
      ["pdfDocument00000", 415, "not_video"],
      ["errDriveDown0000", 502, "drive_error"],
    ];
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [id, status, code] of cases) {
      const r = await post(`/api/videos/${id}/notes`, bob, { at: 1, kind: "text", body: "x" });
      expect(r.status, id).toBe(status);
      const b = (await r.json()) as any;
      expect(b.error.code).toBe(code);
      if (code === "not_shared") expect(JSON.stringify(b)).not.toContain(SA_EMAIL); // bob is not the host
      expect(await countNotes(id)).toBe(0);
    }

    // The metadata lookup is cached like the stream route's.
    const v = vid();
    await createText(bob, v, 1, "one");
    await createText(bob, v, 2, "two");
    expect(drive.metaCalls.filter((id) => id === v).length).toBe(1);

    // An audio note on an unknown video leaves the upload unattached.
    const key = await fakeUpload(BOB);
    const ra = await post(`/api/videos/hiddenVideo00001/notes`, bob, { at: 1, kind: "audio", audioKey: key });
    expect(ra.status).toBe(404);
    const row = await env.DB.prepare("SELECT note_id FROM audio_uploads WHERE key = ?").bind(key).first<{ note_id: string | null }>();
    expect(row!.note_id).toBeNull();
  });

  it("answers drive_not_configured without a service-account key", async () => {
    await deleteSetting(env, SETTING.serviceAccountKey);
    const v = vid();
    const r = await post(`/api/videos/${v}/notes`, bob, { at: 1, kind: "text", body: "x" });
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).error.code).toBe("drive_not_configured");
    expect(await countNotes(v)).toBe(0);
  });

  it("caps a video at 2000 notes", async () => {
    const v = vid();
    await seedMany(1999, { videoId: v, author: "sub-seeder", createdAt: Math.floor(Date.now() / 1000) - 3 * DAY });
    await createText(bob, v, 1, "the 2000th");
    const r = await post(`/api/videos/${v}/notes`, bob, { at: 1, kind: "text", body: "one too many" });
    expect(r.status).toBe(422);
    const b = (await r.json()) as any;
    expect(b.error.code).toBe("invalid_input");
    expect(b.error.message).toMatch(/2000/);
    expect(await countNotes(v)).toBe(2000);
  });

  it("caps a user at 300 notes in 24 hours (older notes do not count)", async () => {
    const carol = await loginAs({ sub: "sub-carol", email: "carol@example.test", name: "Carol" });
    const dave = await loginAs({ sub: "sub-dave", email: "dave@example.test", name: "Dave" });
    const t = Math.floor(Date.now() / 1000);
    await seedMany(300, { author: "sub-carol", createdAt: t - 60 });
    await seedMany(300, { author: "sub-dave", createdAt: t - DAY - 60 });
    await seedMany(299, { author: "sub-dave", createdAt: t - 60 });

    const v = vid();
    const r = await post(`/api/videos/${v}/notes`, carol, { at: 1, kind: "text", body: "x" });
    expect(r.status).toBe(429);
    expect(((await r.json()) as any).error.code).toBe("rate_limited");
    expect(drive.metaCalls).toEqual([]); // refused before any Drive call

    await createText(dave, v, 1, "the 300th today");
    const r2 = await post(`/api/videos/${v}/notes`, dave, { at: 1, kind: "text", body: "x" });
    expect(r2.status).toBe(429);
    expect(await countNotes(v)).toBe(1);
  });
});

describe("listing", () => {
  it("returns at most 2000 notes, with the tags of the returned notes (chunked)", async () => {
    const v = vid();
    const prefix = await seedMany(2001, { videoId: v, author: "sub-lister" });
    const last = `${prefix}002001`;
    // Make the 2001st sort last, then tag every 7th note (several IN chunks) and the 2001st.
    await env.DB.prepare("UPDATE notes SET at_seconds = 9999 WHERE id = ?").bind(last).run();
    await env.DB.prepare(
      `INSERT INTO note_tags (note_id, tag_id)
       SELECT id, ? FROM notes WHERE video_id = ? AND (CAST(substr(id, 17) AS INTEGER) % 7 = 0 OR id = ?)`,
    )
      .bind(URGENT, v, last)
      .run();
    await env.DB.prepare("INSERT INTO note_tags (note_id, tag_id) VALUES (?, ?)").bind(`${prefix}000014`, IMPORTANT).run();

    const notes = await list(v);
    expect(notes.length).toBe(2000);
    expect(notes.some((n) => n.id === last)).toBe(false);
    const tagged = notes.filter((n) => n.tags.length);
    expect(tagged.length).toBe(Math.floor(2000 / 7));
    expect(tagged.every((n) => Number(n.id.slice(16)) % 7 === 0)).toBe(true);
    const both = notes.find((n) => n.id === `${prefix}000014`).tags.map((t: any) => t.id);
    expect(both.sort()).toEqual([IMPORTANT, URGENT].sort());
  });
});

describe("bulk delete limits and the audio outbox", () => {
  it("deletes at most 3 rounds of 90 per request and reports `more`", async () => {
    const v = vid();
    const audio = [];
    for (let i = 0; i < 5; i++) audio.push(await seedNote({ videoId: v, author: BOB, audio: true }));
    await seedMany(295, { videoId: v, author: BOB });

    const r1 = await post("/api/notes/delete", editor, { videoId: v, all: true });
    expect(await r1.json()).toEqual({ deleted: 270, more: true });
    expect(await countNotes(v)).toBe(30);
    const r2 = await post("/api/notes/delete", editor, { videoId: v, all: true });
    expect(await r2.json()).toEqual({ deleted: 30, more: false });
    for (const n of audio) await expectGone(n);
    for (const n of audio) {
      expect(await env.DB.prepare("SELECT 1 FROM deletion_failures WHERE audio_key = ?").bind(n.key).first()).toBeNull();
    }
    expect(await (await post("/api/notes/delete", editor, { videoId: v, all: true })).json()).toEqual({ deleted: 0, more: false });

    // Exactly 270 left: one request takes all and `more` is false.
    const w = vid();
    await seedMany(270, { videoId: w, author: BOB });
    expect(await (await post("/api/notes/delete", editor, { videoId: w, all: true })).json()).toEqual({ deleted: 270, more: false });
  });

  it("olderThanDays is limited the same way", async () => {
    const t = Math.floor(Date.now() / 1000);
    await seedMany(280, { author: "sub-erin", createdAt: t - 100 * DAY });
    const r1 = await post("/api/notes/delete", host, { olderThanDays: 90 });
    expect(await r1.json()).toEqual({ deleted: 270, more: true });
    const r2 = (await (await post("/api/notes/delete", host, { olderThanDays: 90 })).json()) as { deleted: number; more: boolean };
    expect(r2.more).toBe(false);
    expect(r2.deleted).toBeGreaterThanOrEqual(10);
  });

  it("keeps D1 work small: one SELECT and one batch per round, plus one outbox batch", async () => {
    const v = vid();
    for (let i = 0; i < 3; i++) await seedNote({ videoId: v, author: BOB, audio: true });
    await seedMany(200, { videoId: v, author: BOB });
    const batch = vi.spyOn(env.DB, "batch");
    const prepare = vi.spyOn(env.DB, "prepare");
    const res = await deleteNotesWhere(env, "video_id = ?", [v]);
    expect(res).toEqual({ deleted: 203, more: false });
    // 3 rounds x (1 SELECT + 1 batch of 5: outbox, tags, replies, notes, uploads) + 1 outbox batch of 1.
    expect(batch.mock.calls.length).toBe(4);
    expect(prepare.mock.calls.length).toBe(3 * 6 + 1);
  });

  it("queues audio keys with the row delete, so a failed store delete leaves them for the daily job", async () => {
    const v = vid();
    const n = await seedNote({ videoId: v, author: ALICE, audio: true });
    vi.spyOn(env.AUDIO, "delete").mockImplementation(() => Promise.reject(new Error("boom")));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await deleteNotes(env, [n.id])).toBe(1);
    expect(await noteExists(n.id)).toBe(false);
    const row = await env.DB.prepare("SELECT error, attempts FROM deletion_failures WHERE audio_key = ?")
      .bind(n.key)
      .first<{ error: string; attempts: number }>();
    expect(row).toEqual({ error: "boom", attempts: 2 });
    vi.restoreAllMocks();

    // A row left 'pending' (the request died before the store call) is retried too.
    const key2 = `audio/${randomId()}.webm`;
    await env.AUDIO.put(key2, new Uint8Array([1]));
    await env.DB.prepare(
      "INSERT INTO deletion_failures (audio_key, error, attempts, created_at, last_attempt_at) VALUES (?, 'pending', 0, 0, 0)",
    )
      .bind(key2)
      .run();
    await dailyJob(env);
    expect(await objectExists(n.key!)).toBe(false);
    expect(await objectExists(key2)).toBe(false);
    const left = await env.DB.prepare("SELECT COUNT(*) AS c FROM deletion_failures WHERE audio_key IN (?, ?)")
      .bind(n.key, key2)
      .first<{ c: number }>();
    expect(left!.c).toBe(0);
  });

  it("retryDeletionFailures handles at most 200 keys per run, in batches", async () => {
    await env.DB.prepare("DELETE FROM deletion_failures").run();
    const t = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 250)
       INSERT INTO deletion_failures (audio_key, error, attempts, created_at, last_attempt_at)
       SELECT 'audio/retry' || printf('%08d', x) || '.webm', 'x', 1, ?, ? FROM c`,
    )
      .bind(t, t)
      .run();
    const del = vi.spyOn(env.AUDIO, "delete");
    const prepare = vi.spyOn(env.DB, "prepare");
    await retryDeletionFailures(env, 10_000);
    const keys = del.mock.calls.flatMap((c) => (Array.isArray(c[0]) ? c[0] : [c[0]]));
    expect(keys.length).toBe(200);
    expect(prepare.mock.calls.length).toBe(1 + 3); // 1 SELECT + ceil(200 / 90) deletes
    const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS c FROM deletion_failures").first<{ c: number }>())!.c;
    expect(await count()).toBe(50);

    // Failures bump attempts in one statement per 90 rows.
    del.mockRejectedValue(new Error("kv down"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await retryDeletionFailures(env);
    const rows = await env.DB.prepare("SELECT attempts, error FROM deletion_failures").all<{ attempts: number; error: string }>();
    expect(rows.results.length).toBe(50);
    expect(rows.results.every((r) => r.attempts === 2 && r.error === "kv down")).toBe(true);
    del.mockRestore();
    await retryDeletionFailures(env);
    expect(await count()).toBe(0);
  });

  it("the daily job's limit is DAILY_ROUNDS rounds of 90", async () => {
    const v = vid();
    await seedMany(DAILY_ROUNDS * 90 + 5, { videoId: v, author: "sub-daily" });
    expect(await deleteNotesWhere(env, "video_id = ?", [v], DAILY_ROUNDS)).toEqual({ deleted: DAILY_ROUNDS * 90, more: true });
    expect(await countNotes(v)).toBe(5);
  });
});

describe("admin usage", () => {
  it("is host-only and counts notes and audio", async () => {
    expect((await call("/api/admin/usage", { jar: editor })).status).toBe(403);
    expect((await call("/api/admin/usage", { jar: anon })).status).toBe(401);
    await fakeUpload(ALICE);
    const r = await call("/api/admin/usage", { jar: host });
    expect(r.status).toBe(200);
    const u = (await r.json()) as any;
    const counts = await env.DB.prepare(
      "SELECT (SELECT COUNT(*) FROM notes) AS notes, (SELECT COUNT(*) FROM audio_uploads) AS audioFiles, (SELECT SUM(size) FROM audio_uploads) AS audioBytes",
    ).first();
    expect(u).toMatchObject(counts!);
    expect(u.audioFiles).toBeGreaterThan(0);
    if ("d1Bytes" in u) expect(typeof u.d1Bytes).toBe("number");
  });
});
