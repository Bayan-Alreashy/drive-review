import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches } from "../src/drive/trust";
import { call, loginAs, testServiceAccountKey, type Jar, trustOwner } from "./helpers";

/**
 * Fake Drive:
 *   vid*   video, parent foldParent00000001 (vidOrphan* has no parent)
 *   fold*  folder
 *   short* shortcut to "vid" + the rest of the ID
 *   doc*   a PDF
 *   anything else: 404 (not shared)
 */
let driveCalls: string[] = [];
let saKeyJson = "";

const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";

beforeAll(async () => {
  saKeyJson = await testServiceAccountKey();
});

const OWNER = "links-owner@example.test";
const owners = [{ emailAddress: OWNER }];

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  driveCalls = [];
  await setSetting(env, SETTING.serviceAccountKey, saKeyJson);
  await env.DB.prepare("DELETE FROM shared_links").run();
  await trustOwner(OWNER); // owns every fixture below: trusted sources (src/drive/trust.ts)
  await env.DB.prepare("DELETE FROM rate_limits").run();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "t", expires_in: 3600 });
    driveCalls.push(url.pathname);
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    if (id === "foldParent00000001") return Response.json({ id, name: "دوام 23 نوفمبر", mimeType: FOLDER, owners });
    if (id.startsWith("fold")) return Response.json({ id, name: `مجلد ${id}`, mimeType: FOLDER, owners });
    // A stranger's video shared with the tool's email: not a trusted source.
    if (id.startsWith("vidStranger")) return Response.json({ id, name: "x.mp4", mimeType: "video/mp4", parents: ["foldParent00000001"], owners: [{ emailAddress: "stranger@evil.test" }] });
    if (id.startsWith("vidOrphan")) return Response.json({ id, name: "بلا مجلد.mp4", mimeType: "video/mp4", owners });
    if (id.startsWith("vid")) return Response.json({ id, name: `${id}.mp4`, mimeType: "video/mp4", parents: ["foldParent00000001"], owners });
    if (id.startsWith("short")) {
      return Response.json({ id, name: "اختصار", mimeType: SHORTCUT, shortcutDetails: { targetId: `vid${id.slice(5)}`, targetMimeType: "video/mp4" }, owners });
    }
    if (id.startsWith("doc")) return Response.json({ id, name: "ملف.pdf", mimeType: "application/pdf", parents: ["foldParent00000001"], owners });
    return Response.json({ error: { code: 404 } }, { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

const host = () => loginAs({ sub: "links-host", email: "links-host@example.com", name: "المسؤول", role: "host" });
const editor = (n = 1) => loginAs({ sub: `links-editor-${n}`, email: `links-editor-${n}@example.com`, name: `مونتير ${n}`, role: "editor" });

async function post(jar: Jar | undefined, body: unknown) {
  return call("/api/links", { method: "POST", body: JSON.stringify(body), jar });
}

describe("POST /api/links: who may", () => {
  it("asks anonymous people to sign in", async () => {
    const r = await post(undefined, { items: [{ id: "vidAlpha000000001" }] });
    expect(r.status).toBe(401);
  });

  it("refuses guests and members", async () => {
    const guest = await loginAs({ sub: "g_links1", email: "", name: "زائر", guest: true });
    const member = await loginAs({ sub: "links-member", email: "links-member@example.com" });
    for (const jar of [guest, member]) {
      const r = await post(jar, { items: [{ id: "vidAlpha000000001" }] });
      expect(r.status).toBe(403);
    }
    expect(driveCalls).toEqual([]);
  });

  it("lets editors and the host make links", async () => {
    for (const jar of [await editor(), await host()]) {
      const r = await post(jar, { items: [{ id: "vidAlpha000000001" }] });
      expect(r.status).toBe(200);
      const { results } = (await r.json()) as { results: { ok: boolean }[] };
      expect(results[0]!.ok).toBe(true);
    }
  });
});

describe("POST /api/links: input", () => {
  it.each([
    ["no items", {}],
    ["empty items", { items: [] }],
    ["21 items", { items: Array.from({ length: 21 }, (_, i) => ({ id: `vidMany${String(i).padStart(10, "0")}` })) }],
    ["items not an array", { items: "vidAlpha000000001" }],
    ["bad id", { items: [{ id: "short" }] }],
    ["id with a slash", { items: [{ id: "vidAlpha00/000001" }] }],
    ["item not an object", { items: ["vidAlpha000000001"] }],
    ["bad kind", { items: [{ id: "vidAlpha000000001", kind: "file" }] }],
    ["wholeFolder not boolean", { items: [{ id: "vidAlpha000000001", wholeFolder: "yes" }] }],
    ["note over 120 characters", { items: [{ id: "vidAlpha000000001" }], note: "ب".repeat(121) }],
    ["note not a string", { items: [{ id: "vidAlpha000000001" }], note: 5 }],
  ])("rejects %s with 422", async (_name, body) => {
    const r = await post(await editor(), body);
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("invalid_input");
    expect(driveCalls).toEqual([]);
  });

  it("rejects a body that is not JSON", async () => {
    const r = await call("/api/links", { method: "POST", body: "x", headers: { "Content-Type": "text/plain" }, jar: await editor() });
    expect(r.status).toBe(422);
  });

  it("accepts a 120-character note, trimmed, and 20 items", async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `vidMany${String(i).padStart(10, "0")}` }));
    const r = await post(await editor(), { items, note: `  ${"ب".repeat(120)}  ` });
    expect(r.status).toBe(200);
    const row = await env.DB.prepare("SELECT note FROM shared_links LIMIT 1").first<{ note: string }>();
    expect(row!.note).toBe("ب".repeat(120));
  });
});

type Result = { ok: true; url: string; title: string; kind: string; code: string; id: string } | { ok: false; error: string; id: string; code: string };

describe("POST /api/links: what it makes", () => {
  it("decides video or folder from Drive and stores a row per link", async () => {
    const jar = await editor();
    const r = await post(jar, {
      items: [{ id: "vidAlpha000000001", kind: "folder" }, { id: "foldOther000000001" }],
      note: "النسخة الأولى جاهزة للمراجعة",
    });
    const { results } = (await r.json()) as { results: Result[] };
    expect(results).toHaveLength(2);
    const [v, f] = results as Extract<Result, { ok: true }>[];
    expect(v).toMatchObject({ ok: true, kind: "video", title: "vidAlpha000000001.mp4" });
    expect(v!.code).toMatch(/^[A-Za-z0-9_-]{10}$/);
    expect(v!.url).toBe(`/v/vidAlpha000000001?m=${v!.code}`);
    expect(f).toMatchObject({ ok: true, kind: "folder", title: "مجلد foldOther000000001" });
    expect(f!.url).toBe(`/f/foldOther000000001?m=${f!.code}`);
    expect(v!.code).not.toBe(f!.code);

    const rows = await env.DB.prepare("SELECT * FROM shared_links ORDER BY kind DESC").all<Record<string, unknown>>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results[0]).toMatchObject({ kind: "video", target_id: "vidAlpha000000001", note: "النسخة الأولى جاهزة للمراجعة", created_by: "links-editor-1" });
  });

  it("follows shortcuts to the video", async () => {
    const { results } = (await (await post(await editor(), { items: [{ id: "shortAlpha000000001" }] })).json()) as { results: Result[] };
    expect(results[0]).toMatchObject({ ok: true, kind: "video", url: expect.stringMatching(/^\/v\/vidAlpha000000001\?m=/) });
  });

  it("links the whole folder of a video when asked", async () => {
    const { results } = (await (await post(await editor(), { items: [{ id: "vidAlpha000000001", wholeFolder: true }] })).json()) as { results: Result[] };
    expect(results[0]).toMatchObject({ ok: true, kind: "folder", title: "دوام 23 نوفمبر" });
    expect((results[0] as { url: string }).url).toMatch(/^\/f\/foldParent00000001\?m=[A-Za-z0-9_-]{10}$/);
    const row = await env.DB.prepare("SELECT kind, target_id, title FROM shared_links").first();
    expect(row).toEqual({ kind: "folder", target_id: "foldParent00000001", title: "دوام 23 نوفمبر" });
  });

  it("ignores wholeFolder for a folder link", async () => {
    const { results } = (await (await post(await editor(), { items: [{ id: "foldOther000000001", wholeFolder: true }] })).json()) as { results: Result[] };
    expect(results[0]).toMatchObject({ ok: true, kind: "folder", url: expect.stringMatching(/^\/f\/foldOther000000001\?/) });
  });

  it("gives per-link errors and still makes the good links", async () => {
    const { results } = (await (
      await post(await editor(), {
        items: [{ id: "docPdf00000000001" }, { id: "noShare0000000001" }, { id: "vidOrphan00000001", wholeFolder: true }, { id: "vidAlpha000000001" }],
      })
    ).json()) as { results: Result[] };
    expect(results[0]).toEqual({ ok: false, id: "docPdf00000000001", code: "not_video_or_folder", error: "ليس فيديو أو مجلداً" });
    // Item 3: nobody but the host is told to share with the tool's email; the text is neutral.
    expect(results[1]).toEqual({ ok: false, id: "noShare0000000001", code: "not_shared", error: "تعذّر فتح هذا الرابط. اطلب المساعدة ممن أرسل لك الرابط." })
    expect(results[2]).toMatchObject({ ok: false, id: "vidOrphan00000001", code: "no_folder" });
    expect(results[3]).toMatchObject({ ok: true, kind: "video" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_links").first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("refuses a link to a file that is not from a trusted source", async () => {
    const r = await post(await editor(), { items: [{ id: "vidStranger000001" }] });
    const { results } = (await r.json()) as { results: Result[] };
    expect(results[0]).toEqual({
      ok: false,
      id: "vidStranger000001",
      code: "not_trusted",
      error: "هذا الملف خارج المصادر المعتمدة في هذه الأداة. اطلب من المسؤول إضافة مجلده.",
    });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_links").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("stores the row when there is no message (for history)", async () => {
    await post(await editor(), { items: [{ id: "vidAlpha000000001" }], note: "   " });
    const row = await env.DB.prepare("SELECT note FROM shared_links").first<{ note: string | null }>();
    expect(row).toEqual({ note: null });
  });

  it("makes at most 20 Drive calls per request", async () => {
    // 20 shortcuts need 40 lookups: the first 10 resolve, the rest say to try again.
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `short${String(i).padStart(10, "0")}` }));
    const { results } = (await (await post(await editor(), { items })).json()) as { results: Result[] };
    expect(driveCalls.length).toBeLessThanOrEqual(20);
    expect(results.filter((x) => x.ok)).toHaveLength(10);
    expect(results.slice(10).every((x) => !x.ok && x.code === "too_many")).toBe(true);
  });

  it("looks each Drive ID up once per request", async () => {
    const items = [{ id: "vidAlpha000000001", wholeFolder: true }, { id: "vidBeta0000000001", wholeFolder: true }, { id: "vidAlpha000000001" }];
    const { results } = (await (await post(await editor(), { items })).json()) as { results: Result[] };
    expect(results.every((x) => x.ok)).toBe(true);
    expect(driveCalls.filter((p) => p.endsWith("/foldParent00000001"))).toHaveLength(1);
    expect(driveCalls.filter((p) => p.endsWith("/vidAlpha000000001"))).toHaveLength(1);
  });
});

describe("link history", () => {
  async function make(jar: Jar, id: string, note?: string) {
    const { results } = (await (await post(jar, { items: [{ id }], note })).json()) as { results: Extract<Result, { ok: true }>[] };
    return results[0]!;
  }

  it("lists only the person's own links, newest first", async () => {
    const a = await editor(1);
    const b = await editor(2);
    await make(a, "vidOne00000000001", "أولى");
    await env.DB.prepare("UPDATE shared_links SET created_at = created_at - 100").run();
    const second = await make(a, "foldTwo0000000001");
    await make(b, "vidThree000000001");

    const r = await call("/api/links", { jar: a });
    expect(r.status).toBe(200);
    const { links } = (await r.json()) as { links: Record<string, unknown>[] };
    expect(links.map((l) => l.targetId)).toEqual(["foldTwo0000000001", "vidOne00000000001"]);
    expect(links[0]).toMatchObject({ code: second.code, kind: "folder", title: "مجلد foldTwo0000000001", note: null, url: second.url });
    expect(links[1]).toMatchObject({ note: "أولى", kind: "video" });
    expect(typeof links[0]!.createdAt).toBe("number");
  });

  it("returns at most 50", async () => {
    const a = await editor(3);
    const stmts = Array.from({ length: 55 }, (_, i) =>
      env.DB.prepare("INSERT INTO shared_links (code, kind, target_id, title, note, created_by, created_at) VALUES (?, 'video', 'vidX000000000001', 't', NULL, ?, ?)")
        .bind(`code${String(i).padStart(6, "0")}`, "links-editor-3", 1000 + i),
    );
    await env.DB.batch(stmts);
    const { links } = (await (await call("/api/links", { jar: a })).json()) as { links: { code: string }[] };
    expect(links).toHaveLength(50);
    expect(links[0]!.code).toBe("code000054");
  });

  it("is staff only", async () => {
    expect((await call("/api/links")).status).toBe(401);
    const member = await loginAs({ sub: "links-member2", email: "links-member2@example.com" });
    expect((await call("/api/links", { jar: member })).status).toBe(403);
  });

  it("lets people delete only their own links; the host any", async () => {
    const a = await editor(1);
    const b = await editor(2);
    const mine = await make(a, "vidOne00000000001");
    const theirs = await make(b, "vidTwo00000000001");

    expect((await call(`/api/links/${theirs.code}`, { method: "DELETE", jar: a })).status).toBe(404);
    expect((await call(`/api/links/${mine.code}`, { method: "DELETE", jar: a })).status).toBe(200);
    expect((await call(`/api/links/${mine.code}`, { method: "DELETE", jar: a })).status).toBe(404);
    expect((await call("/api/links/bad", { method: "DELETE", jar: a })).status).toBe(422);
    const member = await loginAs({ sub: "links-member3", email: "links-member3@example.com" });
    expect((await call(`/api/links/${theirs.code}`, { method: "DELETE", jar: member })).status).toBe(403);

    const left = await env.DB.prepare("SELECT code FROM shared_links").all<{ code: string }>();
    expect(left.results.map((x) => x.code)).toEqual([theirs.code]);

    expect((await call(`/api/links/${theirs.code}`, { method: "DELETE", jar: await host() })).status).toBe(200);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_links").first<{ n: number }>();
    expect(n!.n).toBe(0);
  });
});
