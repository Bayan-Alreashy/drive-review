import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { call, configureOAuth, loginAs, signIn, type Jar } from "./helpers";
import { hit } from "../src/core/ratelimit";
import { invalidateSettingsCache } from "../src/core/settings";

const ORIGINAL_TOKEN = env.SETUP_TOKEN;

afterEach(() => {
  env.SETUP_TOKEN = ORIGINAL_TOKEN;
  invalidateSettingsCache();
});

async function verify(jar: Jar, token = env.SETUP_TOKEN) {
  return call("/api/setup/verify", { method: "POST", body: JSON.stringify({ token }), jar });
}

describe("security fixes: setup code, sign-in, roles, rate limit", () => {
  it("setup code is single-use once a host exists; a rotated code works once and voids old grants", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    expect((await verify(jar)).status).toBe(200);
    await signIn(jar, { sub: "sec-host", email: "sechost@example.com", name: "Host" });
    const me = await (await call("/api/me", { jar })).json<{ user: { role: string } }>();
    expect(me.user.role).toBe("host");

    // Same code again, from anyone: refused.
    const again = await verify(new Map());
    expect(again.status).toBe(410);
    expect((await again.json<{ error: { code: string } }>()).error.code).toBe("setup_code_used");

    // Rotate: the new code works once (recovery), then is used up.
    env.SETUP_TOKEN = "rotated-setup-token-0123456789";
    const rec: Jar = new Map();
    expect((await verify(rec)).status).toBe(200);
    expect((await verify(new Map())).status).toBe(410);
    // The recovery grant may replace sign-in credentials...
    const ok = await call("/api/setup/oauth", {
      method: "POST",
      body: JSON.stringify({ clientId: "123456789-abcdefghijklmnop.apps.googleusercontent.com", clientSecret: "secret_value_0123456789" }),
      jar: rec,
    });
    expect(ok.status).toBe(200);
    // ...until the code is rotated again, which voids that grant.
    env.SETUP_TOKEN = "rotated-again-token-0123456789";
    const voided = await call("/api/setup/oauth", {
      method: "POST",
      body: JSON.stringify({ clientId: "123456789-abcdefghijklmnop.apps.googleusercontent.com", clientSecret: "secret_value_0123456789" }),
      jar: rec,
    });
    expect(voided.status).toBe(403);
  });

  it("anonymous /setup/oauth is refused before any rate-limit write", async () => {
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket LIKE 'setup-oauth:%'").first<{ n: number }>();
    const r = await call("/api/setup/oauth", { method: "POST", body: "{}" });
    expect(r.status).toBe(403);
    const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket LIKE 'setup-oauth:%'").first<{ n: number }>();
    expect(after!.n).toBe(before!.n);
  });

  it("rejects a tampered or missing pending-sign-in cookie", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    const login = await call("/auth/login", { jar });
    const state = new URL(login.headers.get("Location")!).searchParams.get("state")!;
    const sealed = jar.get("__Host-oauth")!;
    expect(sealed).toBeTruthy();
    expect(decodeURIComponent(sealed)).not.toContain(state); // encrypted, not readable

    jar.set("__Host-oauth", sealed.slice(0, -4) + "AAAA");
    const tampered = await call(`/auth/callback?state=${state}&code=abc`, { jar });
    expect(tampered.headers.get("Location")).toBe("/?login_error=state");

    const none = await call(`/auth/callback?state=${state}&code=abc`, { jar: new Map() });
    expect(none.headers.get("Location")).toBe("/?login_error=state");
  });

  it("a new sign-in replaces the browser's previous session", async () => {
    await configureOAuth();
    const jar = await loginAs({ sub: "sec-swap", email: "swap@example.com" });
    const oldToken = jar.get("__Host-sid")!;
    await signIn(jar, { sub: "sec-swap", email: "swap@example.com", name: "Swap" });
    expect(jar.get("__Host-sid")).not.toBe(oldToken);
    const stale = await (await call("/api/me", { jar: new Map([["__Host-sid", oldToken]]) })).json<{ user: unknown }>();
    expect(stale.user).toBeNull();
  });

  it("an editor is bound to the first Google account that signs in with that email", async () => {
    await configureOAuth();
    await env.DB.prepare("INSERT INTO hosts_editors (email, role, added_at) VALUES ('bound@example.com', 'editor', 0)").run();
    const a: Jar = new Map();
    await signIn(a, { sub: "sec-ed-a", email: "bound@example.com", name: "A" });
    expect((await (await call("/api/me", { jar: a })).json<{ user: { role: string } }>()).user.role).toBe("editor");

    // Another Google account that also claims this verified email is only a member.
    const b: Jar = new Map();
    await signIn(b, { sub: "sec-ed-b", email: "bound@example.com", name: "B" });
    expect((await (await call("/api/me", { jar: b })).json<{ user: { role: string } }>()).user.role).toBe("member");
  });

  it("rate limiter stops writing once over the limit", async () => {
    for (let i = 0; i < 3; i++) expect(await hit(env, "sec-test", 3, 3600)).toBe(true);
    for (let i = 0; i < 5; i++) expect(await hit(env, "sec-test", 3, 3600)).toBe(false);
    const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket LIKE 'sec-test:%'").first<{ count: number }>();
    expect(row!.count).toBe(3);
  });

  it("refuses oversized JSON bodies", async () => {
    const r = await call("/api/setup/verify", { method: "POST", body: JSON.stringify({ token: "x".repeat(40_000) }) });
    expect(r.status).toBe(403); // body ignored -> no token -> bad_setup_token
  });
});
