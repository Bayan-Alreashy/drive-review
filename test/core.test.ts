import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptString, encryptString } from "../src/core/crypto";
import { getSetting, setSetting, SETTING, invalidateSettingsCache } from "../src/core/settings";
import { safeReturnTo } from "../src/core/http";
import { call, signIn, configureOAuth, fakeIdToken, loginAs, ORIGIN, CLIENT_ID, type Jar } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

describe("crypto & settings", () => {
  it("round-trips AES-GCM and rejects ciphertext moved to another setting", async () => {
    const ct = await encryptString(env.ENCRYPTION_KEY, "hello", "a");
    expect(await decryptString(env.ENCRYPTION_KEY, ct, "a")).toBe("hello");
    await expect(decryptString(env.ENCRYPTION_KEY, ct, "b")).rejects.toThrow();
  });

  it("stores secret settings encrypted at rest", async () => {
    await setSetting(env, SETTING.oauthClientSecret, "top-secret-value-123");
    const row = await env.DB.prepare("SELECT value, encrypted FROM settings WHERE key = ?")
      .bind(SETTING.oauthClientSecret)
      .first<{ value: string; encrypted: number }>();
    expect(row!.encrypted).toBe(1);
    expect(row!.value).not.toContain("top-secret");
    expect(await getSetting(env, SETTING.oauthClientSecret)).toBe("top-secret-value-123");
  });

  it("returns defaults for unset settings", async () => {
    expect(await getSetting(env, SETTING.autoDeleteDays)).toBe("30");
  });
});

describe("http helpers", () => {
  it("only allows same-site relative return paths", () => {
    expect(safeReturnTo("/v/abc?t=3")).toBe("/v/abc?t=3");
    expect(safeReturnTo("//evil.example")).toBe("/");
    expect(safeReturnTo("https://evil.example")).toBe("/");
    expect(safeReturnTo("/\\evil")).toBe("/");
    expect(safeReturnTo("/<script>")).toBe("/");
  });

  it("blocks cross-site and header-less writes", async () => {
    const a = await call("/api/setup/verify", { method: "POST", body: "{}", headers: { Origin: "https://evil.example" } });
    expect(a.status).toBe(403);
    const b = await call("/api/setup/verify", { method: "POST", body: "{}", headers: { "X-Requested-With": "x" } });
    expect(b.status).toBe(403);
  });

  it("sets security headers and JSON 404 for unknown API paths", async () => {
    const r = await call("/api/nope");
    expect(r.status).toBe(404);
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await r.json()).toEqual({ error: { code: "not_found", message: "No such endpoint" } });
  });
});

describe("setup bootstrap and sign-in", () => {
  it("rejects a wrong setup token", async () => {
    const r = await call("/api/setup/verify", { method: "POST", body: JSON.stringify({ token: "nope" }) });
    expect(r.status).toBe(403);
  });

  it("refuses OAuth credentials without a setup grant", async () => {
    const r = await call("/api/setup/oauth", {
      method: "POST",
      body: JSON.stringify({ clientId: CLIENT_ID, clientSecret: "secret_value_0123456789" }),
    });
    expect(r.status).toBe(403);
  });

  it("login is unavailable before OAuth is configured", async () => {
    const r = await call("/auth/login");
    expect(r.status).toBe(503);
  });

  it("full flow: token -> OAuth creds -> first sign-in becomes host -> session persists", async () => {
    const jar: Jar = new Map();
    const v = await call("/api/setup/verify", { method: "POST", body: JSON.stringify({ token: env.SETUP_TOKEN }), jar });
    expect(v.status).toBe(200);
    expect(jar.has("__Host-setup")).toBe(true);

    const bad = await call("/api/setup/oauth", {
      method: "POST",
      body: JSON.stringify({ clientId: "nope", clientSecret: "x" }),
      jar,
    });
    expect(bad.status).toBe(422);
    const ok = await call("/api/setup/oauth", {
      method: "POST",
      body: JSON.stringify({ clientId: CLIENT_ID, clientSecret: "secret_value_0123456789" }),
      jar,
    });
    expect(ok.status).toBe(200);

    const status = await (await call("/api/setup/status", { jar })).json<{ steps: Record<string, boolean>; redirectUri: string }>();
    expect(status.steps.oauth).toBe(true);
    expect(status.steps.host).toBe(false);
    expect(status.redirectUri).toBe(`${ORIGIN}/auth/callback`);

    const cb = await signIn(jar, { sub: "sub-host", email: "Host@Example.com", name: "Host" }, "/v/abc");
    expect(cb.status).toBe(302);
    expect(cb.headers.get("Location")).toBe("/v/abc");
    expect(jar.has("__Host-sid")).toBe(true);

    const me = await (await call("/api/me", { jar })).json<{ user: { role: string; email: string } }>();
    expect(me.user.role).toBe("host");
    expect(me.user.email).toBe("host@example.com");

    // A second person signing in (even with a setup grant) is only a member.
    const jar2: Jar = new Map();
    await call("/api/setup/verify", { method: "POST", body: JSON.stringify({ token: env.SETUP_TOKEN }), jar: jar2 });
    await signIn(jar2, { sub: "sub-2", email: "two@example.com", name: "Two" });
    const me2 = await (await call("/api/me", { jar: jar2 })).json<{ user: { role: string } }>();
    expect(me2.user.role).toBe("member");

    // Logout removes the session.
    const lo = await call("/auth/logout", { method: "POST", jar });
    expect(lo.status).toBe(200);
    const me3 = await (await call("/api/me", { jar })).json<{ user: unknown }>();
    expect(me3.user).toBeNull();
  });

  it("rejects a callback whose state does not match the cookie", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    await call("/auth/login", { jar });
    const r = await call("/auth/callback?state=forged&code=abc", { jar });
    expect(r.headers.get("Location")).toBe("/?login_error=state");
  });

  it("rejects an ID token for another client", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    const login = await call("/auth/login", { jar });
    const state = new URL(login.headers.get("Location")!).searchParams.get("state")!;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        id_token: fakeIdToken({
          iss: "https://accounts.google.com",
          aud: "other-client",
          sub: "x",
          email: "x@example.com",
          email_verified: true,
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      }),
    );
    const r = await call(`/auth/callback?state=${state}&code=abc`, { jar });
    expect(r.headers.get("Location")).toBe("/?login_error=id_token");
    expect(jar.has("__Host-sid")).toBe(false);
  });

  it("editors are recognised by verified email", async () => {
    await configureOAuth();
    await env.DB.prepare("INSERT INTO hosts_editors (email, role, added_at) VALUES ('ed@example.com', 'editor', 0)").run();
    const jar: Jar = new Map();
    await signIn(jar, { sub: "sub-ed", email: "ED@example.com", name: "Ed" });
    const me = await (await call("/api/me", { jar })).json<{ user: { role: string } }>();
    expect(me.user.role).toBe("editor");
  });
});

describe("test helpers", () => {
  it("loginAs creates a working session with the given role", async () => {
    const jar = await loginAs({ sub: "h1", email: "h@example.com", role: "host" });
    const me = await (await call("/api/me", { jar })).json<{ user: { role: string } }>();
    expect(me.user.role).toBe("host");
  });
});
