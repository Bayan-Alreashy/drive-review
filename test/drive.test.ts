import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteSetting, invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { b64urlDecode } from "../src/core/crypto";
import { clearDriveTokenCache } from "../src/drive/token";
import { MAX_SHORTCUT_LOOKUPS } from "../src/drive/api";
import { invalidateTrustCaches } from "../src/drive/trust";
import { extractDriveId } from "../src/drive/links";
import { call, freezeClock, loginAs, trustOwner } from "./helpers";

const SA_EMAIL = "reviewer@test-project.iam.gserviceaccount.com";
/** Owns every fixture file and is listed as an editor: the fixtures are trusted sources (test/trust.test.ts covers the rest). */
const FILE_OWNER = "cuts-owner@example.test";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE = "https://www.googleapis.com/drive/v3";

const FOLDER = "folderAAAAAAAAAAAAAAAAAA";
const VID1 = "video1BBBBBBBBBBBBBBBBBBB";
const VID2 = "video2CCCCCCCCCCCCCCCCCCC";
const VID3 = "video3DDDDDDDDDDDDDDDDDDD";
const PDF = "docEEEEEEEEEEEEEEEEEEEEEE";
const SHORTCUT = "shortcutFFFFFFFFFFFFFFFF";
const HIDDEN = "hiddenGGGGGGGGGGGGGGGGGG";

let publicKey: CryptoKey;
let pem: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  publicKey = pair.publicKey;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let bin = "";
  for (const b of der) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/(.{64})/g, "$1\n");
  pem = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;
});

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  await setSetting(
    env,
    SETTING.serviceAccountKey,
    JSON.stringify({ type: "service_account", client_email: SA_EMAIL, private_key: pem, private_key_id: "kid1" }),
  );
  await setSetting(env, SETTING.serviceAccountEmail, SA_EMAIL);
  await trustOwner(FILE_OWNER);
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

// ---------------------------------------------------------------------------
// Fake Google: token endpoint + Drive v3.

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
  durationMillis?: string;
  thumbnail?: boolean;
  targetId?: string;
  targetMimeType?: string;
  /** Overrides the thumbnail link Drive reports. */
  thumbLink?: string;
}

const VIDEO_BYTES = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function fakeFiles(): FakeFile[] {
  return [
    { id: FOLDER, name: "Episode cuts", mimeType: "application/vnd.google-apps.folder" },
    { id: VID1, name: "cut-1.mp4", mimeType: "video/mp4", parents: [FOLDER], size: "100", modifiedTime: "2026-01-01T00:00:00.000Z", createdTime: "2025-12-01T00:00:00.000Z", durationMillis: "61500", thumbnail: true },
    { id: VID2, name: "cut-2.mov", mimeType: "video/quicktime", parents: [FOLDER], size: "100", modifiedTime: "2026-03-01T00:00:00.000Z" },
    { id: VID3, name: "cut-3.webm", mimeType: "video/webm", parents: ["elsewhereXXXXXXXX"], size: "100", modifiedTime: "2026-02-01T00:00:00.000Z", createdTime: "2025-10-01T00:00:00.000Z" },
    { id: PDF, name: "script.pdf", mimeType: "application/pdf", parents: [FOLDER] },
    { id: SHORTCUT, name: "link to cut-3", mimeType: "application/vnd.google-apps.shortcut", parents: [FOLDER], targetId: VID3, targetMimeType: "video/webm", createdTime: "2026-02-15T00:00:00.000Z" },
  ];
}

interface Fake {
  files: Map<string, FakeFile>;
  pageSize: number;
  tokenCalls: number;
  metaCalls: string[];
  listCalls: URL[];
  mediaCalls: { id: string; range: string | null; auth: string | null }[];
  /** Tokens Drive currently accepts. */
  valid: Set<string>;
  /** Next Drive call fails with this status (once). */
  failNext: number | null;
  assertions: string[];
  /** Requests to any non-API host (thumbnail hosts), with their auth header and redirect mode. */
  hostCalls: { url: string; auth: string | null; redirect: string | undefined }[];
  /** Answers for non-API hosts; default serves the PNG on lh3. */
  hostHandler: ((url: URL) => Response) | null;
  /** Media requests answer this redirect instead of bytes. */
  mediaRedirect: string | null;
  mediaInit: (RequestInit | undefined)[];
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

const jsonErr = (status: number, reason = "notFound") =>
  Response.json({ error: { code: status, message: "x", errors: [{ reason }] } }, { status });

function mockGoogle(): Fake {
  const fake: Fake = {
    files: new Map(fakeFiles().map((f) => [f.id, f])),
    pageSize: 1000,
    tokenCalls: 0,
    metaCalls: [],
    listCalls: [],
    mediaCalls: [],
    valid: new Set(),
    failNext: null,
    assertions: [],
    hostCalls: [],
    hostHandler: null,
    mediaRedirect: null,
    mediaInit: [],
  };

  const meta = (f: FakeFile) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    owners: [{ emailAddress: FILE_OWNER }],
    ...(f.size ? { size: f.size } : {}),
    ...(f.modifiedTime ? { modifiedTime: f.modifiedTime } : {}),
    ...(f.createdTime ? { createdTime: f.createdTime } : {}),
    ...(f.durationMillis ? { videoMediaMetadata: { durationMillis: f.durationMillis } } : {}),
    hasThumbnail: !!f.thumbnail,
    ...(f.thumbnail ? { thumbnailLink: f.thumbLink ?? `https://lh3.googleusercontent.com/drive-thumb/${f.id}=s220` } : {}),
    ...(f.targetId ? { shortcutDetails: { targetId: f.targetId, targetMimeType: f.targetMimeType } } : {}),
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(urlOf(input));
    const headers = new Headers(init?.headers);

    if (url.href === TOKEN_URL) {
      fake.tokenCalls++;
      const assertion = new URLSearchParams(String(init?.body)).get("assertion")!;
      fake.assertions.push(assertion);
      const [h, p, s] = assertion.split(".");
      const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, b64urlDecode(s!), new TextEncoder().encode(`${h}.${p}`));
      if (!ok) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const token = `tok-${fake.tokenCalls}`;
      fake.valid.add(token);
      return Response.json({ access_token: token, expires_in: 3600, token_type: "Bearer" });
    }

    const auth = headers.get("Authorization");
    if (url.hostname !== "www.googleapis.com") {
      fake.hostCalls.push({ url: url.href, auth, redirect: init?.redirect });
      if (fake.hostHandler) return fake.hostHandler(url);
      if (url.hostname === "lh3.googleusercontent.com") {
        return new Response(PNG, { headers: { "Content-Type": "image/png", "Content-Length": String(PNG.length) } });
      }
      throw new Error(`Unexpected fetch ${url.href}`);
    }
    if (!auth || !fake.valid.has(auth.replace(/^Bearer /, ""))) return jsonErr(401, "authError");
    if (fake.failNext) {
      const s = fake.failNext;
      fake.failNext = null;
      return jsonErr(s, s === 403 ? "forbidden" : "backendError");
    }

    if (url.origin + url.pathname === `${DRIVE}/files`) {
      // The folder page's subfolder listing: none in these fixtures.
      if (url.searchParams.get("q")?.includes("mimeType = 'application/vnd.google-apps.folder'")) return Response.json({ files: [] });
      fake.listCalls.push(url);
      const q = url.searchParams.get("q")!;
      const parent = /^'([^']+)' in parents/.exec(q)![1]!;
      const all = [...fake.files.values()]
        .filter((f) => f.parents?.includes(parent))
        .filter((f) => f.mimeType.startsWith("video/") || (q.includes("shortcut") && f.mimeType.endsWith("shortcut")));
      const start = Number(url.searchParams.get("pageToken") ?? "0");
      const size = Math.min(fake.pageSize, Number(url.searchParams.get("pageSize") ?? 100));
      const page = all.slice(start, start + size);
      return Response.json({
        files: page.map(meta),
        ...(start + size < all.length ? { nextPageToken: String(start + size) } : {}),
      });
    }

    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const f = fake.files.get(decodeURIComponent(m[1]!));
      if (!f) return jsonErr(404);
      if (url.searchParams.get("alt") !== "media") {
        fake.metaCalls.push(f.id);
        expect(url.searchParams.get("supportsAllDrives")).toBe("true");
        return Response.json(meta(f));
      }
      const range = headers.get("Range");
      fake.mediaCalls.push({ id: f.id, range, auth });
      fake.mediaInit.push(init);
      if (fake.mediaRedirect) {
        // Real fetch would follow this unless redirect is "manual".
        if (init?.redirect !== "manual") throw new Error("stream request would follow redirects");
        return new Response(null, { status: 302, headers: { Location: fake.mediaRedirect } });
      }
      const total = VIDEO_BYTES.length;
      if (!range) {
        return new Response(VIDEO_BYTES, { headers: { "Content-Type": f.mimeType, "Content-Length": String(total) } });
      }
      const r = /^bytes=(\d*)-(\d*)$/.exec(range)!;
      let a = r[1] ? Number(r[1]) : total - Number(r[2]);
      let b = r[1] && r[2] ? Math.min(Number(r[2]), total - 1) : total - 1;
      if (!r[1]) a = Math.max(0, a);
      if (a >= total) return new Response("", { status: 416, headers: { "Content-Range": `bytes */${total}` } });
      return new Response(VIDEO_BYTES.slice(a, b + 1), {
        status: 206,
        headers: { "Content-Type": f.mimeType, "Content-Length": String(b - a + 1), "Content-Range": `bytes ${a}-${b}/${total}` },
      });
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });
  return fake;
}

// ---------------------------------------------------------------------------

describe("link parsing", () => {
  const id = "1AbC_dEf-GhIjKlMnOpQrStUvWxYz012";
  it.each([
    [id],
    [`https://drive.google.com/file/d/${id}/view?usp=sharing`],
    [`https://drive.google.com/file/d/${id}`],
    [`drive.google.com/file/d/${id}/view`],
    [`https://drive.google.com/drive/folders/${id}?usp=drive_link`],
    [`https://drive.google.com/drive/u/0/folders/${id}`],
    [`https://drive.google.com/drive/u/12/folders/${id}`],
    [`https://drive.google.com/open?id=${id}`],
    [`https://drive.google.com/uc?id=${id}&export=download`],
    [`https://docs.google.com/file/d/${id}/edit`],
    [`  https://drive.google.com/file/d/${id}/view  `],
  ])("extracts the ID from %s", (link) => {
    expect(extractDriveId(link)).toBe(id);
  });

  it.each([
    [""],
    ["hello world"],
    ["short"],
    [`https://evil.example/file/d/${id}/view`],
    [`https://drive.google.com.evil.example/file/d/${id}`],
    [`javascript:alert(1)//drive.google.com/file/d/${id}`],
    [`ftp://drive.google.com/file/d/${id}`],
    ["https://drive.google.com/file/d/abc/view"],
    ["https://drive.google.com/file/d/<script>alert(1)</script>/view"],
    ["https://drive.google.com/drive/my-drive"],
    ["https://drive.google.com/open?id=bad id!"],
    [`${"a".repeat(101)}`],
  ])("rejects %s", (link) => {
    expect(extractDriveId(link)).toBeNull();
  });
});

describe("GET /api/resolve", () => {
  it("resolves folder and video links", async () => {
    mockGoogle();
    const f = await call(`/api/resolve?url=${encodeURIComponent(`https://drive.google.com/drive/u/1/folders/${FOLDER}`)}`);
    expect(f.status).toBe(200);
    expect(await f.json()).toEqual({
      kind: "folder",
      id: FOLDER,
      name: "Episode cuts",
      driveUrl: `https://drive.google.com/drive/folders/${FOLDER}`,
    });
    const v = await call(`/api/resolve?url=${encodeURIComponent(`https://drive.google.com/open?id=${VID1}`)}`);
    expect(await v.json()).toEqual({
      kind: "video",
      id: VID1,
      name: "cut-1.mp4",
      driveUrl: `https://drive.google.com/file/d/${VID1}/view`,
    });
  });

  it("follows shortcuts to their target", async () => {
    mockGoogle();
    const r = await call(`/api/resolve?url=${SHORTCUT}`);
    expect(await r.json()).toMatchObject({ kind: "video", id: VID3, name: "cut-3.webm" });
  });

  it("rejects garbage without calling Google", async () => {
    const fake = mockGoogle();
    for (const bad of ["", "not a link", "https://evil.example/file/d/AAAAAAAAAAAAAAAA"]) {
      const r = await call(`/api/resolve?url=${encodeURIComponent(bad)}`);
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("bad_link");
    }
    const none = await call("/api/resolve");
    expect(none.status).toBe(422);
    expect(fake.tokenCalls).toBe(0);
  });

  it("explains an unshared file with the service-account email to the host only", async () => {
    mockGoogle();
    const host = await loginAs({ sub: "drive-host", email: "drive-host@example.test", role: "host" });
    const r = await call(`/api/resolve?url=${HIDDEN}`, { jar: host });
    expect(r.status).toBe(404);
    const body = (await r.json()) as { error: { code: string; serviceAccountEmail: string }; serviceAccountEmail: string };
    expect(body.error.code).toBe("not_shared");
    expect(body.error.serviceAccountEmail).toBe(SA_EMAIL);
    expect(body.serviceAccountEmail).toBe(SA_EMAIL);
  });

  it("never sends the service-account email to anyone but the host", async () => {
    mockGoogle();
    const editor = await loginAs({ sub: "drive-ed", email: "drive-ed@example.test", role: "editor" });
    const member = await loginAs({ sub: "drive-member", email: "drive-member@example.test" });
    const guest = await loginAs({ sub: "drive-guest", email: "guest-x@guest.invalid", guest: true });
    for (const jar of [undefined, editor, member, guest]) {
      for (const path of [`/api/resolve?url=${HIDDEN}`, `/api/folders/${HIDDEN}`, `/api/videos/${HIDDEN}`, "/api/config"]) {
        const r = await call(path, { jar });
        const text = await r.text();
        expect(text, path).not.toContain(SA_EMAIL);
        if (path !== "/api/config") expect(JSON.parse(text).error.code, path).toBe("not_shared");
      }
    }
  });

  it("maps Drive 403 to not_shared and 5xx to drive_error", async () => {
    const fake = mockGoogle();
    fake.failNext = 403;
    expect((await call(`/api/resolve?url=${VID1}`)).status).toBe(404);
    fake.failNext = 500;
    const r = await call(`/api/resolve?url=${VID1}`);
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("drive_error");
  });

  it("rejects files that are not videos", async () => {
    mockGoogle();
    const r = await call(`/api/resolve?url=${PDF}`);
    expect(r.status).toBe(415);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("not_video");
  });

  it("answers drive_not_configured before the key is uploaded", async () => {
    mockGoogle();
    await deleteSetting(env, SETTING.serviceAccountKey);
    const r = await call(`/api/resolve?url=${VID1}`);
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("drive_not_configured");
  });

  it("is rate limited", async () => {
    mockGoogle();
    freezeClock(); // the 60-second window must not roll over during the 61 calls
    const headers = { "CF-Connecting-IP": "203.0.113.77" };
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await call("/api/resolve?url=x", { headers })).status;
    expect(last).toBe(429);
  });
});

describe("GET /api/folders/:id", () => {
  it("lists videos only, follows pagination, newest first", async () => {
    const fake = mockGoogle();
    fake.pageSize = 2;
    const r = await call(`/api/folders/${FOLDER}`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { id: string; name: string; driveUrl: string; videos: { id: string; durationSec: number | null }[] };
    expect(body.name).toBe("Episode cuts");
    expect(body.driveUrl).toBe(`https://drive.google.com/drive/folders/${FOLDER}`);
    // VID2 (March), VID3 via shortcut (Feb), VID1 (Jan); the PDF is left out.
    expect(body.videos.map((v) => v.id)).toEqual([VID2, VID3, VID1]);
    expect(body.videos[2]!.durationSec).toBe(61.5);

    expect(fake.listCalls.length).toBe(2);
    expect(fake.listCalls[1]!.searchParams.get("pageToken")).toBe("2");
    for (const u of fake.listCalls) {
      expect(u.searchParams.get("q")).toContain(`'${FOLDER}' in parents and trashed=false`);
      expect(u.searchParams.get("q")).toContain("mimeType contains 'video/'");
      expect(u.searchParams.get("supportsAllDrives")).toBe("true");
      expect(u.searchParams.get("includeItemsFromAllDrives")).toBe("true");
    }
  });

  it("adds createdTime; a shortcut's entry takes the shortcut's own createdTime", async () => {
    const fake = mockGoogle();
    const r = await call(`/api/folders/${FOLDER}`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { videos: { id: string; createdTime: string }[] };
    expect(fake.listCalls[0]!.searchParams.get("fields")).toContain("createdTime");
    const by = new Map(body.videos.map((v) => [v.id, v.createdTime]));
    expect(by.get(VID1)).toBe("2025-12-01T00:00:00.000Z");
    expect(by.get(VID3)).toBe("2026-02-15T00:00:00.000Z"); // the shortcut, not its target (2025-10-01)
    expect(by.get(VID2)).toBe(""); // Drive sent none
    // Order is unchanged: newest modifiedTime first.
    expect(body.videos.map((v) => v.id)).toEqual([VID2, VID3, VID1]);
  });

  it("stops at 1000 items", async () => {
    const fake = mockGoogle();
    for (let i = 0; i < 1005; i++) {
      const id = `bulk${String(i).padStart(10, "0")}`;
      fake.files.set(id, { id, name: `${i}.mp4`, mimeType: "video/mp4", parents: [FOLDER], modifiedTime: "2026-01-01T00:00:00.000Z" });
    }
    fake.pageSize = 400;
    const body = (await (await call(`/api/folders/${FOLDER}`)).json()) as { videos: unknown[] };
    expect(body.videos.length).toBe(1000);
    expect(fake.listCalls.length).toBe(3);
  });

  it(`resolves at most ${MAX_SHORTCUT_LOOKUPS} shortcuts per listing; the rest come from shortcutDetails`, async () => {
    const fake = mockGoogle();
    const n = MAX_SHORTCUT_LOOKUPS + 10;
    for (let i = 0; i < n; i++) {
      const target = `target${String(i).padStart(10, "0")}`;
      const sc = `short${String(i).padStart(10, "0")}`;
      fake.files.set(target, { id: target, name: `t${i}.mp4`, mimeType: "video/mp4", parents: ["elsewhereXXXXXXXX"], size: "5", durationMillis: "1000", modifiedTime: "2025-01-01T00:00:00.000Z" });
      fake.files.set(sc, { id: sc, name: `link ${i}`, mimeType: "application/vnd.google-apps.shortcut", parents: [FOLDER], targetId: target, targetMimeType: "video/mp4", modifiedTime: "2025-06-01T00:00:00.000Z", createdTime: "2025-07-01T00:00:00.000Z" });
    }
    const r = await call(`/api/folders/${FOLDER}`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { videos: { id: string; name: string; size: number | null; durationSec: number | null; hasThumbnail: boolean; mimeType: string; driveUrl: string; createdTime: string }[] };
    // Shortcut lookups: SHORTCUT (to VID3) plus the new ones, capped.
    const lookups = fake.metaCalls.filter((id) => id !== FOLDER);
    expect(lookups.length).toBe(MAX_SHORTCUT_LOOKUPS);
    const targets = body.videos.filter((v) => v.id.startsWith("target"));
    expect(targets.length).toBe(n);
    for (const v of targets) expect(v.createdTime).toBe("2025-07-01T00:00:00.000Z");
    const resolved = targets.filter((v) => v.size === 5);
    const unresolved = targets.filter((v) => v.size === null);
    expect(resolved.length + (lookups.includes(VID3) ? 1 : 0)).toBe(MAX_SHORTCUT_LOOKUPS);
    expect(unresolved.length).toBe(n - resolved.length);
    for (const v of unresolved) {
      expect(v).toMatchObject({ mimeType: "video/mp4", durationSec: null, size: null, hasThumbnail: false, driveUrl: `https://drive.google.com/file/d/${v.id}/view` });
      expect(v.name).toMatch(/^link \d+$/);
    }
  });

  it("rejects bad IDs, non-folders and unshared folders", async () => {
    mockGoogle();
    expect((await call("/api/folders/bad!")).status).toBe(422);
    expect((await call(`/api/folders/${VID1}`)).status).toBe(422);
    const r = await call(`/api/folders/${HIDDEN}`);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("not_shared");
  });
});

describe("GET /api/videos/:id", () => {
  it("returns the Video shape", async () => {
    mockGoogle();
    const r = await call(`/api/videos/${VID1}`);
    expect(await r.json()).toEqual({
      id: VID1,
      name: "cut-1.mp4",
      mimeType: "video/mp4",
      durationSec: 61.5,
      size: 100,
      modifiedTime: "2026-01-01T00:00:00.000Z",
      createdTime: "2025-12-01T00:00:00.000Z",
      hasThumbnail: true,
      driveUrl: `https://drive.google.com/file/d/${VID1}/view`,
    });
    const v2 = (await (await call(`/api/videos/${VID2}`)).json()) as { durationSec: unknown; hasThumbnail: boolean };
    expect(v2.durationSec).toBeNull();
    expect(v2.hasThumbnail).toBe(false);
  });

  it("rejects non-videos and unshared files", async () => {
    mockGoogle();
    expect((await call(`/api/videos/${PDF}`)).status).toBe(415);
    expect((await call(`/api/videos/${FOLDER}`)).status).toBe(415);
    expect((await call(`/api/videos/${HIDDEN}`)).status).toBe(404);
  });
});

describe("GET /api/videos/:id/stream", () => {
  it("passes Range through and answers 206 (Safari probe bytes=0-1)", async () => {
    const fake = mockGoogle();
    const r = await call(`/api/videos/${VID1}/stream`, { headers: { Range: "bytes=0-1" } });
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Range")).toBe("bytes 0-1/100");
    expect(r.headers.get("Content-Length")).toBe("2");
    expect(r.headers.get("Accept-Ranges")).toBe("bytes");
    expect(r.headers.get("Content-Type")).toBe("video/mp4");
    expect(r.headers.get("Cache-Control")).toBe("private, max-age=0");
    expect(r.headers.get("Content-Disposition")).toBeNull();
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([0, 1]);
    expect(fake.mediaCalls[0]).toMatchObject({ id: VID1, range: "bytes=0-1" });
    expect(fake.mediaCalls[0]!.auth).toMatch(/^Bearer tok-/);

    const seek = await call(`/api/videos/${VID1}/stream`, { headers: { Range: "bytes=90-" } });
    expect(seek.status).toBe(206);
    expect(seek.headers.get("Content-Range")).toBe("bytes 90-99/100");
    expect((await seek.arrayBuffer()).byteLength).toBe(10);
  });

  it("answers 200 without a Range and ignores malformed ranges", async () => {
    const fake = mockGoogle();
    const r = await call(`/api/videos/${VID2}/stream`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("video/quicktime");
    expect(r.headers.get("Accept-Ranges")).toBe("bytes");
    expect((await r.arrayBuffer()).byteLength).toBe(100);
    const multi = await call(`/api/videos/${VID2}/stream`, { headers: { Range: "bytes=0-1,5-6" } });
    expect(multi.status).toBe(200);
    await multi.arrayBuffer();
    expect(fake.mediaCalls.map((m) => m.range)).toEqual([null, null]);
  });

  it("passes 416 through", async () => {
    mockGoogle();
    const r = await call(`/api/videos/${VID1}/stream`, { headers: { Range: "bytes=500-" } });
    expect(r.status).toBe(416);
    expect(r.headers.get("Content-Range")).toBe("bytes */100");
  });

  it("checks metadata once, then serves further ranges from the cache", async () => {
    const fake = mockGoogle();
    for (const range of ["bytes=0-1", "bytes=0-49", "bytes=50-99"]) {
      const r = await call(`/api/videos/${VID1}/stream`, { headers: { Range: range } });
      expect(r.status).toBe(206);
      await r.arrayBuffer();
    }
    expect(fake.metaCalls.filter((id) => id === VID1).length).toBe(1);
    expect(fake.mediaCalls.length).toBe(3);
  });

  it("refuses non-videos and unshared files before streaming", async () => {
    const fake = mockGoogle();
    expect((await call(`/api/videos/${PDF}/stream`)).status).toBe(415);
    expect((await call(`/api/videos/${HIDDEN}/stream`)).status).toBe(404);
    expect(fake.mediaCalls.length).toBe(0);
  });

  it("never follows a redirect from Drive (502 drive_error)", async () => {
    const fake = mockGoogle();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.mediaRedirect = "https://evil.example/steal";
    const r = await call(`/api/videos/${VID1}/stream`, { headers: { Range: "bytes=0-1" } });
    expect(r.status).toBe(502);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("drive_error");
    expect(fake.mediaInit[0]?.redirect).toBe("manual");
    expect(fake.hostCalls).toEqual([]);
  });

  it("streams a shortcut's target", async () => {
    const fake = mockGoogle();
    const r = await call(`/api/videos/${SHORTCUT}/stream`, { headers: { Range: "bytes=0-1" } });
    expect(r.status).toBe(206);
    expect(r.headers.get("Content-Type")).toBe("video/webm");
    await r.arrayBuffer();
    expect(fake.mediaCalls[0]!.id).toBe(VID3);
  });
});

describe("GET /api/videos/:id/thumbnail", () => {
  it("proxies the thumbnail with the token", async () => {
    const fake = mockGoogle();
    const r = await call(`/api/videos/${VID1}/thumbnail`);
    expect(r.status).toBe(200);
    expect(fake.hostCalls.length).toBe(1);
    expect(fake.hostCalls[0]!.auth).toMatch(/^Bearer tok-/);
    expect(fake.hostCalls[0]!.redirect).toBe("manual");
    expect(r.headers.get("Content-Type")).toBe("image/png");
    expect(r.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([...PNG]);
  });

  it("follows redirects only to allowed hosts and sends the token only on the first hop", async () => {
    const fake = mockGoogle();
    fake.hostHandler = (url) => {
      if (url.hostname === "lh3.googleusercontent.com") {
        return new Response(null, { status: 302, headers: { Location: "https://drive.google.com/thumb/x" } });
      }
      if (url.hostname === "drive.google.com") {
        return new Response(null, { status: 302, headers: { Location: "https://lh5.googleusercontent.com/final" } });
      }
      return new Response(PNG, { headers: { "Content-Type": "image/png" } });
    };
    const r = await call(`/api/videos/${VID1}/thumbnail`);
    expect(r.status).toBe(200);
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([...PNG]);
    expect(fake.hostCalls.map((h) => new URL(h.url).hostname)).toEqual([
      "lh3.googleusercontent.com",
      "drive.google.com",
      "lh5.googleusercontent.com",
    ]);
    expect(fake.hostCalls[0]!.auth).toMatch(/^Bearer /);
    expect(fake.hostCalls.slice(1).every((h) => h.auth === null && h.redirect === "manual")).toBe(true);
  });

  it.each([
    ["https://evil.example/x"],
    ["https://lh3.googleusercontent.com.evil.example/x"],
    ["https://docs.googleusercontent.com/x"],
    ["https://lh33.googleusercontent.com/x"],
    ["http://lh3.googleusercontent.com/x"],
    ["https://accounts.google.com/x"],
  ])("refuses a redirect to %s", async (loc) => {
    const fake = mockGoogle();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.hostHandler = () => new Response(null, { status: 302, headers: { Location: loc } });
    const r = await call(`/api/videos/${VID1}/thumbnail`);
    expect(r.status).toBe(502);
    expect(fake.hostCalls.length).toBe(1);
  });

  it("refuses a thumbnail link outside the allowed hosts without sending the token", async () => {
    const fake = mockGoogle();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.files.get(VID1)!.thumbLink = "https://www.google.com/thumb";
    const r = await call(`/api/videos/${VID1}/thumbnail`);
    expect(r.status).toBe(502);
    expect(fake.hostCalls).toEqual([]);
  });

  it("does not drop the token or retry on a 401 from the thumbnail host", async () => {
    const fake = mockGoogle();
    vi.spyOn(console, "error").mockImplementation(() => {});
    fake.hostHandler = () => new Response("no", { status: 401 });
    const r = await call(`/api/videos/${VID1}/thumbnail`);
    expect(r.status).toBe(502);
    expect(fake.hostCalls.length).toBe(1);
    expect(fake.tokenCalls).toBe(1);
    // The cached token still works for the next Drive call.
    expect((await call(`/api/videos/${VID1}`)).status).toBe(200);
    expect(fake.tokenCalls).toBe(1);
  });

  it("404s when there is none", async () => {
    mockGoogle();
    const r = await call(`/api/videos/${VID2}/thumbnail`);
    expect(r.status).toBe(404);
  });
});

describe("access token", () => {
  it("signs a valid RS256 JWT and reuses the token across requests", async () => {
    const fake = mockGoogle();
    await call(`/api/videos/${VID1}`);
    await call(`/api/folders/${FOLDER}`);
    const s = await call(`/api/videos/${VID1}/stream`, { headers: { Range: "bytes=0-1" } });
    await s.arrayBuffer();
    expect(fake.tokenCalls).toBe(1);
    const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(fake.assertions[0]!.split(".")[1]!)));
    expect(claims).toMatchObject({ iss: SA_EMAIL, aud: TOKEN_URL, scope: "https://www.googleapis.com/auth/drive.readonly" });
  });

  it("drops a rejected token and retries once on 401", async () => {
    const fake = mockGoogle();
    expect((await call(`/api/videos/${VID1}`)).status).toBe(200);
    fake.valid.clear(); // Google revoked the cached token
    const r = await call(`/api/videos/${VID1}`);
    expect(r.status).toBe(200);
    expect(fake.tokenCalls).toBe(2);
  });

  it("gives up after one retry", async () => {
    const fake = mockGoogle();
    // Every token is rejected: Drive keeps answering 401.
    vi.spyOn(fake.valid, "has").mockReturnValue(false);
    const r = await call(`/api/videos/${VID1}`);
    expect(r.status).toBe(502);
    expect(fake.tokenCalls).toBe(2);
  });

  it("reports a broken key as drive_error", async () => {
    mockGoogle();
    await setSetting(
      env,
      SETTING.serviceAccountKey,
      JSON.stringify({ client_email: SA_EMAIL, private_key: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" }),
    );
    const r = await call(`/api/videos/${VID1}`);
    expect(r.status).toBe(502);
  });
});
