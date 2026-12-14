// Folders shared only as "Anyone with the link": Drive hides the parents of what is inside them, so the
// parent walk cannot connect a video to its trusted folder. Membership recorded from the listings of
// trusted folders (D1, folder_members) and the ?f=<folder> confirmation make them play.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches, MAX_TRUST_DEPTH } from "../src/drive/trust";
import { call, loginAs, type Jar } from "./helpers";

const SA_EMAIL = "links@test-project.iam.gserviceaccount.com";
const HOST = "host@example.test";
const EDITOR = "editor@example.test";
const STRANGER = "stranger@evil.test";
const FOLDER_MIME = "application/vnd.google-apps.folder";

// A link-shared tree owned by a stranger: ROOT > SUB1 > SUB2, one video on each level.
const ROOT = "linkRootAAAAAAAAAAAAAAAA";
const SUB1 = "linkSub1AAAAAAAAAAAAAAAA";
const SUB2 = "linkSub2AAAAAAAAAAAAAAAA";
const V0 = "linkVid0AAAAAAAAAAAAAAAA";
const V1 = "linkVid1AAAAAAAAAAAAAAAA";
const V2 = "linkVid2AAAAAAAAAAAAAAAA";
// Another link-shared folder, never trusted, with its own video.
const OTHER = "linkOtherAAAAAAAAAAAAAAA";
const V_OTHER = "linkVidOtherAAAAAAAAAAAA";
// A host-owned folder (rule 1: only its host-owned files pass; it is not a trusted location).
const F_HOST = "linkHostFolderAAAAAAAAAA";
const V_STRANGER_IN_HOST = "linkVidStrInHostAAAAAAAA";
// Rows only (no Drive files needed beyond the video): a cycle and a long chain.
const CYC_A = "linkCycleAAAAAAAAAAAAAAA";
const CYC_B = "linkCycleBBBBBBBBBBBBBBB";
const V_CYC = "linkVidCycleAAAAAAAAAAAA";
const V_CHAIN = "linkVidChainAAAAAAAAAAAA";
const chain = (i: number) => `linkChain${String(i).padStart(2, "0")}AAAAAAAAAAAAA`;
// Mixed path: S_VIS shows its parent (trusted T_VIS); V_MIX inside it hides its parents.
const T_VIS = "linkVisRootAAAAAAAAAAAAA";
const S_VIS = "linkVisSubAAAAAAAAAAAAAA";
const V_MIX = "linkVidMixAAAAAAAAAAAAAA";
// A link-shared folder with exactly MAX_SUBFOLDERS subfolders (the subfolder listing may be cut).
const FULL = "linkFullAAAAAAAAAAAAAAAA";
const fullSub = (i: number) => `linkFullSub${String(i).padStart(3, "0")}AAAAAAAAAA`;
// A folder whose listing never ends (pagination cap).
const ENDLESS = "linkEndlessAAAAAAAAAAAAA";
const V_ENDLESS = "linkVidEndlessAAAAAAAAAA";

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  owners: string[];
  /** Where the file really is: files.list returns it as `parents`; files.get omits it (link sharing). */
  parent: string | null;
  /** files.get shows the parent (shared with the service account). */
  showParents?: boolean;
}

function files(): FakeFile[] {
  const fold = (id: string, name: string, parent: string | null, owner = STRANGER, showParents = false): FakeFile => ({ id, name, mimeType: FOLDER_MIME, owners: [owner], parent, showParents });
  const vid = (id: string, parent: string | null, owner = STRANGER, showParents = false): FakeFile => ({ id, name: `${id}.mp4`, mimeType: "video/mp4", owners: [owner], parent, showParents });
  const out = [
    fold(ROOT, "Client link folder", null),
    fold(SUB1, "Round 1", ROOT),
    fold(SUB2, "Round 2", SUB1),
    vid(V0, ROOT),
    vid(V1, SUB1),
    vid(V2, SUB2),
    fold(OTHER, "Not trusted", null),
    vid(V_OTHER, OTHER),
    fold(F_HOST, "host folder", "rootOfHostXXXXXXXXXXX", HOST, true),
    vid(V_STRANGER_IN_HOST, F_HOST, STRANGER, true),
    fold(CYC_A, "a", null),
    fold(CYC_B, "b", null),
    vid(V_CYC, CYC_A),
    vid(V_CHAIN, chain(MAX_TRUST_DEPTH + 2)),
    fold(ENDLESS, "endless", null),
    vid(V_ENDLESS, null),
  ];
  for (let i = 0; i <= MAX_TRUST_DEPTH + 2; i++) out.push(fold(chain(i), `c${i}`, null));
  out.push(fold(T_VIS, "visible root", null), fold(S_VIS, "visible sub", T_VIS, STRANGER, true), vid(V_MIX, S_VIS));
  out.push(fold(FULL, "full", null));
  for (let i = 0; i < 100; i++) out.push(fold(fullSub(i), `s${i}`, FULL));
  return out;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

interface Fake {
  all: number;
  /** files.get (metadata) calls. */
  gets: number;
  /** Moves a file to another folder (as a collaborator would in Drive). */
  move: (id: string, parent: string | null) => void;
  lists: string[];
  media: string[];
  unauthorizedOnce: boolean;
}

function mockDrive(): Fake {
  const all = new Map(files().map((f) => [f.id, f]));
  const fake: Fake = { all: 0, gets: 0, lists: [], media: [], unauthorizedOnce: false, move: (id, parent) => (all.get(id)!.parent = parent) };
  // Like the real Drive API for a link-shared item: files.list (`'<folder>' in parents`) returns the
  // parents, files.get by the service account omits them.
  const meta = (f: FakeFile, listed = false) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    modifiedTime: "2026-01-01T00:00:00.000Z",
    owners: f.owners.map((e) => ({ emailAddress: e })),
    ...((f.showParents || listed) && f.parent ? { parents: [f.parent] } : {}),
    hasThumbnail: f.mimeType !== FOLDER_MIME,
    ...(f.mimeType !== FOLDER_MIME ? { thumbnailLink: `https://lh3.googleusercontent.com/t/${f.id}=s220` } : {}),
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    fake.all++;
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.hostname === "lh3.googleusercontent.com") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    if (url.origin === "https://www.googleapis.com" && fake.unauthorizedOnce) {
      fake.unauthorizedOnce = false;
      return Response.json({ error: { code: 401, errors: [{ reason: "authError" }] } }, { status: 401 });
    }
    if (url.origin === "https://www.googleapis.com" && url.pathname === "/drive/v3/files") {
      const q = url.searchParams.get("q")!;
      const parent = /^'([^']+)' in parents/.exec(q)![1]!;
      fake.lists.push(parent);
      if (parent === ENDLESS) {
        // Always one more page, never the video asked for.
        return Response.json({ nextPageToken: `p${fake.lists.length}`, files: [{ id: `linkFillerAAAAAAAAAA${fake.lists.length}` }] });
      }
      const onlyFolders = q.includes(`mimeType = '${FOLDER_MIME}'`);
      const onlyVideos = q.includes("mimeType contains 'video/'");
      const kids = [...all.values()].filter(
        (f) => f.parent === parent && (onlyFolders ? f.mimeType === FOLDER_MIME : onlyVideos ? f.mimeType.startsWith("video/") : true),
      );
      return Response.json({ files: kids.map((f) => meta(f, true)) });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const f = all.get(decodeURIComponent(m[1]!));
      if (!f) return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
      if (url.searchParams.get("alt") === "media") {
        fake.media.push(f.id);
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "video/mp4", "Content-Length": "3" } });
      }
      fake.gets++;
      return Response.json(meta(f));
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });
  return fake;
}

let saKey = "";
let host: Jar;
let editor: Jar;
let member: Jar;
let guest: Jar;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let bin = "";
  for (const b of der) bin += String.fromCharCode(b);
  saKey = JSON.stringify({
    type: "service_account",
    client_email: SA_EMAIL,
    private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----\n`,
    private_key_id: "kidL",
  });
});

beforeEach(async () => {
  clearDriveTokenCache();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM trusted_folders"),
    env.DB.prepare("DELETE FROM folder_members"),
    env.DB.prepare("DELETE FROM rate_limits"),
    env.DB.prepare("DELETE FROM folder_editors"),
  ]);
  await setSetting(env, SETTING.serviceAccountKey, saKey);
  await setSetting(env, SETTING.serviceAccountEmail, SA_EMAIL);
  host = await loginAs({ sub: "sub-host", email: HOST, role: "host" });
  editor = await loginAs({ sub: "sub-editor", email: EDITOR, role: "editor" });
  member = await loginAs({ sub: "sub-member", email: "member@example.test" });
  guest = await loginAs({ sub: "g_guest", email: "", guest: true });
  invalidateTrustCaches();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

async function trust(id: string) {
  await env.DB.prepare("INSERT OR IGNORE INTO trusted_folders (folder_id, name, added_by, added_at) VALUES (?, 'x', NULL, 0)").bind(id).run();
  invalidateTrustCaches();
}

async function rows(): Promise<{ item_id: string; folder_id: string }[]> {
  return (await env.DB.prepare("SELECT item_id, folder_id FROM folder_members ORDER BY folder_id, item_id").all<{ item_id: string; folder_id: string }>()).results;
}

async function expectDenied(r: Response, label = "") {
  expect(r.status, label).toBe(403);
  expect(((await r.json()) as { error: { code: string } }).error.code, label).toBe("not_trusted");
}

async function expectPlays(id: string, query = "", jar?: Jar) {
  expect((await call(`/api/videos/${id}${query}`, jar ? { jar } : {})).status, `meta ${id}`).toBe(200);
  expect([200, 206], `stream ${id}`).toContain((await call(`/api/videos/${id}/stream`, { headers: { Range: "bytes=0-1" } })).status);
  expect((await call(`/api/videos/${id}/thumbnail`)).status, `thumbnail ${id}`).toBe(200);
}

async function expectBlocked(id: string) {
  await expectDenied(await call(`/api/videos/${id}`), `meta ${id}`);
  await expectDenied(await call(`/api/videos/${id}/stream`), `stream ${id}`);
  await expectDenied(await call(`/api/videos/${id}/thumbnail`), `thumbnail ${id}`);
}

type Listing = { videos: { id: string }[]; subfolders: { id: string; name: string }[] };
const list = async (id: string) => {
  const r = await call(`/api/folders/${id}`);
  expect(r.status, `folder ${id}`).toBe(200);
  return (await r.json()) as Listing;
};

describe("a trusted link-shared folder", () => {
  it("lists its video, and the video plays (meta, stream, thumbnail) after the listing, even after a cached denial", async () => {
    mockDrive();
    await expectBlocked(V0);
    await trust(ROOT);
    await expectDenied(await call(`/api/videos/${V0}`)); // never listed, no folder context
    const l = await list(ROOT);
    expect(l.videos.map((v) => v.id)).toEqual([V0]);
    expect(l.subfolders).toEqual([{ id: SUB1, name: "Round 1" }]);
    await expectPlays(V0);
    expect(await rows()).toEqual([
      { item_id: SUB1, folder_id: ROOT },
      { item_id: V0, folder_id: ROOT },
    ]);
  });

  it("subfolders at any depth list and their videos play (two levels down)", async () => {
    mockDrive();
    await trust(ROOT);
    await list(ROOT);
    const l1 = await list(SUB1);
    expect(l1.videos.map((v) => v.id)).toEqual([V1]);
    expect(l1.subfolders).toEqual([{ id: SUB2, name: "Round 2" }]);
    const l2 = await list(SUB2);
    expect(l2.videos.map((v) => v.id)).toEqual([V2]);
    await expectPlays(V1);
    await expectPlays(V2);
    // Folder notes and the link preview use the same rule.
    expect((await call(`/api/folders/${SUB2}/notes`, { jar: host })).status).toBe(200);
  });

  it("plays a video opened directly with ?f=<its folder>, without a prior listing, and records it", async () => {
    mockDrive();
    await trust(ROOT);
    await expectPlays(V0, `?f=${ROOT}`);
    expect(await rows()).toEqual([{ item_id: V0, folder_id: ROOT }]);
  });

  it("?f=<deep subfolder> works when the subfolder chains to a trusted root through recorded rows", async () => {
    mockDrive();
    await trust(ROOT);
    await list(ROOT); // records SUB1
    await list(SUB1); // records SUB2
    await expectDenied(await call(`/api/videos/${V2}`));
    // A cached denial is retried with ?f for a signed-in caller (the watch page of a reviewer).
    await expectPlays(V2, `?f=${SUB2}`, member);
  });

  it("removing the root from the trusted list blocks the whole tree at once (admin endpoint)", async () => {
    mockDrive();
    expect((await call("/api/admin/trusted-folders", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: ROOT }) })).status).toBe(200);
    await list(ROOT);
    await list(SUB1);
    await list(SUB2);
    await expectPlays(V0);
    await expectPlays(V2);
    expect((await call(`/api/admin/trusted-folders/${ROOT}`, { method: "DELETE", jar: host })).status).toBe(200);
    await expectBlocked(V0);
    await expectBlocked(V2);
    await expectDenied(await call(`/api/folders/${SUB1}`));
  });

  it("another isolate's removal (only the database changes) blocks member videos on the next request", async () => {
    mockDrive();
    await trust(ROOT);
    await list(ROOT);
    await list(SUB1);
    await list(SUB2);
    await expectPlays(V0);
    await expectPlays(V2);
    // No invalidateTrustCaches(): this isolate still holds its decisions and lists.
    await env.DB.prepare("DELETE FROM trusted_folders").run();
    await expectBlocked(V0);
    await expectBlocked(V2);
  });

  it("rows older than the TTL no longer count", async () => {
    mockDrive();
    await trust(ROOT);
    await list(ROOT);
    await env.DB.prepare("UPDATE folder_members SET seen_at = 1").run();
    invalidateTrustCaches();
    await expectDenied(await call(`/api/videos/${V0}`));
    await list(ROOT); // refreshed by the next listing
    await expectPlays(V0);
  });
});

describe("rows are written only from trusted listings", () => {
  it("an untrusted folder is never listed and writes nothing; a host-owned folder's listing writes nothing", async () => {
    const fake = mockDrive();
    await expectDenied(await call(`/api/folders/${OTHER}`));
    expect(fake.lists).not.toContain(OTHER);
    const r = await call(`/api/folders/${F_HOST}`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as Listing).videos).toEqual([]);
    expect(await rows()).toEqual([]);
    await expectDenied(await call(`/api/videos/${V_STRANGER_IN_HOST}?f=${F_HOST}`));
    expect(await rows()).toEqual([]);
  });

  it("a stranger cannot create rows: ?f of an untrusted folder, or of a trusted folder the video is not in", async () => {
    const fake = mockDrive();
    await trust(ROOT);
    for (const jar of [undefined, member, guest]) {
      await expectDenied(await call(`/api/videos/${V_OTHER}?f=${OTHER}`, jar ? { jar } : {}));
      await expectDenied(await call(`/api/videos/${V_OTHER}?f=${ROOT}`, jar ? { jar } : {}));
      await expectDenied(await call(`/api/videos/${V_OTHER}?f=not-an-id`, jar ? { jar } : {}));
    }
    expect(fake.lists).not.toContain(OTHER);
    expect(await rows()).toEqual([]);
  });

  it("a cycle of rows that never reaches a trusted folder denies", async () => {
    mockDrive();
    await trust(ROOT);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO folder_members (item_id, folder_id, seen_at) VALUES (?1, ?2, ?3), (?2, ?4, ?3), (?4, ?2, ?3)").bind(V_CYC, CYC_A, Math.floor(Date.now() / 1000), CYC_B),
    ]);
    await expectBlocked(V_CYC);
  });

  it("a chain of rows longer than the depth limit denies; a shorter one allows", async () => {
    mockDrive();
    const t = Math.floor(Date.now() / 1000);
    const n = MAX_TRUST_DEPTH + 2;
    const stmts = [env.DB.prepare("INSERT INTO folder_members (item_id, folder_id, seen_at) VALUES (?, ?, ?)").bind(V_CHAIN, chain(n), t)];
    for (let i = n; i > 0; i--) stmts.push(env.DB.prepare("INSERT INTO folder_members (item_id, folder_id, seen_at) VALUES (?, ?, ?)").bind(chain(i), chain(i - 1), t));
    await env.DB.batch(stmts);
    await trust(chain(0));
    await expectBlocked(V_CHAIN);
    await trust(chain(4));
    await expectPlays(V_CHAIN);
  });

  it("worst case ?f confirmation (endless listing, token refresh) stays under 50 subrequests and denies", async () => {
    const fake = mockDrive();
    await trust(ENDLESS);
    invalidateTrustCaches();
    clearDriveTokenCache();
    fake.all = 0;
    fake.unauthorizedOnce = true;
    await expectDenied(await call(`/api/videos/${V_ENDLESS}?f=${ENDLESS}`, { jar: host }));
    expect(fake.all).toBeLessThan(50);
    expect(fake.all).toBeLessThanOrEqual(45);
  });

  it("listing a member subfolder and opening its video cold (token refresh) stay under 50 subrequests", async () => {
    const fake = mockDrive();
    await trust(ROOT);
    await list(ROOT);
    await list(SUB1);
    const runs: [string, () => Promise<Response>][] = [
      ["subfolder page", () => call(`/api/folders/${SUB2}`)],
      ["subfolder notes", () => call(`/api/folders/${SUB2}/notes`, { jar: host })],
      ["video with ?f", () => call(`/api/videos/${V2}?f=${SUB2}`)],
      ["stream", () => call(`/api/videos/${V2}/stream`)],
    ];
    for (const [name, run] of runs) {
      invalidateTrustCaches();
      clearDriveTokenCache();
      fake.all = 0;
      fake.unauthorizedOnce = true;
      expect([200, 206], name).toContain((await run()).status);
      expect(fake.all, name).toBeLessThanOrEqual(45);
    }
  });
});

describe("who may trust a folder from the rejection screen", () => {
  type Rejection = { error: { code: string; canTrust?: boolean; trustFolder?: { id: string; name: string } | null; ownerContact?: string | null } };
  const post = (jar: Jar | undefined, folderUrl: string) =>
    call("/api/admin/trusted-folders", { method: "POST", ...(jar ? { jar } : {}), body: JSON.stringify({ folderUrl }) });

  it("an editor is offered the ?f folder of a video whose parents are hidden, trusts it, and the video plays", async () => {
    mockDrive();
    const r = await call(`/api/videos/${V0}?f=${ROOT}`, { jar: editor });
    expect(r.status).toBe(403);
    expect(((await r.json()) as Rejection).error).toMatchObject({ code: "not_trusted", canTrust: true, trustFolder: { id: ROOT, name: "Client link folder", owner: "s•••r@evil.test" } });
    const add = await post(editor, ROOT);
    expect(add.status).toBe(200);
    const body = (await add.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("folders"); // the list itself stays on the settings page (host only)
    expect(body).toMatchObject({ folder: { id: ROOT, name: "Client link folder" } });
    expect(await env.DB.prepare("SELECT added_by FROM trusted_folders WHERE folder_id = ?").bind(ROOT).first()).toEqual({ added_by: "sub-editor" });
    await expectPlays(V0, `?f=${ROOT}`);
  });

  it("the host gets the ?f folder too; without ?f and with hidden parents there is no folder to offer", async () => {
    mockDrive();
    const withF = (await (await call(`/api/videos/${V0}?f=${ROOT}`, { jar: host })).json()) as Rejection;
    expect(withF.error).toMatchObject({ canTrust: true, trustFolder: { id: ROOT } });
    const without = (await (await call(`/api/videos/${V0}`, { jar: host })).json()) as Rejection;
    expect(without.error).toMatchObject({ canTrust: true, trustFolder: null });
    const bad = (await (await call(`/api/videos/${V0}?f=linkNobodyHasThisAAAAAAA`, { jar: host })).json()) as Rejection;
    expect(bad.error).toMatchObject({ canTrust: true, trustFolder: null });
  });

  it("a folder-editor assignment counts only through the editor list (bound like sign-in roles)", async () => {
    mockDrive();
    // An assignment row for an email that is not (or no longer) an editor grants nothing.
    const assigned = await loginAs({ sub: "sub-assigned", email: "assigned@example.test" });
    await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, 'assigned@example.test', 'x', 0)").bind(SUB1).run();
    const body = (await (await call(`/api/videos/${V0}?f=${ROOT}`, { jar: assigned })).json()) as Rejection;
    expect(body.error.canTrust).toBe(false);
    expect((await post(assigned, ROOT)).status).toBe(403);
    // The assigned editor (on the editor list) may.
    await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, ?, 'x', 0)").bind(SUB1, EDITOR).run();
    expect((await post(editor, ROOT)).status).toBe(200);
  });

  it("signed-in unregistered users, guests and visitors get only the masked contact and cannot trust", async () => {
    mockDrive();
    for (const jar of [member, guest, undefined]) {
      const r = await call(`/api/videos/${V0}?f=${ROOT}&canTrust=1`, { ...(jar ? { jar } : {}), headers: { "X-Admin": "1" } });
      const text = await r.text();
      const body = JSON.parse(text) as Rejection;
      expect(body.error.canTrust).toBe(false);
      expect(body.error).not.toHaveProperty("trustFolder");
      expect(text).not.toContain("Client link folder");
      expect(body.error.ownerContact).toBe("h•••t@example.test");
      expect([401, 403]).toContain((await post(jar, ROOT)).status);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM trusted_folders").first<{ n: number }>())!.n).toBe(0);
  });

  it("editors still cannot read or remove the trusted list (settings stay host-only)", async () => {
    mockDrive();
    await trust(ROOT);
    expect((await call("/api/admin/trusted-folders", { jar: editor })).status).toBe(403);
    expect((await call(`/api/admin/trusted-folders/${ROOT}`, { method: "DELETE", jar: editor })).status).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM trusted_folders").first<{ n: number }>())!.n).toBe(1);
  });
});

describe("fix round", () => {
  type Rejection = { error: { code: string; canTrust?: boolean; trustFolder?: { id: string; name: string; owner?: string | null } | null } };
  const post = (jar: Jar | undefined, folderUrl: string) =>
    call("/api/admin/trusted-folders", { method: "POST", ...(jar ? { jar } : {}), body: JSON.stringify({ folderUrl }) });

  it("a complete listing prunes rows of items moved out: a moved subfolder and a moved video stop playing", async () => {
    const fake = mockDrive();
    await trust(ROOT);
    await list(ROOT);
    await list(SUB1);
    await expectPlays(V0);
    await expectPlays(V1);
    fake.move(SUB1, OTHER); // moved out of the trusted tree; Drive hides the new parent
    fake.move(V0, OTHER);
    const l = await list(ROOT); // the admin opens the trusted folder: complete listing
    expect(l.videos).toEqual([]);
    expect(l.subfolders).toEqual([]);
    // Only SUB1's own rows are left, and they are dead ends now.
    expect(await rows()).toEqual([
      { item_id: SUB2, folder_id: SUB1 },
      { item_id: V1, folder_id: SUB1 },
    ]);
    await expectBlocked(V0);
    await expectBlocked(V1);
    await expectDenied(await call(`/api/folders/${SUB1}`));
  });

  it("a video listing does not prune subfolder rows, and a cut subfolder listing prunes nothing", async () => {
    mockDrive();
    await trust(FULL);
    const t = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO folder_members (item_id, folder_id, seen_at, kind) VALUES ('linkGoneFolderAAAAAAAAAA', ?, ?, 'folder')").bind(FULL, t).run();
    await list(FULL); // 100 subfolders: the listing may be cut at MAX_SUBFOLDERS, so nothing is pruned
    const kept = (await rows()).filter((r) => r.item_id === "linkGoneFolderAAAAAAAAAA");
    expect(kept).toHaveLength(1);
  });

  it("?f does not bypass a cached denial for anonymous callers (repeats cost no Drive call)", async () => {
    const fake = mockDrive();
    await trust(ROOT);
    await expectDenied(await call(`/api/videos/${V_OTHER}?f=${ROOT}`));
    fake.all = 0;
    for (let i = 0; i < 3; i++) await expectDenied(await call(`/api/videos/${V_OTHER}?f=${ROOT}`));
    expect(fake.lists).toEqual([ROOT]); // the one confirmation listing, never repeated
    // A signed-in caller repeating the same failed pair does not list again either.
    for (let i = 0; i < 2; i++) await expectDenied(await call(`/api/videos/${V_OTHER}?f=${ROOT}`, { jar: member }));
    expect(fake.lists).toEqual([ROOT]);
  });

  it("a decision via the mixed path (row, then the parent walk) is reused: range requests repeat no files.get", async () => {
    const fake = mockDrive();
    await trust(T_VIS);
    await list(S_VIS); // records V_MIX in S_VIS (V_MIX hides its parents)
    expect([200, 206]).toContain((await call(`/api/videos/${V_MIX}/stream`, { headers: { Range: "bytes=0-1" } })).status);
    const gets = fake.gets;
    for (let i = 0; i < 3; i++) expect([200, 206]).toContain((await call(`/api/videos/${V_MIX}/stream`, { headers: { Range: "bytes=1-2" } })).status);
    expect(fake.gets).toBe(gets);
    expect((await call(`/api/videos/${V_MIX}`)).status).toBe(200);
    // Removing the root in this isolate still stops it at once.
    expect((await call(`/api/admin/trusted-folders/${T_VIS}`, { method: "DELETE", jar: host })).status).toBe(200);
    await expectDenied(await call(`/api/videos/${V_MIX}/stream`));
  });

  it("a folder cached as untrusted notices rows recorded later in this isolate", async () => {
    mockDrive();
    await trust(ROOT);
    await expectDenied(await call(`/api/videos/${V2}?f=${SUB2}`)); // SUB2 has no rows yet: cached untrusted
    await list(ROOT);
    await list(SUB1); // records SUB2
    await expectPlays(V2, `?f=${SUB2}`, member);
  });

  it("the ?f folder is offered only when it holds the item; the offer shows the folder's owner", async () => {
    mockDrive();
    const no = (await (await call(`/api/videos/${V0}?f=${OTHER}`, { jar: editor })).json()) as Rejection;
    expect(no.error).toMatchObject({ canTrust: true, trustFolder: null });
    const yes = (await (await call(`/api/videos/${V0}?f=${ROOT}`, { jar: editor })).json()) as Rejection;
    expect(yes.error.trustFolder).toEqual({ id: ROOT, name: "Client link folder", owner: "s•••r@evil.test" });
  });

  it("the folder owner's email is masked for editors (the host still sees it in full)", async () => {
    mockDrive();
    const r = await call(`/api/videos/${V_STRANGER_IN_HOST}`, { jar: editor });
    expect(r.status).toBe(403);
    const text = await r.text();
    expect(text.toLowerCase()).not.toContain(HOST);
    expect((JSON.parse(text) as Rejection).error.trustFolder).toEqual({ id: F_HOST, name: "host folder", owner: "h•••t@example.test" });
    const forHost = (await (await call(`/api/videos/${V_STRANGER_IN_HOST}`, { jar: host })).json()) as Rejection;
    expect(forHost.error.trustFolder?.owner).toBe(HOST);
  });

  it("non-host staff may add at most 20 folders each; the host is not limited by that", async () => {
    mockDrive();
    await env.DB.batch(
      Array.from({ length: 20 }, (_, i) =>
        env.DB.prepare("INSERT INTO trusted_folders (folder_id, name, added_by, added_at) VALUES (?, 'x', 'sub-editor', 0)").bind(`linkEdFill${String(i).padStart(2, "0")}AAAAAAAAAAAA`),
      ),
    );
    const r = await post(editor, ROOT);
    expect(r.status).toBe(422);
    expect(((await r.json()) as Rejection).error.code).toBe("trusted_folders_staff_full");
    expect((await post(host, ROOT)).status).toBe(200);
  });
});
