// Trusted sources: only files owned by the host or an editor, or inside a trusted folder, are served.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches, maskEmail, MAX_TRUST_DEPTH, MAX_TRUST_LOOKUPS } from "../src/drive/trust";
import { call, loginAs, type Jar } from "./helpers";

const SA_EMAIL = "trust@test-project.iam.gserviceaccount.com";
const HOST = "host@example.test";
const EDITOR = "editor@example.test";
const STRANGER = "stranger@evil.test";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

// IDs (Drive-like, 20+ chars).
const V_HOST = "vidHostAAAAAAAAAAAAAAAAA";
const V_EDITOR = "vidEditorAAAAAAAAAAAAAAA";
const F_STRANGER = "foldStrangerAAAAAAAAAAAA";
const V_STRANGER = "vidStrangerAAAAAAAAAAAAA";
const F_TRUSTED = "foldTrustedAAAAAAAAAAAAA";
const V_IN_TRUSTED = "vidInTrustedAAAAAAAAAAAA";
const F_SUB1 = "foldSub1AAAAAAAAAAAAAAAA";
const F_SUB2 = "foldSub2AAAAAAAAAAAAAAAA";
const V_DEEP = "vidDeepAAAAAAAAAAAAAAAAA";
const SHARED_DRIVE = "0AsharedDriveAAAAAAAAAA";
const F_SHARED = "foldSharedAAAAAAAAAAAAAA";
const V_SHARED = "vidSharedAAAAAAAAAAAAAAA";
const SC_TO_STRANGER = "shortcutStrangerAAAAAAAA";
const SC_TO_HOST = "shortcutHostAAAAAAAAAAAA";
const SC_BY_STRANGER = "shortcutByStrangerAAAAAA";
const F_HOST = "foldHostOwnedAAAAAAAAAAA";
const V_STRANGER_IN_HOST = "vidStrangerInHostAAAAAAA";
const F_CYC_A = "foldCycleAAAAAAAAAAAAAAA";
const F_CYC_B = "foldCycleBBBBBBBBBBBBBBB";
const V_CYCLE = "vidCycleAAAAAAAAAAAAAAAA";
const chain = (i: number) => `foldChain${String(i).padStart(2, "0")}AAAAAAAAAAAA`;
const V_TOO_DEEP = "vidTooDeepAAAAAAAAAAAAAA";
/** A stranger's video whose parent the service account cannot read. */
const V_ORPHAN = "vidOrphanAAAAAAAAAAAAAAA";
const V_TOO_DEEP2 = "vidTooDeepBBBBBBBBBBBBBB";
// A trusted tree where trust only comes from the parent walk (nothing is owned by the host or an editor):
// ROOT_B > BIG_L1 > BIG_L2 > F_BIG. F_BIG holds 3 videos and BIG_N shortcuts, each to a video in its own
// folder T_i > TL_i > ROOT_B (two look-ups to trust each target). F_HOST_BIG (host-owned, not under a trusted
// folder) holds BIG_N host-owned shortcuts to the same targets.
const ROOT_B = "foldRootBigAAAAAAAAAAAAA";
const BIG_L1 = "foldBigLevel1AAAAAAAAAAA";
const BIG_L2 = "foldBigLevel2AAAAAAAAAAA";
const F_BIG = "foldBigAAAAAAAAAAAAAAAAA";
const F_HOST_BIG = "foldHostBigAAAAAAAAAAAAA";
const BIG_N = 45;
const pad = (i: number) => String(i).padStart(2, "0");
const bigT = (i: number) => `foldTarget${pad(i)}AAAAAAAAAAAA`;
const bigTL = (i: number) => `foldTargetUp${pad(i)}AAAAAAAAAA`;
const bigV = (i: number) => `vidTarget${pad(i)}AAAAAAAAAAAAA`;
const F_SUB_A = "foldSubRoundAAAAAAAAAAAA";
const F_SUB_B = "foldSubRoundBBBBBBBBBBBB";
const F_SUB_STRANGER = "foldSubStrangerAAAAAAAAA";
const F_SUB_HOST = "foldSubHostAAAAAAAAAAAAA";
const BIG_SUBS = 30;
const SC_TO_BIG = "shortcutToBigFolderAAAAA";
const bigSub = (i: number) => `foldBigSub${pad(i)}AAAAAAAAAAAA`;

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  owners?: string[];
  parents?: string[];
  driveId?: string;
  targetId?: string;
  targetMimeType?: string;
  thumbnail?: boolean;
}

function files(): FakeFile[] {
  const v = (id: string, owner: string | null, parent: string, extra: Partial<FakeFile> = {}): FakeFile => ({
    id,
    name: `${id}.mp4`,
    mimeType: "video/mp4",
    ...(owner ? { owners: [owner] } : {}),
    parents: [parent],
    thumbnail: true,
    ...extra,
  });
  const out: FakeFile[] = [
    v(V_HOST, "Host@Example.test", "rootOfHostXXXXXXXXXXX"),
    v(V_EDITOR, EDITOR, "rootOfEditorXXXXXXXXX"),
    { id: F_STRANGER, name: "free hosting", mimeType: FOLDER_MIME, owners: [STRANGER], parents: ["rootOfStrangerXXXXXX"] },
    v(V_STRANGER, STRANGER, F_STRANGER),
    { id: F_TRUSTED, name: "ملفات العميل", mimeType: FOLDER_MIME, owners: [STRANGER], parents: ["rootOfClientXXXXXXXX"] },
    v(V_IN_TRUSTED, STRANGER, F_TRUSTED),
    { id: F_SUB1, name: "sub1", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_TRUSTED] },
    { id: F_SUB2, name: "sub2", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_SUB1] },
    v(V_DEEP, STRANGER, F_SUB2),
    { id: F_SHARED, name: "shared", mimeType: FOLDER_MIME, parents: [SHARED_DRIVE], driveId: SHARED_DRIVE },
    v(V_SHARED, null, F_SHARED, { driveId: SHARED_DRIVE }),
    { id: SC_TO_STRANGER, name: "sc1", mimeType: SHORTCUT_MIME, owners: [HOST], parents: [F_TRUSTED], targetId: V_STRANGER, targetMimeType: "video/mp4" },
    { id: SC_TO_HOST, name: "sc2", mimeType: SHORTCUT_MIME, owners: [HOST], parents: ["rootOfHostXXXXXXXXXXX"], targetId: V_HOST, targetMimeType: "video/mp4" },
    { id: SC_BY_STRANGER, name: "sc3", mimeType: SHORTCUT_MIME, owners: [STRANGER], parents: [F_STRANGER], targetId: V_HOST, targetMimeType: "video/mp4" },
    { id: F_HOST, name: "host folder", mimeType: FOLDER_MIME, owners: [HOST], parents: ["rootOfHostXXXXXXXXXXX"] },
    v("vidHostInHostFolderAAAA", HOST, F_HOST),
    v(V_STRANGER_IN_HOST, STRANGER, F_HOST),
    { id: F_CYC_A, name: "a", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_CYC_B] },
    { id: F_CYC_B, name: "b", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_CYC_A] },
    v(V_CYCLE, STRANGER, F_CYC_A),
    v(V_ORPHAN, STRANGER, "rootOfStrangerXXXXXX"),
    { id: ROOT_B, name: "root", mimeType: FOLDER_MIME, owners: [STRANGER], parents: ["rootOfClientXXXXXXXX"] },
    { id: BIG_L1, name: "l1", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [ROOT_B] },
    { id: BIG_L2, name: "l2", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [BIG_L1] },
    { id: F_BIG, name: "big", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [BIG_L2] },
    { id: F_HOST_BIG, name: "host big", mimeType: FOLDER_MIME, owners: [HOST], parents: ["rootOfHostXXXXXXXXXXX"] },
    v("vidBigDirect1AAAAAAAAAAA", STRANGER, F_BIG),
    v("vidBigDirect2AAAAAAAAAAA", STRANGER, F_BIG),
    v("vidBigDirect3AAAAAAAAAAA", STRANGER, F_BIG),
    // Subfolders (folder page): under the trusted tree, under a host-owned folder, and a host-owned one.
    { id: F_SUB_A, name: "Round 1", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_TRUSTED] },
    { id: F_SUB_B, name: "Round 2", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_TRUSTED] },
    { id: F_SUB_STRANGER, name: "stranger sub", mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_HOST] },
    { id: F_SUB_HOST, name: "host sub", mimeType: FOLDER_MIME, owners: [HOST], parents: [F_HOST] },
  ];
  // A host-owned shortcut to the big folder: opening it costs a second files.get (the worst case).
  out.push({ id: SC_TO_BIG, name: "big (shortcut)", mimeType: SHORTCUT_MIME, owners: [HOST], parents: ["rootOfHostXXXXXXXXXXX"], targetId: F_BIG, targetMimeType: FOLDER_MIME });
  for (let i = 0; i < BIG_SUBS; i++) out.push({ id: bigSub(i), name: `big sub ${i}`, mimeType: FOLDER_MIME, owners: [STRANGER], parents: [F_BIG] });
  for (let i = 0; i < BIG_N; i++) {
    out.push(
      { id: bigTL(i), name: `up${i}`, mimeType: FOLDER_MIME, owners: [STRANGER], parents: [ROOT_B] },
      { id: bigT(i), name: `t${i}`, mimeType: FOLDER_MIME, owners: [STRANGER], parents: [bigTL(i)] },
      v(bigV(i), STRANGER, bigT(i)),
      { id: `shortcutBig${pad(i)}AAAAAAAAAAA`, name: `sc${i}`, mimeType: SHORTCUT_MIME, owners: [STRANGER], parents: [F_BIG], targetId: bigV(i), targetMimeType: "video/mp4" },
      { id: `shortcutHostBig${pad(i)}AAAAAAA`, name: `hsc${i}`, mimeType: SHORTCUT_MIME, owners: [HOST], parents: [F_HOST_BIG], targetId: bigV(i), targetMimeType: "video/mp4" },
    );
  }
  // A chain of MAX_TRUST_DEPTH + 2 folders; the top one gets trusted in a test, the video is at the bottom.
  for (let i = 0; i <= MAX_TRUST_DEPTH + 1; i++) {
    out.push({ id: chain(i), name: `c${i}`, mimeType: FOLDER_MIME, owners: [STRANGER], parents: [i === 0 ? "rootOfStrangerXXXXXX" : chain(i - 1)] });
  }
  out.push(v(V_TOO_DEEP, STRANGER, chain(MAX_TRUST_DEPTH + 1)), v(V_TOO_DEEP2, STRANGER, chain(MAX_TRUST_DEPTH + 1)));
  return out;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

interface Fake {
  /** Every fetch the Worker made (token, Drive, thumbnail hosts): the subrequest count. */
  all: number;
  /** Holds files.get of this ID until released (to interleave requests). */
  gate: { id: string; wait: Promise<void>; reached: () => void } | null;
  meta: string[];
  media: string[];
  lists: string[];
  thumbs: string[];
  /** The subfolder listing answers this status (an outage or rate limit), when set. */
  folderListStatus: number | null;
  /** The next Drive API call answers 401 once (the token-refresh retry in driveFetch). */
  unauthorizedOnce: boolean;
}

function mockDrive(): Fake {
  const all = new Map(files().map((f) => [f.id, f]));
  const fake: Fake = { all: 0, gate: null, meta: [], media: [], lists: [], thumbs: [], folderListStatus: null, unauthorizedOnce: false };
  const meta = (f: FakeFile) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    modifiedTime: "2026-01-01T00:00:00.000Z",
    ...(f.owners ? { owners: f.owners.map((e) => ({ emailAddress: e })) } : {}),
    ...(f.parents ? { parents: f.parents } : {}),
    ...(f.driveId ? { driveId: f.driveId } : {}),
    hasThumbnail: !!f.thumbnail,
    ...(f.thumbnail ? { thumbnailLink: `https://lh3.googleusercontent.com/t/${f.id}=s220` } : {}),
    ...(f.targetId ? { shortcutDetails: { targetId: f.targetId, targetMimeType: f.targetMimeType } } : {}),
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    fake.all++;
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "tok", expires_in: 3600 });
    if (url.hostname === "lh3.googleusercontent.com") {
      fake.thumbs.push(url.href);
      return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    }
    if (url.origin === "https://www.googleapis.com" && fake.unauthorizedOnce) {
      fake.unauthorizedOnce = false;
      return Response.json({ error: { code: 401, errors: [{ reason: "authError" }] } }, { status: 401 });
    }
    if (url.origin === "https://www.googleapis.com" && url.pathname === "/drive/v3/files") {
      const q = url.searchParams.get("q")!;
      const parent = /^'([^']+)' in parents/.exec(q)![1]!;
      fake.lists.push(parent);
      const folders = q.includes(`mimeType = '${FOLDER_MIME}'`);
      if (folders && fake.folderListStatus) {
        return Response.json({ error: { code: fake.folderListStatus, errors: [{ reason: "backendError" }] } }, { status: fake.folderListStatus });
      }
      const kids = [...all.values()].filter(
        (f) => f.parents?.includes(parent) && (folders ? f.mimeType === FOLDER_MIME : f.mimeType.startsWith("video/") || f.mimeType === SHORTCUT_MIME),
      );
      return Response.json({ files: kids.map(meta) });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const f = all.get(decodeURIComponent(m[1]!));
      if (!f) fake.meta.push(decodeURIComponent(m[1]!)); // asked for, not found (counted all the same)
      if (!f) return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
      if (url.searchParams.get("alt") === "media") {
        fake.media.push(f.id);
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "video/mp4", "Content-Length": "3" } });
      }
      fake.meta.push(f.id);
      if (fake.gate?.id === f.id) {
        fake.gate.reached();
        await fake.gate.wait;
      }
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
    private_key_id: "kidT",
  });
});

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  await env.DB.prepare("DELETE FROM trusted_folders").run();
  await env.DB.prepare("DELETE FROM rate_limits").run();
  await setSetting(env, SETTING.serviceAccountKey, saKey);
  await setSetting(env, SETTING.serviceAccountEmail, SA_EMAIL);
  host = await loginAs({ sub: "sub-host", email: HOST, role: "host" });
  editor = await loginAs({ sub: "sub-editor", email: EDITOR, role: "editor" });
  member = await loginAs({ sub: "sub-member", email: "member@example.test" });
  invalidateTrustCaches();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

async function trust(id: string, name = "x") {
  await env.DB.prepare("INSERT OR IGNORE INTO trusted_folders (folder_id, name, added_by, added_at) VALUES (?, ?, NULL, 0)").bind(id, name).run();
  invalidateTrustCaches();
}

const errCode = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;

async function expectDenied(r: Response) {
  expect(r.status).toBe(403);
  const body = (await r.json()) as { error: { code: string; message: string }; serviceAccountEmail?: string };
  expect(body.error.code).toBe("not_trusted");
  expect(JSON.stringify(body)).not.toContain(SA_EMAIL);
}

/** Every route that resolves, lists, describes or serves a video. */
async function videoRoutes(id: string) {
  return {
    resolve: await call(`/api/resolve?url=${id}`),
    meta: await call(`/api/videos/${id}`),
    stream: await call(`/api/videos/${id}/stream`, { headers: { Range: "bytes=0-1" } }),
    thumb: await call(`/api/videos/${id}/thumbnail`),
  };
}

describe("rule 1: files owned by the host or an editor", () => {
  it("serves a file the host owns (owner email compared case-insensitively)", async () => {
    mockDrive();
    const r = await videoRoutes(V_HOST);
    expect(r.resolve.status).toBe(200);
    expect(r.meta.status).toBe(200);
    expect([200, 206]).toContain(r.stream.status);
    expect(r.thumb.status).toBe(200);
  });

  it("serves a file an editor owns", async () => {
    mockDrive();
    const r = await videoRoutes(V_EDITOR);
    expect(r.meta.status).toBe(200);
    expect([200, 206]).toContain(r.stream.status);
  });

  it("stops serving an editor's file as soon as the editor is removed (in-memory caches cleared)", async () => {
    mockDrive();
    expect([200, 206]).toContain((await call(`/api/videos/${V_EDITOR}/stream`)).status);
    const del = await call(`/api/admin/editors/${encodeURIComponent(EDITOR)}`, { method: "DELETE", jar: host });
    expect(del.status).toBe(200);
    await expectDenied(await call(`/api/videos/${V_EDITOR}/stream`));
  });
});

describe("a stranger's file shared with the service account", () => {
  it("is refused on resolve, video, stream and thumbnail, and Drive bytes are never fetched", async () => {
    const fake = mockDrive();
    const r = await videoRoutes(V_STRANGER);
    await expectDenied(r.resolve);
    await expectDenied(r.meta);
    await expectDenied(r.stream);
    await expectDenied(r.thumb);
    expect(fake.media).toEqual([]);
    expect(fake.thumbs).toEqual([]);
  });

  it("is refused as a folder (listing and folder notes), and the folder is never listed", async () => {
    const fake = mockDrive();
    await expectDenied(await call(`/api/resolve?url=${F_STRANGER}`));
    await expectDenied(await call(`/api/folders/${F_STRANGER}`));
    await expectDenied(await call(`/api/folders/${F_STRANGER}/notes`, { jar: host }));
    expect(fake.lists).toEqual([]);
  });

  it("gets no link preview (no name, no frame)", async () => {
    mockDrive();
    vi.spyOn(env.ASSETS, "fetch").mockImplementation(
      async () => new Response("<!doctype html><html><head><title>t</title></head><body></body></html>", { headers: { "Content-Type": "text/html" } }),
    );
    for (const path of [`/v/${V_STRANGER}`, `/f/${F_STRANGER}`]) {
      const html = await (await call(path, { headers: { "User-Agent": "WhatsApp/2.23" } })).text();
      expect(html).not.toContain("og:title");
      expect(html).not.toContain(V_STRANGER);
    }
    const ok = await (await call(`/v/${V_HOST}`, { headers: { "User-Agent": "WhatsApp/2.23" } })).text();
    expect(ok).toContain(`og:title" content="${V_HOST}.mp4"`);
  });

  it("cannot get notes written on it", async () => {
    mockDrive();
    const r = await call(`/api/videos/${V_STRANGER}/notes`, { method: "POST", jar: member, body: JSON.stringify({ at: 1, kind: "text", body: "hi" }) });
    await expectDenied(r);
  });

  it("is refused even through a shortcut the host owns", async () => {
    const fake = mockDrive();
    await expectDenied(await call(`/api/resolve?url=${SC_TO_STRANGER}`));
    await expectDenied(await call(`/api/videos/${SC_TO_STRANGER}/stream`));
    expect(fake.media).toEqual([]);
  });

  it("stays refused when a shortcut sits in a trusted folder", async () => {
    mockDrive();
    await trust(F_TRUSTED);
    await expectDenied(await call(`/api/videos/${SC_TO_STRANGER}`));
    const list = (await (await call(`/api/folders/${F_TRUSTED}`)).json()) as { videos: { id: string }[] };
    expect(list.videos.map((v) => v.id)).toEqual([V_IN_TRUSTED]);
  });
});

describe("shortcuts", () => {
  it("serves a trusted shortcut to a trusted file", async () => {
    mockDrive();
    const r = await call(`/api/resolve?url=${SC_TO_HOST}`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ kind: "video", id: V_HOST });
  });

  it("refuses a stranger's shortcut even when the target is trusted (both must pass)", async () => {
    mockDrive();
    await expectDenied(await call(`/api/resolve?url=${SC_BY_STRANGER}`));
  });
});

describe("rule 2: trusted folders", () => {
  it("serves a stranger-owned file inside a trusted folder, and lists the folder", async () => {
    mockDrive();
    await trust(F_TRUSTED);
    const r = await videoRoutes(V_IN_TRUSTED);
    expect(r.resolve.status).toBe(200);
    expect(r.meta.status).toBe(200);
    expect([200, 206]).toContain(r.stream.status);
    expect(r.thumb.status).toBe(200);
    expect((await call(`/api/folders/${F_TRUSTED}`)).status).toBe(200);
    expect((await call(`/api/folders/${F_TRUSTED}/notes`, { jar: host })).status).toBe(200);
  });

  it("serves a file nested two levels below a trusted folder, and the subfolders", async () => {
    mockDrive();
    await trust(F_TRUSTED);
    expect((await call(`/api/videos/${V_DEEP}`)).status).toBe(200);
    const sub = await call(`/api/folders/${F_SUB2}`);
    expect(sub.status).toBe(200);
    expect(((await sub.json()) as { videos: { id: string }[] }).videos.map((v) => v.id)).toEqual([V_DEEP]);
  });

  it("walks parents once per item: further range requests reuse the decision", async () => {
    const fake = mockDrive();
    await trust(F_TRUSTED);
    expect((await call(`/api/videos/${V_DEEP}/stream`, { headers: { Range: "bytes=0-1" } })).status).toBe(200);
    const lookups = fake.meta.length;
    expect(lookups).toBeGreaterThan(1); // the file, then its parents
    for (let i = 0; i < 3; i++) expect((await call(`/api/videos/${V_DEEP}/stream`, { headers: { Range: "bytes=1-2" } })).status).toBe(200);
    expect(fake.media.length).toBe(4);
    expect(fake.meta.length).toBe(lookups);
  });

  it("stops serving as soon as the trusted folder is removed in admin (no stale allow)", async () => {
    mockDrive();
    const add = await call("/api/admin/trusted-folders", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: `https://drive.google.com/drive/folders/${F_TRUSTED}` }) });
    expect(add.status).toBe(200);
    expect([200, 206]).toContain((await call(`/api/videos/${V_DEEP}/stream`)).status);
    expect((await call(`/api/videos/${V_IN_TRUSTED}`)).status).toBe(200);
    const del = await call(`/api/admin/trusted-folders/${F_TRUSTED}`, { method: "DELETE", jar: host });
    expect(del.status).toBe(200);
    await expectDenied(await call(`/api/videos/${V_DEEP}/stream`));
    await expectDenied(await call(`/api/videos/${V_IN_TRUSTED}`));
  });

  it("a folder owned by the host lists only the files that pass", async () => {
    mockDrive();
    const r = await call(`/api/folders/${F_HOST}`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { videos: { id: string }[] }).videos.map((v) => v.id)).toEqual(["vidHostInHostFolderAAAA"]);
    await expectDenied(await call(`/api/videos/${V_STRANGER_IN_HOST}`));
  });
});

describe("Shared Drives (items have no owners)", () => {
  it("are refused unless under a trusted folder", async () => {
    mockDrive();
    await expectDenied(await call(`/api/videos/${V_SHARED}`));
    await trust(F_SHARED);
    expect((await call(`/api/videos/${V_SHARED}`)).status).toBe(200);
  });

  it("trusting the Shared Drive itself trusts what is in it", async () => {
    mockDrive();
    await trust(SHARED_DRIVE);
    expect((await call(`/api/videos/${V_SHARED}`)).status).toBe(200);
  });
});

describe("limits", () => {
  it(`denies past ${MAX_TRUST_DEPTH} levels instead of walking on`, async () => {
    const fake = mockDrive();
    await trust(chain(0));
    await expectDenied(await call(`/api/videos/${V_TOO_DEEP}`));
    expect(fake.meta.length).toBeLessThanOrEqual(MAX_TRUST_LOOKUPS + 2);
    // The same chain is fine when the trusted folder is close enough.
    await trust(chain(4));
    expect((await call(`/api/videos/${V_TOO_DEEP}`)).status).toBe(200);
  });

  it("denies a parent cycle and stops", async () => {
    const fake = mockDrive();
    await expectDenied(await call(`/api/videos/${V_CYCLE}`));
    expect(fake.meta.length).toBeLessThanOrEqual(MAX_TRUST_LOOKUPS + 2);
  });

  it("caches a denial too: a repeated request makes no Drive call", async () => {
    const fake = mockDrive();
    await expectDenied(await call(`/api/videos/${V_STRANGER}/stream`));
    const n = fake.meta.length;
    await expectDenied(await call(`/api/videos/${V_STRANGER}/stream`));
    expect(fake.meta.length).toBe(n);
  });
});

describe("admin: trusted folders", () => {
  const post = (jar: Jar | undefined, body: unknown) =>
    call("/api/admin/trusted-folders", { method: "POST", ...(jar ? { jar } : {}), body: JSON.stringify(body) });

  it("adds by link or ID (storing the real folder and its Drive name), lists and removes", async () => {
    mockDrive();
    const add = await post(host, { folderUrl: `https://drive.google.com/drive/u/0/folders/${F_TRUSTED}?usp=sharing` });
    expect(add.status).toBe(200);
    const body = (await add.json()) as { folders: { id: string; name: string; addedAt: number }[] };
    expect(body.folders).toEqual([{ id: F_TRUSTED, name: "ملفات العميل", addedAt: expect.any(Number) }]);
    expect((await post(host, { folderUrl: F_SHARED })).status).toBe(200);
    const list = (await (await call("/api/admin/trusted-folders", { jar: host })).json()) as { folders: { id: string }[] };
    expect(list.folders.map((f) => f.id).sort()).toEqual([F_SHARED, F_TRUSTED].sort());
    const del = await call(`/api/admin/trusted-folders/${F_SHARED}`, { method: "DELETE", jar: host });
    expect(((await del.json()) as { folders: { id: string }[] }).folders.map((f) => f.id)).toEqual([F_TRUSTED]);
  });

  it("rejects a missing link, a video link and a folder the service account cannot read", async () => {
    mockDrive();
    const none = await post(host, { folderUrl: "no link here" });
    expect(none.status).toBe(422);
    expect(await errCode(none)).toBe("bad_link");
    const video = await post(host, { folderUrl: V_HOST });
    expect(video.status).toBe(422);
    expect(await errCode(video)).toBe("bad_link");
    const hidden = await post(host, { folderUrl: "foldNobodySharedThisAAAA" });
    expect(hidden.status).toBe(404);
    expect(await errCode(hidden)).toBe("not_shared");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM trusted_folders").first<{ n: number }>())!.n).toBe(0);
  });

  it("only the host can read or remove; editors may add (rejection screen), members and visitors cannot", async () => {
    mockDrive();
    await trust(F_TRUSTED);
    for (const jar of [editor, member, undefined]) {
      expect((await call("/api/admin/trusted-folders", jar ? { jar } : {})).status).not.toBe(200);
      expect((await call(`/api/admin/trusted-folders/${F_TRUSTED}`, { method: "DELETE", ...(jar ? { jar } : {}) })).status).not.toBe(200);
    }
    for (const jar of [member, undefined]) expect((await post(jar, { folderUrl: F_SHARED })).status).not.toBe(200);
    expect((await env.DB.prepare("SELECT folder_id FROM trusted_folders").all()).results).toEqual([{ folder_id: F_TRUSTED }]);
    const byEditor = await post(editor, { folderUrl: F_SHARED });
    expect(byEditor.status).toBe(200);
    expect(await byEditor.json()).toEqual({ folder: { id: F_SHARED, name: "shared" } });
    expect(await env.DB.prepare("SELECT added_by FROM trusted_folders WHERE folder_id = ?").bind(F_SHARED).first()).toEqual({ added_by: "sub-editor" });
  });
});

describe("migration 0009: existing folders are grandfathered", () => {
  it("trusts folders the host or editors already used, never folders only guests touched", async () => {
    const db = env.DB;
    const t = 1;
    await db.batch([
      db.prepare("DELETE FROM trusted_folders"),
      db.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES ('foldAssignedAAAAAAAAAAAA', ?, 'assigned', 1)").bind(EDITOR),
      db.prepare("INSERT INTO shared_links (code, kind, target_id, title, note, created_by, created_at) VALUES ('code000001', 'folder', 'foldLinkedAAAAAAAAAAAAAA', 'linked', NULL, 'sub-editor', 1)"),
      db.prepare("INSERT INTO shared_links (code, kind, target_id, title, note, created_by, created_at) VALUES ('code000002', 'video', 'vidLinkedAAAAAAAAAAAAAAA', 'v', NULL, 'sub-host', 1)"),
      db.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, resolved_at) VALUES ('vidLinkedAAAAAAAAAAAAAAA', 'foldOfLinkedVideoAAAAAAA', 'of linked', 1)"),
      db.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, resolved_at) VALUES ('vidNotedByHostAAAAAAAAAA', 'foldNotedByHostAAAAAAAAA', NULL, 1)"),
      db.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, resolved_at) VALUES ('vidNotedByGuestAAAAAAAAA', 'foldNotedByGuestAAAAAAAA', 'guest', 1)"),
      db.prepare(
        "INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at) VALUES ('n_host', 'vidNotedByHostAAAAAAAAAA', 1, 'text', 'x', 'open', 'sub-host', 'h', ?1, ?1)",
      ).bind(t),
      db.prepare(
        "INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at) VALUES ('n_guest', 'vidNotedByGuestAAAAAAAAA', 1, 'text', 'x', 'open', 'g_someone', 'g', ?1, ?1)",
      ).bind(t),
    ]);
    // Run the migration's own statements again (the table exists already, so only the inserts).
    const mig = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find((m) => m.name.startsWith("0009_"))!;
    const inserts = mig.queries.filter((q) => /INSERT OR IGNORE INTO trusted_folders/.test(q));
    expect(inserts.length).toBeGreaterThanOrEqual(3);
    for (const q of inserts) await db.prepare(q).run();
    const { results } = await db.prepare("SELECT folder_id, name, added_by FROM trusted_folders ORDER BY folder_id").all();
    expect(results).toEqual([
      { folder_id: "foldAssignedAAAAAAAAAAAA", name: "assigned", added_by: null },
      { folder_id: "foldLinkedAAAAAAAAAAAAAA", name: "linked", added_by: null },
      { folder_id: "foldNotedByHostAAAAAAAAA", name: "", added_by: null },
      { folder_id: "foldOfLinkedVideoAAAAAAA", name: "of linked", added_by: null },
    ]);
  });
});

describe("the rejection screen: trust action for registered staff, masked contact for everyone else", () => {
  type Rejection = { error: { code: string; canTrust?: boolean; trustFolder?: { id: string; name: string } | null; ownerContact?: string | null } };

  it("offers the host the parent folder of a rejected video, and trusting it through the admin endpoint makes the video play", async () => {
    mockDrive();
    const r = await call(`/api/videos/${V_STRANGER}`, { jar: host });
    expect(r.status).toBe(403);
    const body = (await r.json()) as Rejection;
    expect(body.error).toMatchObject({ code: "not_trusted", canTrust: true, trustFolder: { id: F_STRANGER, name: "free hosting" } });
    expect(body.error).not.toHaveProperty("ownerContact");
    // The cached denial still carries the action.
    const again = (await (await call(`/api/videos/${V_STRANGER}/stream`, { jar: host })).json()) as Rejection;
    expect(again.error.trustFolder).toEqual({ id: F_STRANGER, name: "free hosting", owner: STRANGER });
    const add = await call("/api/admin/trusted-folders", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: F_STRANGER }) });
    expect(add.status).toBe(200);
    expect((await call(`/api/videos/${V_STRANGER}`)).status).toBe(200);
  });

  it("offers a rejected folder itself", async () => {
    mockDrive();
    const body = (await (await call(`/api/folders/${F_STRANGER}`, { jar: host })).json()) as Rejection;
    expect(body.error).toMatchObject({ canTrust: true, trustFolder: { id: F_STRANGER, name: "free hosting" } });
  });

  it("gives the host no folder when the parent is not readable (the page points to settings)", async () => {
    mockDrive();
    const body = (await (await call(`/api/videos/${V_ORPHAN}`, { jar: host })).json()) as Rejection;
    expect(body.error).toMatchObject({ code: "not_trusted", canTrust: true, trustFolder: null });
  });

  it("gives an editor the same action as the host", async () => {
    mockDrive();
    const body = (await (await call(`/api/videos/${V_STRANGER}`, { jar: editor })).json()) as Rejection;
    expect(body.error).toMatchObject({ canTrust: true, trustFolder: { id: F_STRANGER, name: "free hosting" } });
    expect(body.error).not.toHaveProperty("ownerContact");
  });

  it("gives members and anonymous visitors only the host's masked email, never the action or the address", async () => {
    mockDrive();
    for (const jar of [member, undefined]) {
      for (const path of [`/api/videos/${V_STRANGER}`, `/api/folders/${F_STRANGER}`, `/api/resolve?url=${V_STRANGER}`, `/api/videos/${V_STRANGER}/stream`]) {
        const r = await call(path, jar ? { jar } : {});
        expect(r.status).toBe(403);
        const text = await r.text();
        expect(text.toLowerCase()).not.toContain(HOST);
        const body = JSON.parse(text) as Rejection;
        expect(body.error.canTrust).toBe(false);
        expect(body.error).not.toHaveProperty("trustFolder");
        expect(body.error.ownerContact).toBe("h•••t@example.test");
      }
    }
  });

  it("a client flag cannot turn the action on, and people who are not staff cannot trust a folder", async () => {
    mockDrive();
    const r = await call(`/api/videos/${V_STRANGER}?canTrust=1&admin=1`, { jar: member, headers: { "X-Admin": "1" } });
    expect(((await r.json()) as Rejection).error.canTrust).toBe(false);
    for (const jar of [member, undefined]) {
      const add = await call("/api/admin/trusted-folders", { method: "POST", ...(jar ? { jar } : {}), body: JSON.stringify({ folderUrl: F_STRANGER }) });
      expect([401, 403]).toContain(add.status);
    }
    await expectDenied(await call(`/api/videos/${V_STRANGER}`));
  });

  it("masks emails: first and last character of the local part, domain in full", () => {
    expect(maskEmail("abc8@example.com")).toBe("a•••8@example.com");
    expect(maskEmail("host@example.test")).toBe("h•••t@example.test");
    expect(maskEmail("ab@example.org")).toBe("a•••@example.org");
    expect(maskEmail("a@example.org")).toBe("a•••@example.org");
    expect(maskEmail("abc")).toBeNull();
    expect(maskEmail("")).toBeNull();
  });
});

describe("setup wizard: optional main videos folder", () => {
  const post = (jar: Jar | undefined, body: unknown) =>
    call("/api/setup/trusted-folder", { method: "POST", ...(jar ? { jar } : {}), body: JSON.stringify(body) });
  const rows = async () => (await env.DB.prepare("SELECT folder_id, name FROM trusted_folders").all()).results;

  it("stores the pasted folder as a trusted folder, shown in the admin list", async () => {
    mockDrive();
    const r = await post(host, { folderUrl: `https://drive.google.com/drive/folders/${F_TRUSTED}?usp=sharing` });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { folders: { id: string; name: string }[] }).folders).toEqual([{ id: F_TRUSTED, name: "ملفات العميل", addedAt: expect.any(Number) }]);
    expect(await rows()).toEqual([{ folder_id: F_TRUSTED, name: "ملفات العميل" }]);
    const list = (await (await call("/api/admin/trusted-folders", { jar: host })).json()) as { folders: { id: string }[] };
    expect(list.folders.map((f) => f.id)).toEqual([F_TRUSTED]);
    expect((await call(`/api/videos/${V_DEEP}`)).status).toBe(200);
  });

  it("skipping stores nothing: finishing setup does not need it", async () => {
    mockDrive();
    await setSetting(env, SETTING.companyName, "Co");
    await setSetting(env, SETTING.oauthClientId, "123-abc.apps.googleusercontent.com");
    await setSetting(env, SETTING.oauthClientSecret, "secret_value_0123456789");
    const fin = await call("/api/setup/finish", { method: "POST", jar: host, body: "{}" });
    expect(fin.status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  it("rejects a missing link, a video link and an unreadable folder", async () => {
    mockDrive();
    expect(await errCode(await post(host, { folderUrl: "nothing here" }))).toBe("bad_link");
    expect(await errCode(await post(host, { folderUrl: V_HOST }))).toBe("bad_link");
    expect(await errCode(await post(host, { folderUrl: "foldNobodySharedThisAAAA" }))).toBe("not_shared");
    expect(await rows()).toEqual([]);
  });

  it("is for the host only, like the other wizard steps", async () => {
    mockDrive();
    for (const jar of [editor, member, undefined]) expect([401, 403]).toContain((await post(jar, { folderUrl: F_TRUSTED })).status);
    expect(await rows()).toEqual([]);
  });
});

describe("subfolders on the folder page", () => {
  type Listing = { subfolders: { id: string; name: string }[]; parent: { id: string; name: string } | null };
  const listing = async (r: Response) => (await r.json()) as Listing;

  it("lists the trusted subfolders by name, with the parent when it is trusted too", async () => {
    mockDrive();
    await trust(F_TRUSTED);
    for (const path of [`/api/folders/${F_TRUSTED}`, `/api/folders/${F_TRUSTED}/notes`]) {
      const r = await call(path, { jar: host });
      expect(r.status, path).toBe(200);
      const b = await listing(r);
      expect(b.subfolders, path).toEqual([
        { id: F_SUB_A, name: "Round 1" },
        { id: F_SUB_B, name: "Round 2" },
        { id: F_SUB1, name: "sub1" },
      ]);
      expect(b.parent, path).toBeNull(); // the trusted folder's own parent is not trusted
    }
    const sub = await listing(await call(`/api/folders/${F_SUB1}`));
    expect(sub.subfolders).toEqual([{ id: F_SUB2, name: "sub2" }]);
    expect(sub.parent).toEqual({ id: F_TRUSTED, name: "ملفات العميل" });
  });

  it("a folder on the trusted list never walks up for its parent link (no Drive calls), unless the parent is listed too", async () => {
    const fake = mockDrive();
    await trust(F_TRUSTED);
    const r = await call(`/api/folders/${F_TRUSTED}`);
    expect(((await r.json()) as { parent: unknown }).parent).toBeNull();
    expect(fake.meta).not.toContain("rootOfClientXXXXXXXX");
    await trust(F_SUB1);
    const sub = (await (await call(`/api/folders/${F_SUB1}`)).json()) as { parent: { id: string } | null };
    expect(sub.parent?.id).toBe(F_TRUSTED);
  });

  it("a failed subfolder listing leaves subfolders out; the page still gets its videos", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const status of [503, 429, 404]) {
      const fake = mockDrive();
      fake.folderListStatus = status;
      await trust(F_TRUSTED);
      for (const path of [`/api/folders/${F_TRUSTED}`, `/api/folders/${F_TRUSTED}/notes`]) {
        const r = await call(path, { jar: host });
        expect(r.status, `${status} ${path}`).toBe(200);
        const b = (await r.json()) as { subfolders: unknown[]; videos: { id: string }[] };
        expect(b.subfolders).toEqual([]);
        expect(b.videos.map((v) => v.id)).toContain(V_IN_TRUSTED);
      }
      vi.mocked(globalThis.fetch).mockRestore();
    }
  });

  it("leaves out subfolders that are not trusted sources (their names never leave the server)", async () => {
    mockDrive();
    const r = await call(`/api/folders/${F_HOST}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text).subfolders).toEqual([{ id: F_SUB_HOST, name: "host sub" }]);
    expect(text).not.toContain("stranger sub");
    expect(text).not.toContain(F_SUB_STRANGER);
  });

  it("worst case: opened through a folder shortcut, with a token refresh, still under 50 subrequests", async () => {
    // 2 tokens + 1 refused call + 2 files.get + 12 trust + 1 files.list + 1 subfolder list + 27 shortcuts = 46:
    // 4 under the free plan's 50.
    const WORST = 46;
    const fake = mockDrive();
    await trust(ROOT_B);
    for (const path of [`/api/folders/${SC_TO_BIG}`, `/api/folders/${SC_TO_BIG}/notes`]) {
      invalidateTrustCaches();
      clearDriveTokenCache();
      fake.all = 0;
      fake.unauthorizedOnce = true;
      const r = await call(path, { jar: host });
      expect(r.status, path).toBe(200);
      expect(fake.all, path).toBeLessThanOrEqual(WORST);
      expect(fake.all, path).toBeLessThan(50);
      const b = (await r.json()) as { subfolders: unknown[] };
      expect(b.subfolders, path).toHaveLength(BIG_SUBS);
    }
  });

  it("a folder with many shortcuts and subfolders stays under the subrequest limit", async () => {
    const fake = mockDrive();
    await trust(ROOT_B);
    invalidateTrustCaches();
    clearDriveTokenCache();
    fake.all = 0;
    const r = await call(`/api/folders/${F_BIG}/notes`, { jar: host });
    expect(r.status).toBe(200);
    expect(fake.all).toBeLessThanOrEqual(45);
    const b = await listing(r);
    expect(b.subfolders).toHaveLength(BIG_SUBS);
    expect(b.parent).toEqual({ id: BIG_L2, name: "l2" });
  });
});

describe("fix round: subrequest budget, races and limits", () => {
  /** The free plan allows 50 subrequests per request; keep headroom. */
  const MAX_SUBREQUESTS = 45;
  const cold = () => {
    invalidateTrustCaches();
    clearDriveTokenCache();
  };

  it("a listing whose trust comes only from the parent walk stays under the subrequest limit (folder, notes, preview)", async () => {
    const fake = mockDrive();
    await trust(ROOT_B);
    vi.spyOn(env.ASSETS, "fetch").mockImplementation(
      async () => new Response("<!doctype html><html><head><title>t</title></head><body></body></html>", { headers: { "Content-Type": "text/html" } }),
    );
    const runs: [string, () => Promise<Response>][] = [
      ["folder", () => call(`/api/folders/${F_BIG}`)],
      ["folder notes", () => call(`/api/folders/${F_BIG}/notes`, { jar: host })],
      ["preview", () => call(`/f/${F_BIG}`, { headers: { "User-Agent": "WhatsApp/2.23" } })],
      ["host folder", () => call(`/api/folders/${F_HOST_BIG}`)],
    ];
    for (const [name, run] of runs) {
      cold();
      fake.all = 0;
      const r = await run();
      expect(r.status, name).toBe(200);
      expect(fake.all, name).toBeLessThanOrEqual(MAX_SUBREQUESTS);
      if (name === "folder") {
        const ids = ((await r.json()) as { videos: { id: string }[] }).videos.map((v) => v.id);
        expect(ids).toContain("vidBigDirect1AAAAAAAAAAA");
        expect(ids).toContain(bigV(0));
      }
    }
  });

  it("an allow computed while the trusted folder is being removed is not cached", async () => {
    const fake = mockDrive();
    await trust(F_TRUSTED);
    let release!: () => void;
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    fake.gate = { id: F_SUB1, wait: new Promise<void>((r) => (release = r)), reached };
    const first = call(`/api/videos/${V_DEEP}`);
    await atGate;
    fake.gate = null;
    expect((await call(`/api/admin/trusted-folders/${F_TRUSTED}`, { method: "DELETE", jar: host })).status).toBe(200);
    release();
    await first;
    await expectDenied(await call(`/api/videos/${V_DEEP}`));
    await expectDenied(await call(`/api/videos/${V_DEEP}/stream`));
  });

  it("decisions expire 60 s after the lists they used were read (a removal elsewhere shows within 60 s)", async () => {
    mockDrive();
    await trust(F_TRUSTED);
    const t0 = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    expect((await call(`/api/videos/${V_HOST}`)).status).toBe(200); // reads the lists at t0
    // Another isolate removes the folder: only the database changes here.
    await env.DB.prepare("DELETE FROM trusted_folders").run();
    clock.mockReturnValue(t0 + 29_000);
    expect((await call(`/api/videos/${V_DEEP}`)).status).toBe(200); // still the lists from t0
    clock.mockReturnValue(t0 + 61_000);
    await expectDenied(await call(`/api/videos/${V_DEEP}`));
  });

  it("a chain too deep is denied once: other files at its bottom cost one look-up each", async () => {
    const fake = mockDrive();
    await trust(chain(0));
    await expectDenied(await call(`/api/videos/${V_TOO_DEEP}`));
    const before = fake.meta.length;
    await expectDenied(await call(`/api/videos/${V_TOO_DEEP2}`));
    expect(fake.meta.length - before).toBeLessThanOrEqual(1);
  });

  it("assigning an editor to a folder trusts that folder", async () => {
    mockDrive();
    await expectDenied(await call(`/api/videos/${V_STRANGER}`));
    const r = await call("/api/admin/folder-editors", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: F_STRANGER, email: EDITOR }) });
    expect(r.status).toBe(200);
    expect((await call(`/api/videos/${V_STRANGER}`)).status).toBe(200);
    expect((await env.DB.prepare("SELECT name FROM trusted_folders WHERE folder_id = ?").bind(F_STRANGER).first())).toEqual({ name: "free hosting" });
  });

  it("/links says too_many, not not_trusted, once the trust budget is spent", async () => {
    mockDrive();
    await trust(ROOT_B);
    const items = Array.from({ length: 14 }, (_, i) => ({ id: bigV(i) }));
    const r = await call("/api/links", { method: "POST", jar: editor, body: JSON.stringify({ items }) });
    const { results } = (await r.json()) as { results: { ok: boolean; code?: string }[] };
    expect(results.some((x) => x.ok)).toBe(true);
    expect(results.some((x) => !x.ok && x.code === "not_trusted")).toBe(false);
    expect(results.filter((x) => !x.ok).every((x) => x.code === "too_many")).toBe(true);
  });

  it("assigning an editor to a folder when the trusted list is full says so and stores nothing", async () => {
    mockDrive();
    await env.DB.prepare("DELETE FROM folder_editors").run();
    await env.DB.batch(
      Array.from({ length: 200 }, (_, i) =>
        env.DB.prepare("INSERT INTO trusted_folders (folder_id, name, added_by, added_at) VALUES (?, 'x', NULL, 0)").bind(`foldFull${String(i).padStart(3, "0")}AAAAAAAAAAAA`),
      ),
    );
    const r = await call("/api/admin/folder-editors", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: F_STRANGER, email: EDITOR }) });
    expect(r.status).toBe(422);
    expect(await errCode(r)).toBe("trusted_folders_full");
    expect(await env.DB.prepare("SELECT 1 FROM folder_editors WHERE folder_id = ?").bind(F_STRANGER).first()).toBeNull();
    const add = await call("/api/admin/trusted-folders", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: F_TRUSTED }) });
    expect(await errCode(add)).toBe("trusted_folders_full");
  });

  it("never stores more than 200 trusted folders", async () => {
    mockDrive();
    const stmts = Array.from({ length: 200 }, (_, i) =>
      env.DB.prepare("INSERT INTO trusted_folders (folder_id, name, added_by, added_at) VALUES (?, 'x', NULL, 0)").bind(`foldFiller${String(i).padStart(3, "0")}AAAAAAAAAA`),
    );
    await env.DB.batch(stmts);
    const r = await call("/api/admin/trusted-folders", { method: "POST", jar: host, body: JSON.stringify({ folderUrl: F_TRUSTED }) });
    expect(r.status).toBe(422);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM trusted_folders").first<{ n: number }>())!.n).toBe(200);
  });

  it("migration 0009 also counts notes by editors who never signed in under that email's account binding", async () => {
    const db = env.DB;
    await db.batch([
      db.prepare("DELETE FROM trusted_folders"),
      db.prepare("INSERT OR IGNORE INTO users (id, email, name, created_at, last_seen_at) VALUES ('sub-unbound', 'unbound@example.test', 'u', 1, 1)"),
      db.prepare("INSERT OR IGNORE INTO hosts_editors (email, role, google_sub, added_at) VALUES ('unbound@example.test', 'editor', NULL, 1)"),
      db.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, resolved_at) VALUES ('vidUnboundAAAAAAAAAAAAAA', 'foldUnboundAAAAAAAAAAAAA', 'u', 1)"),
      db.prepare(
        "INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at) VALUES ('n_unbound', 'vidUnboundAAAAAAAAAAAAAA', 1, 'text', 'x', 'open', 'sub-unbound', 'u', 1, 1)",
      ),
    ]);
    const mig = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find((m) => m.name.startsWith("0009_"))!;
    for (const q of mig.queries.filter((q) => /INSERT OR IGNORE INTO trusted_folders/.test(q))) await db.prepare(q).run();
    expect(await db.prepare("SELECT folder_id FROM trusted_folders WHERE folder_id = 'foldUnboundAAAAAAAAAAAAA'").first()).not.toBeNull();
  });
});
