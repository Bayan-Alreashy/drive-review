import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomId } from "../src/core/crypto";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches } from "../src/drive/trust";
import { forgetVideoCtx } from "../src/notes/visibility";
import { dailyJob } from "../src/notes/cron";
import { call, loginAs, trustFolders, type Jar } from "./helpers";

// Same Drive fixtures as visibility.test.ts: "vidA…" lives in FOLDER_A and is
// owned by OWNER; a "fold…" folder lists two videos `vidA<folder>1..2` owned
// by OWNER inside that folder.
const FOLDER_A = "folderAAAAAAAAAAAAAAAAAAA";
/** Every "fold…" folder lies in this trusted folder (src/drive/trust.ts), as do FOLDER_A and FOLDER_B. */
const TRUSTED_ROOT = "foldTrustedRootAAAAAAAAAA";
const OWNER = "rowner@example.test";
const SA_EMAIL = "rep-sa@test-project.iam.gserviceaccount.com";
let saKeyJson = "";

function mockDrive() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.origin === "https://www.googleapis.com" && url.pathname === "/drive/v3/files") {
      const folder = /'([^']+)' in parents/.exec(url.searchParams.get("q") ?? "")![1]!;
      const files = [1, 2].map((i) => ({
        id: `vidA${folder}${i}`,
        name: `clip${i}.mp4`,
        mimeType: "video/mp4",
        modifiedTime: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(),
        owners: [{ emailAddress: OWNER }],
        parents: [folder],
      }));
      return Response.json({ files });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const id = decodeURIComponent(m[1]!);
      if (id.startsWith("vidA")) return Response.json({ id, name: `${id}.mp4`, mimeType: "video/mp4", owners: [{ emailAddress: OWNER }], parents: [FOLDER_A] });
      if (id.startsWith("fold")) return Response.json({ id, name: "مجلد", mimeType: "application/vnd.google-apps.folder", parents: [TRUSTED_ROOT] });
      return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });
}

const J: Record<string, Jar> = {};
const ID = {
  host: "sub-rhost",
  alice: "sub-ralice",
  bob: "sub-rbob",
  edA: "sub-reditA",
  edB: "sub-reditB",
  owner: "sub-rowner",
  guest: "g_rguest1",
  guest2: "g_rguest2",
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
    private_key_id: "kidR",
  });
  J.host = await loginAs({ sub: ID.host, email: "rhost@example.test", name: "Host", role: "host" });
  J.alice = await loginAs({ sub: ID.alice, email: "ralice@example.test", name: "Alice" });
  J.bob = await loginAs({ sub: ID.bob, email: "rbob@example.test", name: "Bob" });
  J.edA = await loginAs({ sub: ID.edA, email: "reda@example.test", name: "EdA", role: "editor" });
  J.edB = await loginAs({ sub: ID.edB, email: "redb@example.test", name: "EdB", role: "editor" });
  J.owner = await loginAs({ sub: ID.owner, email: OWNER, name: "Owner" });
  J.guest = await loginAs({ sub: ID.guest, email: "", name: "ضيف", guest: true });
  J.guest2 = await loginAs({ sub: ID.guest2, email: "", name: "ضيف2", guest: true });
  J.anon = new Map();
  await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, 'reda@example.test', 'A', 0)")
    .bind(FOLDER_A)
    .run();
});

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  await trustFolders(TRUSTED_ROOT, FOLDER_A);
  forgetVideoCtx();
  await env.DB.prepare("DELETE FROM notes WHERE parent_id IS NOT NULL").run();
  await env.DB.prepare("DELETE FROM note_tags").run();
  await env.DB.prepare("DELETE FROM notes").run();
  await env.DB.prepare("DELETE FROM rate_limits").run();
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

const vid = () => "vidA" + randomId().replace(/[^A-Za-z0-9]/g, "x");
const t0 = () => Math.floor(Date.now() / 1000);

async function seed(videoId: string, authorId: string, opts: { at?: number; createdAt?: number } = {}) {
  const id = randomId();
  const t = opts.createdAt ?? t0();
  await env.DB.prepare(
    `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at)
     VALUES (?, ?, ?, 'text', 'ملاحظة', NULL, 'open', ?, 'n', ?, ?)`,
  )
    .bind(id, videoId, opts.at ?? 1, authorId, t, t)
    .run();
  return id;
}

async function seedReply(parentId: string, authorId: string, body = "ردّ", createdAt?: number) {
  const id = randomId();
  const t = createdAt ?? t0();
  await env.DB.prepare(
    `INSERT INTO notes (id, video_id, at_seconds, kind, body, audio_key, status, author_id, author_name, created_at, updated_at, parent_id)
     SELECT ?, video_id, at_seconds, 'text', ?, NULL, 'open', ?, 'r', ?, ?, id FROM notes WHERE id = ?`,
  )
    .bind(id, body, authorId, t, t, parentId)
    .run();
  return id;
}

const post = (path: string, jar: Jar, body: unknown) => call(path, { method: "POST", jar, body: JSON.stringify(body) });
const patch = (path: string, jar: Jar, body: unknown) => call(path, { method: "PATCH", jar, body: JSON.stringify(body) });
const del = (path: string, jar: Jar) => call(path, { method: "DELETE", jar });
const exists = async (id: string) => !!(await env.DB.prepare("SELECT 1 FROM notes WHERE id = ?").bind(id).first());

interface ListedNote {
  id: string;
  replies: { id: string; body: string; author: { id: string; name: string }; canEdit: boolean; canDelete: boolean }[];
}
async function list(videoId: string, jar: Jar): Promise<ListedNote[]> {
  const r = await call(`/api/videos/${videoId}/notes`, { jar });
  expect(r.status).toBe(200);
  return ((await r.json()) as { notes: ListedNote[] }).notes;
}
const shape = (notes: ListedNote[]) => notes.map((n) => ({ id: n.id, replies: n.replies.map((r) => r.id) }));

const VIEWERS = ["host", "alice", "bob", "edA", "edB", "owner", "guest", "guest2", "anon"] as const;
type V = (typeof VIEWERS)[number];
/** Who sees a note by Alice on a vidA video (same table as visibility.test.ts). */
const SEES: Record<"editors" | "owner" | "folder", Record<V, boolean>> = {
  editors: { host: true, alice: true, bob: false, edA: true, edB: true, owner: false, guest: false, guest2: false, anon: false },
  // The removed "owner" mode: a stored value works as "editors".
  owner: { host: true, alice: true, bob: false, edA: true, edB: true, owner: false, guest: false, guest2: false, anon: false },
  folder: { host: true, alice: true, bob: false, edA: true, edB: false, owner: false, guest: false, guest2: false, anon: false },
};

// ------------------------------------------------------------------ create

describe("POST /api/notes/:id/replies", () => {
  it("the parent's author, staff and the host may reply; the reply copies the parent's video and time", async () => {
    const v = vid();
    const n = await seed(v, ID.alice, { at: 12.5 });
    for (const who of ["alice", "edA", "host"] as const) {
      const r = await post(`/api/notes/${n}/replies`, J[who]!, { body: `  من ${who}  ` });
      expect({ who, status: r.status }).toEqual({ who, status: 201 });
      const { reply } = (await r.json()) as { reply: Record<string, unknown> };
      expect(reply).toMatchObject({ noteId: n, body: `من ${who}`, author: { id: ID[who] }, canEdit: true, canDelete: true });
      expect(Object.keys(reply).sort()).toEqual(["author", "body", "canDelete", "canEdit", "createdAt", "id", "noteId", "updatedAt"]);
      const row = await env.DB.prepare("SELECT video_id, at_seconds, kind, status, parent_id FROM notes WHERE id = ?")
        .bind(reply.id as string)
        .first();
      expect(row).toEqual({ video_id: v, at_seconds: 12.5, kind: "text", status: "open", parent_id: n });
    }
  });

  it("someone who cannot see the parent gets 404 (not signed in: 401); nothing is stored", async () => {
    const v = vid();
    const n = await seed(v, ID.alice);
    expect((await post(`/api/notes/${n}/replies`, J.bob!, { body: "x" })).status).toBe(404);
    expect((await post(`/api/notes/${n}/replies`, J.guest!, { body: "x" })).status).toBe(404);
    expect((await post(`/api/notes/${n}/replies`, J.anon!, { body: "x" })).status).toBe(401);
    expect((await post(`/api/notes/${randomId()}/replies`, J.host!, { body: "x" })).status).toBe(404);
    expect((await post(`/api/notes/bad id/replies`, J.host!, { body: "x" })).status).toBe(422);
    await setMode("folder");
    expect((await post(`/api/notes/${n}/replies`, J.edB!, { body: "x" })).status).toBe(404);
    const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE parent_id = ?").bind(n).first<{ n: number }>();
    expect(c!.n).toBe(0);
  });

  it("a guest replies to their own note and sees the host's reply", async () => {
    const v = vid();
    const n = await seed(v, ID.guest);
    expect((await post(`/api/notes/${n}/replies`, J.guest!, { body: "من الضيف" })).status).toBe(201);
    expect((await post(`/api/notes/${n}/replies`, J.host!, { body: "من المضيف" })).status).toBe(201);
    const [note] = await list(v, J.guest!);
    expect(note!.replies.map((r) => r.body)).toEqual(["من الضيف", "من المضيف"]);
    expect(await list(v, J.guest2!)).toEqual([]);
  });

  it("replying to a reply is 422 for someone who sees it, 404 for anyone else", async () => {
    const v = vid();
    const n = await seed(v, ID.alice);
    const r = await seedReply(n, ID.host);
    const res = await post(`/api/notes/${r}/replies`, J.alice!, { body: "x" });
    expect(res.status).toBe(422);
    expect((await post(`/api/notes/${r}/replies`, J.bob!, { body: "x" })).status).toBe(404);
  });

  it("body is 1..2000 characters after trimming", async () => {
    const n = await seed(vid(), ID.alice);
    for (const body of ["", "   ", "x".repeat(2001), 5, null, undefined]) {
      const r = await post(`/api/notes/${n}/replies`, J.alice!, body === undefined ? {} : { body });
      expect({ body, status: r.status }).toEqual({ body, status: 422 });
    }
    expect((await call(`/api/notes/${n}/replies`, { method: "POST", jar: J.alice!, body: "nope" })).status).toBe(422);
    expect((await post(`/api/notes/${n}/replies`, J.alice!, { body: "x".repeat(2000) })).status).toBe(201);
  });
});

// -------------------------------------------------------------- visibility

describe("who sees replies", () => {
  for (const mode of ["editors", "owner", "folder"] as const) {
    it(`${mode === "owner" ? "a stored \"owner\" setting (works as editors)" : `${mode} mode`}: video notes list, folder notes and counts`, async () => {
      await setMode(mode);
      const v = `vidA${FOLDER_A}1`;
      const parent = await seed(v, ID.alice);
      const fromHost = await seedReply(parent, ID.host, "من المضيف", t0() - 10);
      const fromAlice = await seedReply(parent, ID.alice, "من أليس", t0() - 5);
      for (const who of VIEWERS) {
        const want = SEES[mode][who] ? [{ id: parent, replies: [fromHost, fromAlice] }] : [];
        expect({ who, notes: shape(await list(v, J[who]!)) }).toEqual({ who, notes: want });

        const r = await call(`/api/folders/${FOLDER_A}/notes`, { jar: J[who]! });
        expect(r.status).toBe(200);
        const body = (await r.json()) as { notes: ListedNote[]; summary: Record<string, { total: number; open: number }> };
        expect({ who, notes: shape(body.notes) }).toEqual({ who, notes: want });
        expect({ who, total: body.summary[v]!.total, open: body.summary[v]!.open }).toEqual({
          who,
          total: want.length,
          open: want.length,
        });
      }
    });
  }

  it("a member sees staff replies on their own note, and only that note", async () => {
    const v = vid();
    const mine = await seed(v, ID.bob);
    const other = await seed(v, ID.alice, { at: 2 });
    const r1 = await seedReply(mine, ID.edA);
    await seedReply(other, ID.edA);
    expect(shape(await list(v, J.bob!))).toEqual([{ id: mine, replies: [r1] }]);
  });

  it("a reply's author who no longer sees the parent sees nothing in lists, but may still edit it", async () => {
    await setMode("folder");
    const v = vid();
    const n = await seed(v, ID.alice);
    const r = await seedReply(n, ID.edB);
    expect(await list(v, J.edB!)).toEqual([]);
    expect((await patch(`/api/replies/${r}`, J.edB!, { body: "تعديل" })).status).toBe(200);
  });

  it("tag and status filters apply to notes, never to replies as notes", async () => {
    const v = vid();
    const n = await seed(v, ID.alice);
    await seedReply(n, ID.host);
    const r = await call(`/api/videos/${v}/notes?status=open`, { jar: J.host! });
    const notes = ((await r.json()) as { notes: ListedNote[] }).notes;
    expect(notes.map((x) => x.id)).toEqual([n]);
    expect(notes[0]!.replies).toHaveLength(1);
  });


  it("admin usage and the age dry run count notes, not replies", async () => {
    const old = t0() - 100 * 86_400;
    const n = await seed(vid(), ID.alice, { createdAt: old });
    await seedReply(n, ID.host, "ردّ", old + 1);
    await seedReply(n, ID.host, "ردّ", old + 2);
    const u = (await (await call("/api/admin/usage", { jar: J.host! })).json()) as { notes: number; replies: number };
    expect(u).toMatchObject({ notes: 1, replies: 2 });
    const d = (await (await post("/api/notes/delete", J.host!, { olderThanDays: 90, dryRun: true })).json()) as { count: number };
    expect(d.count).toBe(1);
  });
});

// ------------------------------------------------------------- note routes

describe("note routes leave replies alone", () => {
  it("PATCH and DELETE /api/notes/:id answer 404 for a reply", async () => {
    const n = await seed(vid(), ID.alice);
    const r = await seedReply(n, ID.host);
    expect((await patch(`/api/notes/${r}`, J.host!, { status: "done" })).status).toBe(404);
    expect((await patch(`/api/notes/${r}`, J.host!, { body: "x" })).status).toBe(404);
    expect((await del(`/api/notes/${r}`, J.host!)).status).toBe(404);
    expect(await exists(r)).toBe(true);
  });

  it("bulk status ignores reply IDs like unknown IDs", async () => {
    const n = await seed(vid(), ID.alice);
    const r = await seedReply(n, ID.host);
    const a = await post("/api/notes/status", J.host!, { ids: [r], status: "done" });
    expect(await a.json()).toEqual({ updated: 0 });
    const b = await post("/api/notes/status", J.alice!, { ids: [n, r], status: "done" });
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual({ updated: 1 });
    const row = await env.DB.prepare("SELECT status FROM notes WHERE id = ?").bind(r).first<{ status: string }>();
    expect(row!.status).toBe("open");
    // Someone who cannot see the reply learns nothing: same answer as an unknown ID.
    const c = await post("/api/notes/status", J.bob!, { ids: [r], status: "done" });
    expect({ s: c.status, b: await c.json() }).toEqual({ s: 200, b: { updated: 0 } });
  });

  it("bulk delete ignores reply IDs like unknown IDs", async () => {
    const n = await seed(vid(), ID.alice);
    const r = await seedReply(n, ID.host);
    expect(await (await post("/api/notes/delete", J.host!, { ids: [r] })).json()).toEqual({ deleted: 0 });
    expect(await (await post("/api/notes/delete", J.alice!, { ids: [r] })).json()).toEqual({ deleted: 0 });
    const c = await post("/api/notes/delete", J.bob!, { ids: [r] });
    expect({ s: c.status, b: await c.json() }).toEqual({ s: 200, b: { deleted: 0 } });
    expect(await exists(r)).toBe(true);
  });
});

// ------------------------------------------------------------ edit, delete

describe("PATCH and DELETE /api/replies/:id", () => {
  it("edit: the reply's author and the host; delete: also staff for the video", async () => {
    const v = vid();
    const n = await seed(v, ID.alice);
    const r = await seedReply(n, ID.edA);
    const listed = (await list(v, J.edB!))[0]!.replies[0]!;
    expect(listed).toMatchObject({ canEdit: false, canDelete: true });
    expect((await list(v, J.alice!))[0]!.replies[0]).toMatchObject({ canEdit: false, canDelete: false });
    expect((await list(v, J.edA!))[0]!.replies[0]).toMatchObject({ canEdit: true, canDelete: true });

    expect((await patch(`/api/replies/${r}`, J.alice!, { body: "x" })).status).toBe(403);
    expect((await patch(`/api/replies/${r}`, J.edB!, { body: "x" })).status).toBe(403);
    expect((await patch(`/api/replies/${r}`, J.bob!, { body: "x" })).status).toBe(404);
    expect((await patch(`/api/replies/${r}`, J.anon!, { body: "x" })).status).toBe(401);
    const ok = await patch(`/api/replies/${r}`, J.edA!, { body: "  معدّل  " });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { reply: { body: string } }).reply.body).toBe("معدّل");
    expect((await patch(`/api/replies/${r}`, J.host!, { body: "من المضيف" })).status).toBe(200);
    expect((await patch(`/api/replies/${r}`, J.edA!, { body: "" })).status).toBe(422);
    expect((await patch(`/api/replies/${r}`, J.edA!, { body: "x".repeat(2001) })).status).toBe(422);

    expect((await del(`/api/replies/${r}`, J.alice!)).status).toBe(403);
    expect((await del(`/api/replies/${r}`, J.bob!)).status).toBe(404);
    expect(await exists(r)).toBe(true);
    expect((await del(`/api/replies/${r}`, J.edB!)).status).toBe(200);
    expect(await exists(r)).toBe(false);
    expect(await exists(n)).toBe(true);
    expect((await del(`/api/replies/${r}`, J.host!)).status).toBe(404);
  });

  it("folder mode: an unassigned editor may not delete; the author and host may", async () => {
    await setMode("folder");
    const n = await seed(vid(), ID.alice);
    const r1 = await seedReply(n, ID.alice);
    const r2 = await seedReply(n, ID.edA);
    expect((await del(`/api/replies/${r1}`, J.edB!)).status).toBe(404);
    expect((await del(`/api/replies/${r1}`, J.alice!)).status).toBe(200);
    expect((await del(`/api/replies/${r2}`, J.host!)).status).toBe(200);
  });

  it("a note ID is not a reply: 404", async () => {
    const n = await seed(vid(), ID.alice);
    expect((await patch(`/api/replies/${n}`, J.host!, { body: "x" })).status).toBe(404);
    expect((await del(`/api/replies/${n}`, J.host!)).status).toBe(404);
    expect(await exists(n)).toBe(true);
  });
});

// ----------------------------------------------------------------- cascade

describe("deleting a note deletes its replies", () => {
  const count = async (parent: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE parent_id = ?").bind(parent).first<{ n: number }>())!.n;

  it("DELETE /api/notes/:id", async () => {
    const n = await seed(vid(), ID.alice);
    await seedReply(n, ID.host);
    await seedReply(n, ID.alice);
    expect(await (await del(`/api/notes/${n}`, J.alice!)).json()).toEqual({ deleted: 1 });
    expect(await count(n)).toBe(0);
  });

  it("bulk { ids } and { videoId, all }", async () => {
    const v = vid();
    const a = await seed(v, ID.alice);
    const b = await seed(v, ID.alice, { at: 2 });
    await seedReply(a, ID.host);
    await seedReply(b, ID.host);
    expect(await (await post("/api/notes/delete", J.alice!, { ids: [a] })).json()).toEqual({ deleted: 1 });
    expect(await count(a)).toBe(0);
    expect(await count(b)).toBe(1);
    // A member's "all" means their own notes; the host's reply goes with Alice's note.
    expect(await (await post("/api/notes/delete", J.alice!, { videoId: v, all: true })).json()).toEqual({ deleted: 1, more: false });
    expect(await count(b)).toBe(0);
  });

  it("the daily auto-delete", async () => {
    const old = t0() - 40 * 86_400;
    const n = await seed(vid(), ID.alice, { createdAt: old });
    const r = await seedReply(n, ID.host); // newer than the cutoff
    await setSetting(env, SETTING.autoDeleteEnabled, "1");
    await setSetting(env, SETTING.autoDeleteDays, "30");
    invalidateSettingsCache();
    try {
      await dailyJob(env);
    } finally {
      await setSetting(env, SETTING.autoDeleteEnabled, "0");
      invalidateSettingsCache();
    }
    expect(await exists(n)).toBe(false);
    expect(await exists(r)).toBe(false);
  });
});

describe("caps", () => {
  it("replies count toward the per-user daily cap", async () => {
    const { MAX_NOTES_PER_USER_DAY } = await import("../src/notes/routes");
    const v = vid();
    const n = await seed(v, ID.alice);
    const t = t0();
    const stmts = Array.from({ length: MAX_NOTES_PER_USER_DAY }, () =>
      env.DB.prepare(
        `INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at)
         VALUES (?, ?, 1, 'text', 'x', 'open', ?, 'n', ?, ?)`,
      ).bind(randomId(), vid(), ID.bob, t, t),
    );
    await env.DB.batch(stmts);
    // Bob is now at the cap; make him able to see the note by authoring one.
    const own = await seed(v, ID.bob, { at: 3 });
    expect((await post(`/api/notes/${own}/replies`, J.bob!, { body: "x" })).status).toBe(429);
    expect((await post(`/api/notes/${n}/replies`, J.alice!, { body: "x" })).status).toBe(201);
  });
});
