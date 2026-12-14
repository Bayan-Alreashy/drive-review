import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { invalidateTrustCaches } from "../src/drive/trust";
import { ORIGIN, call, trustOwner } from "./helpers";

const SHELL = `<!doctype html><html lang="ar"><head><meta charset="utf-8"><title>مراجعة الفيديو</title>
<meta name="description" content="x"><meta property="og:title" content="old"></head><body><div id="app"></div></body></html>`;
const OWNER = "og-owner@example.test";
const owners = [{ emailAddress: OWNER }];
const WHATSAPP = "WhatsApp/2.23.20.0 A";
const BROWSER = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36";

let saKeyJson = "";
let driveCalls: string[] = [];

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
    client_email: "og@test-project.iam.gserviceaccount.com",
    private_key: `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----\n`,
    private_key_id: "kidO",
  });
});

beforeEach(async () => {
  clearDriveTokenCache();
  invalidateTrustCaches();
  driveCalls = [];
  await setSetting(env, SETTING.serviceAccountKey, saKeyJson);
  await setSetting(env, SETTING.companyName, "شركة المحتوى");
  await trustOwner(OWNER); // every fixture below is owned by OWNER: a trusted source
  vi.spyOn(env.ASSETS, "fetch").mockImplementation(async () => new Response(SHELL, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "t", expires_in: 3600 });
    if (url.hostname === "lh3.googleusercontent.com") {
      driveCalls.push(url.href);
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "Content-Type": "image/jpeg" } });
    }
    driveCalls.push(url.pathname);
    if (url.pathname === "/drive/v3/files") {
      return Response.json({
        files: [
          { id: "vidNewest000000001", name: "new.mp4", mimeType: "video/mp4", owners, modifiedTime: "2026-11-30T00:00:00Z", hasThumbnail: true, thumbnailLink: "https://lh3.googleusercontent.com/x=s220" },
          { id: "vidOlder0000000002", name: "old.mp4", mimeType: "video/mp4", owners, modifiedTime: "2026-11-01T00:00:00Z" },
        ],
      });
    }
    const id = decodeURIComponent(url.pathname.split("/").pop()!);
    if (id.startsWith("fold")) return Response.json({ id, name: "دوام 23 نوفمبر", mimeType: "application/vnd.google-apps.folder", owners });
    if (id.startsWith("vidQ")) return Response.json({ id, name: `a "quoted" <b>&`, mimeType: "video/mp4", owners });
    if (id.startsWith("vid")) return Response.json({ id, name: "mp4.1_6", mimeType: "video/mp4", owners, hasThumbnail: true, thumbnailLink: "https://lh3.googleusercontent.com/y=s220" });
    return Response.json({ error: { code: 500, errors: [{ reason: "backendError" }] } }, { status: 500 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

const get = (path: string, ua: string) => call(path, { headers: { "User-Agent": ua } });
const meta = (html: string, prop: string) =>
  new RegExp(`<meta property="${prop}" content="([^"]*)"`).exec(html)?.[1];

describe("link previews", () => {
  it("gives crawlers the video's name and a frame of it", async () => {
    const r = await get("/v/vidPreview00000001?t=12", WHATSAPP);
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(meta(html, "og:title")).toBe("mp4.1_6");
    expect(meta(html, "og:image")).toBe(`${ORIGIN}/api/videos/vidPreview00000001/thumbnail?large=1`);
    expect(meta(html, "og:description")).toBe("مراجعة فيديو · شركة المحتوى");
    expect(html).toContain("<title>mp4.1_6 · مراجعة الفيديو</title>");
    expect(html).not.toContain('content="old"');
  });

  it("describes the link in the instance language the host set (not the visitor's)", async () => {
    await setSetting(env, SETTING.defaultLang, "en");
    const html = await (await get("/v/vidPreview00000001", WHATSAPP)).text();
    expect(meta(html, "og:description")).toBe("Video review · شركة المحتوى");
    expect(html).toContain("<title>mp4.1_6 · Video review</title>");
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTING.defaultLang).run();
  });

  it("gives crawlers the folder's name and its newest video's frame", async () => {
    const html = await (await get("/f/foldPreview0000001", "facebookexternalhit/1.1")).text();
    expect(meta(html, "og:title")).toBe("دوام 23 نوفمبر");
    expect(meta(html, "og:image")).toBe(`${ORIGIN}/api/videos/vidNewest000000001/thumbnail?large=1`);
  });

  it("serves people the plain app shell without asking Drive", async () => {
    const r = await get("/v/vidPreview00000001", BROWSER);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(SHELL);
    expect(driveCalls).toEqual([]);
  });

  it("falls back to the plain shell when Drive fails", async () => {
    const r = await get("/v/errPreview00000001", WHATSAPP);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(SHELL);
  });

  it("escapes names", async () => {
    const html = await (await get("/v/vidQuoted000000001", WHATSAPP)).text();
    expect(meta(html, "og:title")).toBe("a &quot;quoted&quot; &lt;b&gt;&amp;");
    expect(html).not.toContain("<b>&");
  });

  it("serves a larger frame for previews", async () => {
    const r = await call("/api/videos/vidPreview00000001/thumbnail?large=1");
    expect(r.status).toBe(200);
    expect(driveCalls).toContain("https://lh3.googleusercontent.com/y=s800");
    const small = await call("/api/videos/vidPreview00000001/thumbnail");
    expect(small.status).toBe(200);
    expect(driveCalls).toContain("https://lh3.googleusercontent.com/y=s220");
  });

  it("copes with asset responses whose headers cannot be changed", async () => {
    vi.mocked(env.ASSETS.fetch).mockImplementation(async () => {
      const r = Response.redirect("https://review.example.test/elsewhere", 302); // immutable headers
      return r;
    });
    const people = await get("/v/vidPreview00000001", BROWSER);
    expect(people.status).toBe(302);
    expect(people.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("link previews with a message (?m=)", () => {
  async function addLink(code: string, targetId: string, note: string | null, kind = "video") {
    await env.DB.prepare(
      "INSERT OR REPLACE INTO shared_links (code, kind, target_id, title, note, created_by, created_at) VALUES (?, ?, ?, 't', ?, 'og-editor', 1)",
    )
      .bind(code, kind, targetId, note)
      .run();
  }
  const DEFAULT = "مراجعة فيديو · شركة المحتوى";

  it("shows the link's message in place of the default description", async () => {
    await addLink("Msg_code-1", "vidPreview00000001", "النسخة الأولى جاهزة للمراجعة");
    const html = await (await get("/v/vidPreview00000001?m=Msg_code-1", WHATSAPP)).text();
    expect(meta(html, "og:description")).toBe("النسخة الأولى جاهزة للمراجعة");
    expect(meta(html, "og:title")).toBe("mp4.1_6");
    expect(meta(html, "og:url")).toBe(`${ORIGIN}/v/vidPreview00000001?m=Msg_code-1`);
  });

  it("works for folders too", async () => {
    await addLink("Msg_code-2", "foldPreview0000001", "تم تنفيذ التعديلات", "folder");
    const html = await (await get("/f/foldPreview0000001?m=Msg_code-2", WHATSAPP)).text();
    expect(meta(html, "og:description")).toBe("تم تنفيذ التعديلات");
  });

  it("escapes the message", async () => {
    await addLink("Msg_code-3", "vidPreview00000001", `قال "تم" <script>&`);
    const html = await (await get("/v/vidPreview00000001?m=Msg_code-3", WHATSAPP)).text();
    expect(meta(html, "og:description")).toBe("قال &quot;تم&quot; &lt;script&gt;&amp;");
    expect(html).not.toContain("<script>");
  });

  it("trims and cuts the message to 120 characters", async () => {
    await addLink("Msg_code-4", "vidPreview00000001", `  ${"م".repeat(130)}  `);
    const html = await (await get("/v/vidPreview00000001?m=Msg_code-4", WHATSAPP)).text();
    expect(meta(html, "og:description")).toBe("م".repeat(120));
  });

  it("keeps the default when the code is for another file", async () => {
    await addLink("Msg_code-5", "vidSomethingElse01", "رسالة فيديو آخر");
    const html = await (await get("/v/vidPreview00000001?m=Msg_code-5", WHATSAPP)).text();
    expect(meta(html, "og:description")).toBe(DEFAULT);
    expect(meta(html, "og:url")).toBe(`${ORIGIN}/v/vidPreview00000001`);
  });

  it("keeps the default for unknown, malformed or message-less codes", async () => {
    await addLink("Msg_code-6", "vidPreview00000001", null);
    await addLink("Msg_code-7", "vidPreview00000001", "   ");
    for (const m of ["Msg_code-6", "Msg_code-7", "Unknown__0", "short", "Msg_code-1x", "Msg%20code1", "Msg'code-1"]) {
      const html = await (await get(`/v/vidPreview00000001?m=${m}`, WHATSAPP)).text();
      expect(meta(html, "og:description")).toBe(DEFAULT);
    }
  });

  it("serves people the plain shell whatever m holds", async () => {
    await addLink("Msg_code-8", "vidPreview00000001", "رسالة");
    const r = await get("/v/vidPreview00000001?m=Msg_code-8", BROWSER);
    expect(await r.text()).toBe(SHELL);
    expect(driveCalls).toEqual([]);
  });
});
