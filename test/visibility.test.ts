import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomId } from "../src/core/crypto";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches } from "../src/drive/trust";
import { forgetVideoCtx } from "../src/notes/visibility";
import { GUEST_NOTES_PER_DAY } from "../src/notes/routes";
import { call, loginAs, trustFolders, type Jar } from "./helpers";

// Drive fixtures: "vidA…" lives in FOLDER_A and is owned by OWNER; "vidB…" in
// FOLDER_B owned by someone else; "vidS…" is on a shared drive (no owner);
// "err…" answers 500.
const FOLDER_A = "folderAAAAAAAAAAAAAAAAAAA";
const FOLDER_B = "folderBBBBBBBBBBBBBBBBBBB";
/** Every "fold…" folder lies in this trusted folder (src/drive/trust.ts), as do FOLDER_A and FOLDER_B. */
const TRUSTED_ROOT = "foldTrustedRootAAAAAAAAAA";
const OWNER = "owner@example.test";
const SA_EMAIL = "vis-sa@test-project.iam.gserviceaccount.com";

let saKeyJson = "";
let metaCalls: string[] = [];
let listCalls: string[] = [];

function mockDrive() {
  metaCalls = [];
  listCalls = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.origin === "https://www.googleapis.com" && url.pathname === "/drive/v3/files") {
      // The folder page's subfolder listing: none here.
      if (url.searchParams.get("q")?.includes("mimeType = 'application/vnd.google-apps.folder'")) return Response.json({ files: [] });
      // files.list of a "fold…" folder: two videos owned by OWNER, inside that folder.
      const folder = /'([^']+)' in parents/.exec(url.searchParams.get("q") ?? "")![1]!;
      listCalls.push(folder);
      // "foldbig…" holds 100 videos (two 90-ID chunks); "foldbare…" lists files
      // without owners/parents, like shortcuts listed past the lookup budget.
      const count = folder.startsWith("foldbig") ? 100 : 2;
      const bare = folder.startsWith("foldbare");
      const files = Array.from({ length: count }, (_, k) => k + 1).map((i) => ({
        id: `vidA${folder}${i}`,
        name: `clip${i}.mp4`,
        mimeType: "video/mp4",
        modifiedTime: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(), // newest = highest i
        ...(bare ? {} : { owners: [{ emailAddress: OWNER }], parents: [folder] }),
      }));
      return Response.json({ files });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const id = decodeURIComponent(m[1]!);
      metaCalls.push(id);
      if (id.startsWith("vidA")) return Response.json({ id, name: `${id}.mp4`, mimeType: "video/mp4", owners: [{ emailAddress: OWNER }], parents: [FOLDER_A] });
      if (id.startsWith("vidB")) return Response.json({ id, name: `${id}.mp4`, mimeType: "video/mp4", owners: [{ emailAddress: "else@example.test" }], parents: [FOLDER_B] });
      if (id.startsWith("vidS")) return Response.json({ id, name: `${id}.mp4`, mimeType: "video/mp4", parents: [FOLDER_A] });
      if (id.startsWith("fold")) return Response.json({ id, name: "مجلد", mimeType: "application/vnd.google-apps.folder", parents: [TRUSTED_ROOT] });
      if (id.startsWith("err")) return Response.json({ error: { code: 500, errors: [{ reason: "backendError" }] } }, { status: 500 });
      return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });
}

const J: Record<string, Jar> = {};
const ID = {
  host: "sub-vhost",
  alice: "sub-valice",
  bob: "sub-vbob",
  edA: "sub-veditA",
  edB: "sub-veditB",
  owner: "sub-vowner",
  guest: "g_vguest1",
  guest2: "g_vguest2",
};

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let bin = "";
  for (const b of der) bin += String.fromCharCode(b);
  saKeyJson = JSON.stringify({
    type: "service_account",
    client_email: SA_EMAIL,
    private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----\n`,
    private_key_id: "kidV",
  });
  J.host = await loginAs({ sub: ID.host, email: "vhost@example.test", name: "Host", role: "host" });
  J.alice = await loginAs({ sub: ID.alice, email: "valice@example.test", name: "Alice" });
  J.bob = await loginAs({ sub: ID.bob, email: "vbob@example.test", name: "Bob" });
  J.edA = await loginAs({ sub: ID.edA, email: "veda@example.test", name: "EdA", role: "editor" });
  J.edB = await loginAs({ sub: ID.edB, email: "vedb@example.test", name: "EdB", role: "editor" });
  J.owner = await loginAs({ sub: ID.owner, email: OWNER, name: "Owner" });
  J.guest = await loginAs({ sub: ID.guest, email: "", name: "ضيف", guest: true });
  J.guest2 = await loginAs({ sub: ID.guest2, email: "", name: "ضيف2", guest: true });
  J.anon = new Map();
  await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, 'veda@example.test', 'A', 0)")
    .bind(FOLDER_A)
    .run();
});

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  await trustFolders(TRUSTED_ROOT, FOLDER_A, FOLDER_B);
  forgetVideoCtx();
  await setSetting(env, SETTING.serviceAccountKey, saKeyJson);
  await setSetting(env, SETTING.serviceAccountEmail, SA_EMAIL);
  mockDrive();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await setMode("editors");
});

async function setMode(mode: "editors" | "owner" | "folder") {
  await setSetting(env, SETTING.notesVisibility, mode);
  invalidateSettingsCache();
  forgetVideoCtx();
}

const vid = (prefix: string) => prefix + randomId().replace(/[^A-Za-z0-9]/g, "x");

/** Inserts a note directly; with audio when asked. */
async function seed(videoId: string, authorId: string, opts: { audio?: boolean; at?: number } = {}) {
  const id = randomId();
  const t = Math.floor(Date.now() / 1000);
  let key: string | null = null;
  if (opts.audio) {
    key = `audio/${randomId()}.webm`;
    await env.AUDIO.put(key, new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]));
    await env.DB.prepare(
      "INSERT INTO audio_uploads (key, uploader_id, mime, size, duration, transcript_status, note_id, created_at) VALUES (?, ?, 'audio/webm', 7, 1, 'done', ?, ?)",
    )
      .bind(key, authorId, id, t)
      .run();
  }
  await env.DB.prepare(
    `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?, 'n', ?, ?)`,
  )
    .bind(id, videoId, opts.at ?? 1, key ? "audio" : "text", key ? null : "نص", key, authorId, t, t)
    .run();
  return id;
}

async function listIds(videoId: string, jar: Jar): Promise<string[]> {
  const r = await call(`/api/videos/${videoId}/notes`, { jar });
  expect(r.status).toBe(200);
  return ((await r.json()) as { notes: { id: string }[] }).notes.map((n) => n.id);
}
const patch = (path: string, jar: Jar, body: unknown) => call(path, { method: "PATCH", jar, body: JSON.stringify(body) });
const post = (path: string, jar: Jar, body: unknown) => call(path, { method: "POST", jar, body: JSON.stringify(body) });

const VIEWERS = ["host", "alice", "bob", "edA", "edB", "owner", "guest", "guest2", "anon"] as const;
const EXPECT: Record<"editors" | "owner" | "folder", Record<(typeof VIEWERS)[number], boolean>> = {
  editors: { host: true, alice: true, bob: false, edA: true, edB: true, owner: false, guest: false, guest2: false, anon: false },
  // "owner" (Drive file owner) was removed: a stored value works as "editors" (migration 0010 rewrites it).
  owner: { host: true, alice: true, bob: false, edA: true, edB: true, owner: false, guest: false, guest2: false, anon: false },
  folder: { host: true, alice: true, bob: false, edA: true, edB: false, owner: false, guest: false, guest2: false, anon: false },
};

describe("who sees a note", () => {
  for (const mode of ["editors", "owner", "folder"] as const) {
    it(`${mode === "owner" ? "a stored \"owner\" setting works as editors" : `${mode} mode`}: note list and audio stream`, async () => {
      await setMode(mode);
      const v = vid("vidA");
      const text = await seed(v, ID.alice);
      const audio = await seed(v, ID.alice, { audio: true, at: 2 });
      for (const who of VIEWERS) {
        const ids = await listIds(v, J[who]!);
        const sees = EXPECT[mode][who];
        expect({ who, ids }).toEqual({ who, ids: sees ? [text, audio] : [] });
        const a = await call(`/api/audio/${audio}`, { jar: J[who]! });
        expect({ who, status: a.status }).toEqual({ who, status: sees ? 200 : 404 });
        await a.body?.cancel();
      }
    });
  }

  it("a guest sees their own notes from their browser, and no one else's", async () => {
    const v = vid("vidA");
    const mine = await seed(v, ID.guest);
    await seed(v, ID.alice);
    expect(await listIds(v, J.guest!)).toEqual([mine]);
    expect(await listIds(v, J.guest2!)).toEqual([]);
  });

  it("a guest can write a note through the API", async () => {
    const v = vid("vidA");
    const r = await post(`/api/videos/${v}/notes`, J.guest!, { at: 3, kind: "text", body: "من ضيف" });
    expect(r.status).toBe(201);
    const note = ((await r.json()) as { note: { author: { id: string; guest: boolean } } }).note;
    expect(note.author).toMatchObject({ id: ID.guest, guest: true });
  });

  it("folder mode: a Drive failure hides notes from everyone but host and author", async () => {
    await setMode("folder");
    const v = vid("err");
    const n = await seed(v, ID.alice);
    expect(await listIds(v, J.edA!)).toEqual([]);
    expect(await listIds(v, J.alice!)).toEqual([n]);
    expect(await listIds(v, J.host!)).toEqual([n]);
  });

  it("editors mode never asks Drive", async () => {
    const v = vid("vidA");
    await seed(v, ID.alice);
    await listIds(v, J.edA!);
    expect(metaCalls).toEqual([]);
  });

  it("the per-video summary endpoint is gone", async () => {
    expect((await call(`/api/notes/summary?videoIds=${vid("vidA")}`)).status).toBe(404);
  });
});

describe("what each person may do", () => {
  it("staff change status and delete, but never edit someone else's text", async () => {
    const v = vid("vidA");
    const n = await seed(v, ID.alice);
    const listed = (await (await call(`/api/videos/${v}/notes`, { jar: J.edA! })).json()) as { notes: Record<string, unknown>[] };
    expect(listed.notes[0]).toMatchObject({ canSetStatus: true, canDelete: true, canEdit: false });
    expect((await patch(`/api/notes/${n}`, J.edA!, { status: "done" })).status).toBe(200);
    expect((await patch(`/api/notes/${n}`, J.edA!, { body: "تغيير" })).status).toBe(403);
    expect((await patch(`/api/notes/${n}`, J.edA!, { at: 9 })).status).toBe(403);
    expect((await call(`/api/notes/${n}`, { method: "DELETE", jar: J.edA! })).status).toBe(200);
  });

  it("the author edits, sets status and deletes their own note", async () => {
    const v = vid("vidA");
    const n = await seed(v, ID.alice);
    expect((await patch(`/api/notes/${n}`, J.alice!, { body: "جديد", status: "done" })).status).toBe(200);
    expect((await call(`/api/notes/${n}`, { method: "DELETE", jar: J.alice! })).status).toBe(200);
  });

  it("a member who cannot see a note gets 404 on every write", async () => {
    const v = vid("vidA");
    const n = await seed(v, ID.alice);
    expect((await patch(`/api/notes/${n}`, J.bob!, { status: "done" })).status).toBe(404);
    expect((await call(`/api/notes/${n}`, { method: "DELETE", jar: J.bob! })).status).toBe(404);
    const st = await env.DB.prepare("SELECT status FROM notes WHERE id = ?").bind(n).first<{ status: string }>();
    expect(st!.status).toBe("open");
  });

  it("the Drive file owner who is not an editor gets nothing, even with a stored \"owner\" setting", async () => {
    await setMode("owner");
    const v = vid("vidA");
    const n = await seed(v, ID.alice);
    expect((await patch(`/api/notes/${n}`, J.owner!, { status: "done" })).status).toBe(404);
    expect((await call(`/api/notes/${n}`, { method: "DELETE", jar: J.owner! })).status).toBe(404);
    expect((await patch(`/api/notes/${n}`, J.edB!, { status: "done" })).status).toBe(200);
  });

  it("folder mode: an unassigned editor cannot touch the folder's notes", async () => {
    await setMode("folder");
    const v = vid("vidA");
    const n = await seed(v, ID.alice);
    expect((await patch(`/api/notes/${n}`, J.edB!, { status: "done" })).status).toBe(404);
    expect((await patch(`/api/notes/${n}`, J.edA!, { status: "done" })).status).toBe(200);
  });
});

describe("bulk delete", () => {
  it("refuses ids that include a note the caller may not delete", async () => {
    await setMode("folder");
    const v = vid("vidA");
    const n = await seed(v, ID.alice);
    const r = await post("/api/notes/delete", J.edB!, { ids: [n] });
    expect(r.status).toBe(403);
    expect(await env.DB.prepare("SELECT 1 FROM notes WHERE id = ?").bind(n).first()).not.toBeNull();
    expect((await post("/api/notes/delete", J.edA!, { ids: [n] })).status).toBe(200);
  });

  it("{ videoId, all } by a member deletes only their own notes", async () => {
    const v = vid("vidA");
    const mine = await seed(v, ID.bob);
    const theirs = await seed(v, ID.alice);
    const r = await post("/api/notes/delete", J.bob!, { videoId: v, all: true });
    expect(r.status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM notes WHERE id = ?").bind(mine).first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM notes WHERE id = ?").bind(theirs).first()).not.toBeNull();
  });

  it("{ videoId, all } by staff of that video deletes everyone's notes", async () => {
    const v = vid("vidA");
    await seed(v, ID.bob);
    await seed(v, ID.alice);
    expect((await post("/api/notes/delete", J.edA!, { videoId: v, all: true })).status).toBe(200);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE video_id = ?").bind(v).first<{ n: number }>();
    expect(left!.n).toBe(0);
  });

  it("refuses more than 20 videos in one request outside editors mode", async () => {
    await setMode("folder");
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push(await seed(vid("vidA"), ID.alice));
    const r = await post("/api/notes/delete", J.edA!, { ids });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("too_many_videos");
  });

  it("only the host may delete by age", async () => {
    expect((await post("/api/notes/delete", J.edA!, { olderThanDays: 90, dryRun: true })).status).toBe(403);
    expect((await post("/api/notes/delete", J.alice!, { olderThanDays: 90, dryRun: true })).status).toBe(403);
    expect((await post("/api/notes/delete", J.host!, { olderThanDays: 90, dryRun: true })).status).toBe(200);
  });
});

describe("bulk status", () => {
  const statusOf = async (id: string) =>
    (await env.DB.prepare("SELECT status, updated_at FROM notes WHERE id = ?").bind(id).first<{ status: string; updated_at: number }>())!;

  it("authors change their own notes; any note they may not change gives 403 and nothing changes", async () => {
    const v = vid("vidA");
    const mine = await seed(v, ID.alice);
    const theirs = await seed(v, ID.bob);
    const r = await post("/api/notes/status", J.alice!, { ids: [mine, theirs], status: "done" });
    expect(r.status).toBe(403);
    expect((await statusOf(mine)).status).toBe("open");
    expect((await statusOf(theirs)).status).toBe("open");

    const ok = await post("/api/notes/status", J.alice!, { ids: [mine, randomId()], status: "done" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ updated: 1 }); // unknown IDs are ignored
    expect((await statusOf(mine)).status).toBe("done");
  });

  it("staff change anyone's notes on their videos and updated_at moves", async () => {
    const v = vid("vidA");
    const a = await seed(v, ID.alice);
    const b = await seed(v, ID.bob);
    await env.DB.prepare("UPDATE notes SET updated_at = 0 WHERE id IN (?, ?)").bind(a, b).run();
    const r = await post("/api/notes/status", J.edA!, { ids: [a, b], status: "done" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ updated: 2 });
    for (const id of [a, b]) {
      const s = await statusOf(id);
      expect(s.status).toBe("done");
      expect(s.updated_at).toBeGreaterThan(0);
    }
    const back = await post("/api/notes/status", J.host!, { ids: [a], status: "open" });
    expect(await back.json()).toEqual({ updated: 1 });
    expect((await statusOf(a)).status).toBe("open");
  });

  it("folder mode: an unassigned editor gets 403, the assigned one may", async () => {
    await setMode("folder");
    const n = await seed(vid("vidA"), ID.alice);
    expect((await post("/api/notes/status", J.edB!, { ids: [n], status: "done" })).status).toBe(403);
    expect((await statusOf(n)).status).toBe("open");
    expect((await post("/api/notes/status", J.edA!, { ids: [n], status: "done" })).status).toBe(200);
  });

  it("guests change only their own notes", async () => {
    const v = vid("vidA");
    const own = await seed(v, ID.guest);
    const other = await seed(v, ID.guest2);
    expect((await post("/api/notes/status", J.guest!, { ids: [own], status: "done" })).status).toBe(200);
    expect((await post("/api/notes/status", J.guest!, { ids: [other], status: "done" })).status).toBe(403);
  });

  it("refuses more than 20 videos in one request outside editors mode", async () => {
    await setMode("folder");
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) ids.push(await seed(vid("vidA"), ID.alice));
    const r = await post("/api/notes/status", J.edA!, { ids, status: "done" });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("too_many_videos");
  });

  it("validates input and needs a user", async () => {
    const n = await seed(vid("vidA"), ID.alice);
    expect((await post("/api/notes/status", J.host!, { ids: [], status: "done" })).status).toBe(422);
    expect((await post("/api/notes/status", J.host!, { ids: ["x"], status: "done" })).status).toBe(422);
    expect((await post("/api/notes/status", J.host!, { ids: Array(501).fill(n), status: "done" })).status).toBe(422);
    expect((await post("/api/notes/status", J.host!, { ids: [n], status: "maybe" })).status).toBe(422);
    expect((await post("/api/notes/status", J.host!, { status: "done" })).status).toBe(422);
    expect((await post("/api/notes/status", J.anon!, { ids: [n], status: "done" })).status).toBe(401);
    expect((await statusOf(n)).status).toBe("open");
  });
});

describe("GET /api/folders/:id/notes", () => {
  type FolderNotes = {
    folder: { id: string; name: string; driveUrl: string };
    videos: { id: string }[];
    notes: { id: string; videoId: string }[];
    summary: Record<string, { open: number; urgent: number; total: number }>;
    truncated: boolean;
  };
  const get = async (folder: string, jar: Jar) => {
    const r = await call(`/api/folders/${folder}/notes`, { jar });
    expect(r.status).toBe(200);
    return (await r.json()) as FolderNotes;
  };

  it("each note says whether this person may change its status or delete it", async () => {
    const f = vid("fold");
    const v1 = `vidA${f}1`;
    const a = await seed(v1, ID.alice);
    const b = await seed(v1, ID.bob);
    const flags = (r: FolderNotes, id: string) => (r.notes as unknown as Record<string, unknown>[]).find((n) => n.id === id);
    const asAlice = await get(f, J.alice!);
    expect(flags(asAlice, a)).toMatchObject({ canSetStatus: true, canDelete: true, canEdit: true });
    expect(flags(asAlice, b)).toBeUndefined(); // still hidden
    const asEditor = await get(f, J.edA!);
    expect(flags(asEditor, b)).toMatchObject({ canSetStatus: true, canDelete: true, canEdit: false });
  });

  it("returns the folder's videos and only the notes each person may see", async () => {
    const f = vid("fold");
    const v1 = `vidA${f}1`;
    const v2 = `vidA${f}2`;
    const a = await seed(v1, ID.alice);
    const b = await seed(v1, ID.bob);
    const h = await seed(v2, ID.host);
    await env.DB.prepare("INSERT INTO note_tags (note_id, tag_id) VALUES (?, 'tag_urgent_000000000000')").bind(b).run();

    const asAlice = await get(f, J.alice!);
    expect(asAlice.folder).toEqual({ id: f, name: "مجلد", driveUrl: `https://drive.google.com/drive/folders/${f}` });
    expect(asAlice.videos.map((v) => v.id).sort()).toEqual([v1, v2].sort());
    expect(asAlice.notes.map((n) => n.id)).toEqual([a]);
    expect(asAlice.summary[v1]).toEqual({ open: 1, urgent: 0, total: 1 });
    expect(asAlice.summary[v2]).toEqual({ open: 0, urgent: 0, total: 0 });
    expect(asAlice.truncated).toBe(false);

    const asEditor = await get(f, J.edA!);
    expect(asEditor.notes.map((n) => n.id).sort()).toEqual([a, b, h].sort());
    expect(asEditor.summary[v1]).toEqual({ open: 2, urgent: 1, total: 2 });

    expect((await get(f, J.anon!)).notes).toEqual([]);
  });

  it("returns at most 5000 notes, newest first, and says so", async () => {
    const f = vid("fold");
    const v1 = `vidA${f}1`;
    const t = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 5001)
       INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at)
       SELECT printf('bulk%018d', i) || ?1, ?2, i, 'text', 'x', 'open', ?3, 'H', ?4 + i, ?4 + i FROM k`,
    )
      .bind(f.slice(-4), v1, ID.host, t - 10_000)
      .run();
    const r = await get(f, J.host!);
    expect(r.truncated).toBe(true);
    expect(r.notes.length).toBe(5000);
    expect(r.notes.some((n) => n.id === `bulk${String(1).padStart(18, "0")}${f.slice(-4)}`)).toBe(false);
  });

  it("answers 422 when the link is not a folder", async () => {
    expect((await call(`/api/folders/${vid("vidA")}/notes`, { jar: J.host! })).status).toBe(422);
  });

  it("finds a person's own notes in any chunk, even past 5000 notes by others (review I1)", async () => {
    const f = vid("foldbig");
    const first = `vidA${f}100`; // newest video: first chunk of 90 IDs
    const late = `vidA${f}1`; // oldest video: second chunk
    const t = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 5001)
       INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at)
       SELECT printf('big%019d', i) || ?1, ?2, i, 'text', 'x', 'open', ?3, 'H', ?4 + i, ?4 + i FROM k`,
    )
      .bind(f.slice(-4), first, ID.host, t - 100_000)
      .run();
    const mine = await seed(late, ID.alice);
    const asAlice = await get(f, J.alice!);
    expect(asAlice.notes.map((n) => n.id)).toEqual([mine]);
    expect(asAlice.truncated).toBe(false);
    // The host gets the newest 5000 across the whole folder: alice's note is the newest.
    const asHost = await get(f, J.host!);
    expect(asHost.truncated).toBe(true);
    expect(asHost.notes.length).toBe(5000);
    expect(asHost.notes.some((n) => n.id === mine)).toBe(true);
  });

  it("anonymous visitors cost no note reads and no Drive context lookups (review I4)", async () => {
    await setMode("folder");
    const v = vid("vidA");
    await seed(v, ID.alice);
    expect(await listIds(v, J.anon!)).toEqual([]);
    expect(metaCalls).toEqual([]);
  });
});

describe("guest write budget (review I3)", () => {
  const dayStart = () => {
    const t = Math.floor(Date.now() / 1000);
    return t - (t % 86_400);
  };
  afterEach(async () => {
    await env.DB.prepare("DELETE FROM rate_limits WHERE bucket LIKE 'guest-notes:%'").run();
  });

  it("caps the notes all guests together may write in a day; accounts are unaffected", async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO rate_limits (bucket, count, expires_at) VALUES (?, ?, ?)")
      .bind(`guest-notes:all:${dayStart()}`, GUEST_NOTES_PER_DAY, dayStart() + 86_400)
      .run();
    const v = vid("vidA");
    const g = await post(`/api/videos/${v}/notes`, J.guest!, { at: 1, kind: "text", body: "x" });
    expect(g.status).toBe(429);
    const a = await post(`/api/videos/${v}/notes`, J.alice!, { at: 1, kind: "text", body: "x" });
    expect(a.status).toBe(201);
  });
});
