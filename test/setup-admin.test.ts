import { env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { b64urlDecode } from "../src/core/crypto";
import { getSetting, invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { aiCheck, silentWav, WHISPER_MODEL } from "../src/admin/ai-check";
import { call, configureOAuth, loginAs, type Jar } from "./helpers";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SA_EMAIL = "drive-reader@my-project-123.iam.gserviceaccount.com";
const CLIENT_SECRET = "secret_value_0123456789";

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

function toPem(der: ArrayBuffer): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

async function makeKeyPair() {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pem = toPem((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  return { pem, publicKey: pair.publicKey };
}

let good: { pem: string; publicKey: CryptoKey };
let other: { pem: string; publicKey: CryptoKey };
let host: Jar;
let editor: Jar;
let member: Jar;
let anon: Jar;

function keyFile(pem: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "service_account",
    project_id: "my-project-123",
    private_key_id: "abc123def456",
    private_key: pem,
    client_email: SA_EMAIL,
    client_id: "1234567890",
    auth_uri: "https://accounts.google.com/o/oauth2/auth",
    token_uri: TOKEN_URL,
    ...extra,
  });
}

/** Google's token endpoint: accepts JWTs signed by the "good" key only. */
function mockGoogle() {
  const realFetch = globalThis.fetch;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== TOKEN_URL) return realFetch(input, init);
    const body = new URLSearchParams(String(init?.body));
    expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, p, s] = body.get("assertion")!.split(".");
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      good.publicKey,
      b64urlDecode(s!),
      new TextEncoder().encode(`${h}.${p}`),
    );
    if (!ok) return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ access_token: "ya29.test-token", expires_in: 3600 });
  });
}

const post = (path: string, jar: Jar, body?: unknown) =>
  call(path, { method: "POST", jar, body: body === undefined ? undefined : JSON.stringify(body) });

beforeAll(async () => {
  good = await makeKeyPair();
  other = await makeKeyPair();
  await configureOAuth();
  host = await loginAs({ sub: "host-sub-1", email: "Host@Example.com", role: "host" });
  editor = await loginAs({ sub: "editor-sub-1", email: "editor@example.com", role: "editor" });
  member = await loginAs({ sub: "member-sub-1", email: "member@example.com" });
  anon = new Map();
});

describe("POST /api/setup/service-account", () => {
  it("rejects bad JSON, wrong type, wrong email and bad PEM with bad_key", async () => {
    const spy = mockGoogle();
    const cases = [
      "{not json",
      "[1,2]",
      keyFile(good.pem, { type: "authorized_user" }),
      keyFile(good.pem, { client_email: "someone@example.com" }),
      keyFile(good.pem, { client_email: "x@evil.iam.gserviceaccount.com.evil.example" }),
      keyFile("not a pem"),
      keyFile(good.pem, { token_uri: "https://evil.example/token" }),
    ];
    for (const keyJson of cases) {
      const r = await post("/api/setup/service-account", host, { keyJson });
      expect(r.status, keyJson.slice(0, 40)).toBe(422);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("bad_key");
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("requires keyJson and limits its size", async () => {
    const r1 = await post("/api/setup/service-account", host, {});
    expect(r1.status).toBe(422);
    const r2 = await post("/api/setup/service-account", host, { keyJson: keyFile(good.pem, { pad: "x".repeat(11_000) }) });
    expect(r2.status).toBe(413);
  });

  it("rejects a well-formed key that Google does not accept", async () => {
    const spy = mockGoogle();
    const r = await post("/api/setup/service-account", host, { keyJson: keyFile(other.pem) });
    expect(r.status).toBe(422);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("bad_key");
    expect(spy).toHaveBeenCalled();
    expect(await getSetting(env, SETTING.serviceAccountKey)).toBeNull();
  });

  it("saves a working key encrypted, with only the needed fields, and returns only the email", async () => {
    mockGoogle();
    const r = await post("/api/setup/service-account", host, { keyJson: keyFile(good.pem) });
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ email: SA_EMAIL });
    expect(text).not.toContain("PRIVATE KEY");

    const row = await env.DB.prepare("SELECT value, encrypted FROM settings WHERE key = ?")
      .bind(SETTING.serviceAccountKey)
      .first<{ value: string; encrypted: number }>();
    expect(row!.encrypted).toBe(1);
    expect(row!.value).not.toContain("PRIVATE KEY");
    expect(row!.value).not.toContain(SA_EMAIL);
    const stored = JSON.parse((await getSetting(env, SETTING.serviceAccountKey))!);
    expect(Object.keys(stored).sort()).toEqual(["client_email", "private_key", "private_key_id", "token_uri", "type"]);
    expect(stored.private_key).toBe(good.pem);
    expect(await getSetting(env, SETTING.serviceAccountEmail)).toBe(SA_EMAIL);
    clearDriveTokenCache();
  });

  it("is host only", async () => {
    for (const jar of [editor, member]) {
      expect((await post("/api/setup/service-account", jar, { keyJson: keyFile(good.pem) })).status).toBe(403);
    }
    expect((await post("/api/setup/service-account", anon, { keyJson: keyFile(good.pem) })).status).toBe(401);
  });

  it("is not allowed with only a setup grant", async () => {
    const jar: Jar = new Map();
    // A host exists here, so the original code is used up; a rotated code
    // (recovery) gives a grant, and that grant still cannot reach host steps.
    expect((await post("/api/setup/verify", jar, { token: env.SETUP_TOKEN })).status).toBe(410);
    const original = env.SETUP_TOKEN;
    env.SETUP_TOKEN = "rotated-for-setup-admin-test-01";
    try {
      expect((await post("/api/setup/verify", jar, { token: env.SETUP_TOKEN })).status).toBe(200);
    } finally {
      env.SETUP_TOKEN = original;
    }
    expect((await post("/api/setup/service-account", jar, { keyJson: keyFile(good.pem) })).status).toBe(401);
    expect((await post("/api/setup/company", jar, { name: "x" })).status).toBe(401);
  });
});

describe("company name and finish", () => {
  it("validates the company name", async () => {
    for (const name of ["", "   ", "x".repeat(81), 5, "a\u0000b", "a‮b"]) {
      expect((await post("/api/setup/company", host, { name })).status).toBe(422);
    }
    expect((await post("/api/setup/company", editor, { name: "Acme" })).status).toBe(403);
  });

  it("finish does not need a company name (it is optional)", async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTING.companyName).run();
    invalidateSettingsCache();
    expect((await post("/api/setup/finish", member)).status).toBe(403);
    const r = await post("/api/setup/finish", host);
    expect(r.status).toBe(200);
    expect(await getSetting(env, SETTING.setupComplete)).toBe("1");
    const status = (await (await call("/api/setup/status")).json()) as { steps: Record<string, boolean> };
    expect(status.steps.companyName).toBe(false);
    // Back to an unfinished setup for the next tests.
    await setSetting(env, SETTING.setupComplete, "0");
    invalidateSettingsCache();
  });

  it("saves a trimmed name, then finish sets setup_complete", async () => {
    const r = await post("/api/setup/company", host, { name: "  شركة النور للإنتاج  " });
    expect(r.status).toBe(200);
    expect(await getSetting(env, SETTING.companyName)).toBe("شركة النور للإنتاج");
    const f = await post("/api/setup/finish", host);
    expect(f.status).toBe(200);
    expect(await getSetting(env, SETTING.setupComplete)).toBe("1");
    const status = (await (await call("/api/setup/status")).json()) as { complete: boolean; steps: Record<string, boolean> };
    expect(status.complete).toBe(true);
    expect(status.steps).toEqual({ oauth: true, host: true, serviceAccount: true, companyName: true });
  });

  it("finish also requires the OAuth credentials", async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTING.oauthClientSecret).run();
    invalidateSettingsCache();
    const r = await post("/api/setup/finish", host);
    expect(((await r.json()) as { error: { missing: string[] } }).error.missing).toEqual(["oauth"]);
    await configureOAuth();
  });

  it("the first finish sets the instance language from the host's setup language, later ones do not", async () => {
    await setSetting(env, SETTING.setupComplete, "0");
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTING.defaultLang).run();
    invalidateSettingsCache();
    try {
      expect((await post("/api/setup/finish", host, { lang: "en" })).status).toBe(200);
      expect(await getSetting(env, SETTING.defaultLang)).toBe("en");
      // Setup is complete now: the admin page owns the setting.
      expect((await post("/api/setup/finish", host, { lang: "ar" })).status).toBe(200);
      expect(await getSetting(env, SETTING.defaultLang)).toBe("en");
    } finally {
      await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTING.defaultLang).run();
      invalidateSettingsCache();
    }
  });

  it("finish ignores a missing or unknown language", async () => {
    for (const body of [undefined, { lang: "fr" }, { lang: 1 }]) {
      await setSetting(env, SETTING.setupComplete, "0");
      invalidateSettingsCache();
      expect((await post("/api/setup/finish", host, body)).status).toBe(200);
      expect(await getSetting(env, SETTING.defaultLang)).toBe("ar");
    }
  });
});

describe("GET/PATCH /api/admin/settings", () => {
  it("returns the settings view without secrets", async () => {
    const r = await call("/api/admin/settings", { jar: host });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      companyName: "شركة النور للإنتاج",
      serviceAccountEmail: SA_EMAIL,
      oauthClientIdSet: true,
      transcriptionEnabled: true,
      autoDeleteEnabled: false,
      autoDeleteDays: 30,
      editors: ["editor@example.com"],
      notesVisibility: "editors",
      guestNameRequired: true,
      defaultLang: "ar",
      showCompanyName: true,
    });
  });

  it("updates valid fields", async () => {
    const r = await call("/api/admin/settings", {
      method: "PATCH",
      jar: host,
      body: JSON.stringify({ transcriptionEnabled: false, autoDeleteEnabled: true, autoDeleteDays: 60, companyName: " Acme " }),
    });
    expect(r.status).toBe(200);
    const v = (await r.json()) as Record<string, unknown>;
    expect(v).toMatchObject({ transcriptionEnabled: false, autoDeleteEnabled: true, autoDeleteDays: 60, companyName: "Acme" });
    expect(await getSetting(env, SETTING.autoDeleteDays)).toBe("60");
    expect(await getSetting(env, SETTING.transcriptionEnabled)).toBe("0");
    const cfg = (await (await call("/api/config")).json()) as { companyName: string; transcriptionEnabled: boolean };
    expect(cfg).toMatchObject({ companyName: "Acme", transcriptionEnabled: false });
  });

  it("shows or hides the company name in the header (shown by default)", async () => {
    const cfg = async () => (await (await call("/api/config")).json()) as { companyName: string; showCompanyName: boolean };
    expect((await cfg()).showCompanyName).toBe(true);
    const r = await call("/api/admin/settings", { method: "PATCH", jar: host, body: JSON.stringify({ showCompanyName: false }) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as Record<string, unknown>).showCompanyName).toBe(false);
    expect((await cfg()).showCompanyName).toBe(false);
    expect((await call("/api/admin/settings", { method: "PATCH", jar: host, body: JSON.stringify({ showCompanyName: "no" }) })).status).toBe(422);
    await call("/api/admin/settings", { method: "PATCH", jar: host, body: JSON.stringify({ showCompanyName: true }) });
    expect((await cfg()).showCompanyName).toBe(true);
  });

  it("rejects invalid values and changes nothing", async () => {
    const bad = [
      {},
      { autoDeleteDays: 45 },
      { autoDeleteDays: "30" },
      { transcriptionEnabled: "yes" },
      { autoDeleteEnabled: 1 },
      { companyName: "" },
      { serviceAccountEmail: "x@y.iam.gserviceaccount.com" },
      { transcriptionEnabled: true, autoDeleteDays: 7 },
    ];
    for (const b of bad) {
      const r = await call("/api/admin/settings", { method: "PATCH", jar: host, body: JSON.stringify(b) });
      expect(r.status, JSON.stringify(b)).toBe(422);
    }
    expect(await getSetting(env, SETTING.transcriptionEnabled)).toBe("0");
    expect((await call("/api/admin/settings", { method: "PATCH", jar: host, body: "not json" })).status).toBe(422);
  });
});

describe("editors", () => {
  it("adds an editor (lower-cased) and the role takes effect", async () => {
    const r = await post("/api/admin/editors", host, { email: "  New.Editor@Example.COM " });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { editors: string[] }).editors).toEqual(["editor@example.com", "new.editor@example.com"]);
    const jar = await loginAs({ sub: "new-editor-sub", email: "new.editor@example.com" });
    const me = (await (await call("/api/me", { jar })).json()) as { user: { role: string } };
    expect(me.user.role).toBe("editor");
    // Adding again is harmless.
    const again = await post("/api/admin/editors", host, { email: "new.editor@example.com" });
    expect(((await again.json()) as { editors: string[] }).editors).toHaveLength(2);
  });

  it("rejects invalid emails and the host's own email", async () => {
    for (const email of ["", "nope", "a@b", "x".repeat(250) + "@example.com", 42, "a b@example.com"]) {
      expect((await post("/api/admin/editors", host, { email })).status, String(email)).toBe(422);
    }
    expect((await post("/api/admin/editors", host, { email: "HOST@example.com" })).status).toBe(422);
  });

  it("removes an editor and the role is gone", async () => {
    const r = await call(`/api/admin/editors/${encodeURIComponent("new.editor@example.com")}`, { method: "DELETE", jar: host });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { editors: string[] }).editors).toEqual(["editor@example.com"]);
    const jar = await loginAs({ sub: "new-editor-sub", email: "new.editor@example.com" });
    const me = (await (await call("/api/me", { jar })).json()) as { user: { role: string } };
    expect(me.user.role).toBe("member");
  });

  it("cannot remove the host through the editors endpoint", async () => {
    await call(`/api/admin/editors/${encodeURIComponent("host@example.com")}`, { method: "DELETE", jar: host });
    const me = (await (await call("/api/me", { jar: host })).json()) as { user: { role: string } };
    expect(me.user.role).toBe("host");
  });

  it("caps the editor list at 100", async () => {
    const t = Math.floor(Date.now() / 1000);
    const stmts = [];
    for (let i = 0; i < 99; i++) {
      stmts.push(
        env.DB.prepare("INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES (?, 'editor', NULL, ?)").bind(
          `bulk${i}@example.com`,
          t,
        ),
      );
    }
    await env.DB.batch(stmts);
    const r = await post("/api/admin/editors", host, { email: "one-too-many@example.com" });
    expect(r.status).toBe(422);
    await env.DB.prepare("DELETE FROM hosts_editors WHERE email LIKE 'bulk%'").run();
  });
});

describe("AI check", () => {
  it("builds a valid 1 s 16 kHz WAV", () => {
    const wav = silentWav();
    expect(wav.length).toBe(44 + 32_000);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16_000);
  });

  it("calls Whisper and reports ok / failure", async () => {
    const run = vi.fn().mockResolvedValueOnce({ text: "" }).mockRejectedValueOnce(new Error("model unavailable"));
    const fakeEnv = { ...env, AI: { run } } as unknown as typeof env;
    expect(await aiCheck.run(fakeEnv)).toEqual({ ok: true });
    expect(run.mock.calls[0]![0]).toBe(WHISPER_MODEL);
    expect(typeof run.mock.calls[0]![1].audio).toBe("string");
    expect(await aiCheck.run(fakeEnv)).toEqual({ ok: false, error: "model unavailable" });
  });

  it("endpoint returns the mocked result", async () => {
    vi.spyOn(aiCheck, "run").mockResolvedValueOnce({ ok: true });
    const r1 = await post("/api/admin/ai-check", host);
    expect(await r1.json()).toEqual({ ok: true });
    vi.spyOn(aiCheck, "run").mockResolvedValueOnce({ ok: false, error: "boom" });
    const r2 = await post("/api/admin/ai-check", host);
    expect(await r2.json()).toEqual({ ok: false, error: "boom" });
  });
});

describe("access control and secrets", () => {
  const endpoints: [string, string, unknown?][] = [
    ["GET", "/api/admin/settings"],
    ["PATCH", "/api/admin/settings", { transcriptionEnabled: true }],
    ["POST", "/api/admin/editors", { email: "z@example.com" }],
    ["DELETE", "/api/admin/editors/editor%40example.com"],
    ["POST", "/api/admin/ai-check"],
    ["POST", "/api/setup/service-account", { keyJson: "{}" }],
    ["POST", "/api/setup/company", { name: "X" }],
    ["POST", "/api/setup/finish"],
  ];

  it("non-hosts get 403, anonymous gets 401", async () => {
    const spy = vi.spyOn(aiCheck, "run");
    for (const [method, path, body] of endpoints) {
      const init = { method, body: body === undefined ? undefined : JSON.stringify(body) };
      expect((await call(path, { ...init, jar: editor })).status, `${method} ${path}`).toBe(403);
      expect((await call(path, { ...init, jar: member })).status, `${method} ${path}`).toBe(403);
      expect((await call(path, { ...init, jar: anon })).status, `${method} ${path}`).toBe(401);
    }
    expect(spy).not.toHaveBeenCalled();
    const editors = (await (await call("/api/admin/settings", { jar: host })).json()) as { editors: string[] };
    expect(editors.editors).toEqual(["editor@example.com"]);
  });

  it("no endpoint returns the private key or the client secret", async () => {
    await setSetting(env, SETTING.oauthClientSecret, CLIENT_SECRET);
    mockGoogle();
    vi.spyOn(aiCheck, "run").mockResolvedValue({ ok: true });
    const pemBody = good.pem.split("\n")[1]!;
    const responses = [
      await call("/api/admin/settings", { jar: host }),
      await call("/api/admin/settings", { method: "PATCH", jar: host, body: JSON.stringify({ transcriptionEnabled: true }) }),
      await call("/api/config", { jar: host }),
      await call("/api/setup/status", { jar: host }),
      await call("/api/me", { jar: host }),
      await post("/api/setup/service-account", host, { keyJson: keyFile(good.pem) }),
      await post("/api/setup/company", host, { name: "Acme" }),
      await post("/api/setup/finish", host),
      await post("/api/admin/editors", host, { email: "q@example.com" }),
      await call("/api/admin/editors/q%40example.com", { method: "DELETE", jar: host }),
      await post("/api/admin/ai-check", host),
    ];
    for (const r of responses) {
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).not.toContain(pemBody);
      expect(text).not.toContain("PRIVATE KEY");
      expect(text).not.toContain(CLIENT_SECRET);
      expect(text).not.toContain("private_key");
    }
  });
});

describe("notes visibility settings and folder assignments", () => {
  const FOLDER = "foldAdminAAAAAAAAAAAAAAAA";
  // Earlier tests in this file use up the host's admin write budget (60 per 10 min).
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM rate_limits").run();
  });
  function mockDriveFolders() {
    clearDriveTokenCache();
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.href === TOKEN_URL) return Response.json({ access_token: "ya29.t", expires_in: 3600 });
      const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (url.origin === "https://www.googleapis.com" && m) {
        const id = decodeURIComponent(m[1]!);
        if (id.startsWith("fold")) return Response.json({ id, name: "مونتاج نوفمبر", mimeType: "application/vnd.google-apps.folder" });
        if (id.startsWith("shortcut")) {
          return Response.json({
            id,
            name: "اختصار",
            mimeType: "application/vnd.google-apps.shortcut",
            shortcutDetails: { targetId: FOLDER, targetMimeType: "application/vnd.google-apps.folder" },
          });
        }
        if (id.startsWith("vid")) return Response.json({ id, name: "a.mp4", mimeType: "video/mp4" });
        return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
      }
      throw new Error(`Unexpected fetch ${url.href}`);
    });
  }
  const patchSettings = (b: unknown) => call("/api/admin/settings", { method: "PATCH", jar: host, body: JSON.stringify(b) });

  it("reads and writes the visibility mode and the guest-name switch", async () => {
    let v = (await (await call("/api/admin/settings", { jar: host })).json()) as Record<string, unknown>;
    expect(v).toMatchObject({ notesVisibility: "editors", guestNameRequired: true });
    const r = await patchSettings({ notesVisibility: "folder", guestNameRequired: false });
    expect(r.status).toBe(200);
    v = (await r.json()) as Record<string, unknown>;
    expect(v).toMatchObject({ notesVisibility: "folder", guestNameRequired: false });
    expect((await patchSettings({ notesVisibility: "everyone" })).status).toBe(422);
    expect((await patchSettings({ guestNameRequired: "yes" })).status).toBe(422);
    await patchSettings({ notesVisibility: "editors", guestNameRequired: true });
  });

  it("the Drive-file-owner mode is gone: refused on write, a stored one reads as all editors", async () => {
    expect((await patchSettings({ notesVisibility: "owner" })).status).toBe(422);
    await setSetting(env, SETTING.notesVisibility, "owner");
    invalidateSettingsCache();
    const v = (await (await call("/api/admin/settings", { jar: host })).json()) as Record<string, unknown>;
    expect(v.notesVisibility).toBe("editors");
    await setSetting(env, SETTING.notesVisibility, "editors");
  });

  it("migration 0010 moves installs that used the owner mode to all editors", async () => {
    const mig = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find((m) => m.name.startsWith("0010_"));
    expect(mig).toBeDefined();
    for (const [before, after] of [["owner", "editors"], ["folder", "folder"], ["editors", "editors"]]) {
      await env.DB.prepare("INSERT INTO settings (key, value, encrypted, updated_at) VALUES ('notes_visibility', ?, 0, 0) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(before).run();
      for (const q of mig!.queries) await env.DB.prepare(q).run();
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'notes_visibility'").first<{ value: string }>();
      expect(row!.value, before).toBe(after);
    }
    invalidateSettingsCache();
  });

  it("assigns editors to folders by link, lists and removes them", async () => {
    await setSetting(env, SETTING.serviceAccountKey, keyFile(good.pem));
    mockDriveFolders();
    const add = await post("/api/admin/folder-editors", host, {
      folderUrl: `https://drive.google.com/drive/folders/${FOLDER}?usp=sharing`,
      email: "Editor@Example.com",
    });
    expect(add.status).toBe(200);
    expect(await add.json()).toEqual({ assignments: [{ folderId: FOLDER, folderName: "مونتاج نوفمبر", email: "editor@example.com" }] });
    // Adding twice keeps one row.
    await post("/api/admin/folder-editors", host, { folderUrl: FOLDER, email: "editor@example.com" });
    const list = (await (await call("/api/admin/folder-editors", { jar: host })).json()) as { assignments: unknown[] };
    expect(list.assignments.length).toBe(1);

    const notEditor = await post("/api/admin/folder-editors", host, { folderUrl: FOLDER, email: "member@example.com" });
    expect(notEditor.status).toBe(422);
    expect(((await notEditor.json()) as { error: { code: string } }).error.code).toBe("not_editor");
    expect((await post("/api/admin/folder-editors", host, { folderUrl: "vidNotAFolder000001", email: "editor@example.com" })).status).toBe(422);
    expect((await post("/api/admin/folder-editors", host, { folderUrl: "no link here", email: "editor@example.com" })).status).toBe(422);

    const del = await call(`/api/admin/folder-editors/${FOLDER}/${encodeURIComponent("editor@example.com")}`, { method: "DELETE", jar: host });
    expect(await del.json()).toEqual({ assignments: [] });
  });

  it("removing an editor removes their folder assignments", async () => {
    await env.DB.prepare("INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES ('gone@example.com', 'editor', NULL, 0)").run();
    await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, 'gone@example.com', 'x', 0)").bind(FOLDER).run();
    await call(`/api/admin/editors/${encodeURIComponent("gone@example.com")}`, { method: "DELETE", jar: host });
    expect(await env.DB.prepare("SELECT 1 FROM folder_editors WHERE email = 'gone@example.com'").first()).toBeNull();
  });

  it("only the host manages folder assignments", async () => {
    for (const jar of [editor, member, anon]) {
      expect((await call("/api/admin/folder-editors", { jar })).status).not.toBe(200);
      expect((await post("/api/admin/folder-editors", jar, { folderUrl: FOLDER, email: "editor@example.com" })).status).not.toBe(200);
    }
  });

  it("stores the real folder when the link is a shortcut to it (review I5)", async () => {
    await setSetting(env, SETTING.serviceAccountKey, keyFile(good.pem));
    mockDriveFolders();
    const r = await post("/api/admin/folder-editors", host, { folderUrl: "shortcutToFolder000001", email: "editor@example.com" });
    expect(r.status).toBe(200);
    const { assignments } = (await r.json()) as { assignments: { folderId: string }[] };
    expect(assignments.map((a) => a.folderId)).toContain(FOLDER);
    expect(assignments.map((a) => a.folderId)).not.toContain("shortcutToFolder000001");
    await call(`/api/admin/folder-editors/${FOLDER}/${encodeURIComponent("editor@example.com")}`, { method: "DELETE", jar: host });
  });
});
