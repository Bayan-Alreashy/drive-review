import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptString, encryptString } from "../src/core/crypto";
import { getSetting, invalidateSettingsCache, SETTING } from "../src/core/settings";
import { GMAIL_SCOPE, gmailSender, GmailAuthError } from "../src/notify/gmail";
import { call, CLIENT_ID, fakeIdToken, loginAs, type Jar } from "./helpers";
import { configureGoogle, connectGmail, mockGoogle, resetNotify } from "./notify-helpers";

let host: Jar;
let member: Jar;

beforeEach(async () => {
  await resetNotify();
  for (const k of [SETTING.gmailToken, SETTING.gmailSender, SETTING.gmailConnectedAt, SETTING.gmailError]) {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(k).run();
  }
  await configureGoogle();
  host = await loginAs({ sub: "sub-ghost", email: "host@example.test", name: "Host", role: "host" });
  member = await loginAs({ sub: "sub-gmem", email: "mem@example.test", name: "Mem" });
});
afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

async function start(jar: Jar) {
  const r = await call("/auth/gmail/connect", { jar });
  expect(r.status).toBe(302);
  return new URL(r.headers.get("Location")!, "https://review.example.test");
}

function tokenResponse(google: URL, over: Record<string, unknown> = {}, claims: Record<string, unknown> = {}) {
  return {
    access_token: "acc",
    refresh_token: "1//refresh-secret-value",
    scope: `openid ${GMAIL_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
    id_token: fakeIdToken({
      iss: "https://accounts.google.com",
      aud: CLIENT_ID,
      sub: "sub-ghost",
      email: "Sender@Example.test",
      email_verified: true,
      nonce: google.searchParams.get("nonce"),
      exp: Math.floor(Date.now() / 1000) + 600,
      ...claims,
    }),
    ...over,
  };
}

function mockTokenEndpoint(body: unknown, status = 200) {
  const seen: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://oauth2.googleapis.com/token") {
      seen.push(new URLSearchParams(String(init?.body)));
      return Response.json(body, { status });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
  return seen;
}

describe("Gmail connect (OAuth)", () => {
  it("is for the host only", async () => {
    const anon = await call("/auth/gmail/connect", { jar: new Map() });
    expect(anon.headers.get("Location")).toMatch(/^\/auth\/login\?return_to=/);
    const m = await call("/auth/gmail/connect", { jar: member });
    expect(m.headers.get("Location")).toBe("/admin/?gmail_error=forbidden");
    const editor = await loginAs({ sub: "sub-ged", email: "ed@example.test", role: "editor" });
    expect((await call("/auth/gmail/connect", { jar: editor })).headers.get("Location")).toBe("/admin/?gmail_error=forbidden");
  });

  it("asks Google for gmail.send, offline, with consent, state and PKCE; sign-in scope unchanged", async () => {
    const g = await start(host);
    expect(g.origin + g.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = g.searchParams;
    expect(p.get("scope")!.split(" ")).toEqual(["openid", "email", GMAIL_SCOPE]);
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("prompt")).toBe("consent");
    // One redirect URI for the whole tool: the sign-in callback (new installs register only that one).
    expect(p.get("redirect_uri")).toBe("https://review.example.test/auth/callback");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("state")!.length).toBeGreaterThanOrEqual(40);
    expect(p.get("state")!.startsWith("g.")).toBe(true);
    expect(host.get("__Host-gmail-oauth")).toBeTruthy();
    const login = await call("/auth/login", { jar: new Map() });
    expect(new URL(login.headers.get("Location")!).searchParams.get("scope")).toBe("openid email profile");
  });

  it("stores the refresh token encrypted (AAD gmail) and the sender; the PKCE verifier is sent", async () => {
    const g = await start(host);
    const seen = mockTokenEndpoint(tokenResponse(g));
    const cb = await call(`/auth/callback?state=${g.searchParams.get("state")}&code=c0de`, { jar: host });
    expect(cb.headers.get("Location")).toBe("/admin/?gmail=connected");
    expect(seen[0]!.get("code_verifier")).toBeTruthy();
    expect(seen[0]!.get("redirect_uri")).toBe("https://review.example.test/auth/callback");
    const row = await env.DB.prepare("SELECT value, encrypted FROM settings WHERE key = 'gmail'").first<{ value: string; encrypted: number }>();
    expect(row!.encrypted).toBe(1);
    expect(row!.value).not.toContain("refresh-secret");
    expect(await decryptString(env.ENCRYPTION_KEY, row!.value, "gmail")).toBe("1//refresh-secret-value");
    await expect(decryptString(env.ENCRYPTION_KEY, row!.value, "other")).rejects.toThrow();
    invalidateSettingsCache();
    expect(await getSetting(env, SETTING.gmailSender)).toBe("sender@example.test");
    const status = (await (await call("/api/admin/gmail", { jar: host })).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ connected: true, sender: "sender@example.test", error: null, sentToday: 0, dailyCap: 400 });
    expect(status.redirectUri).toBe("https://review.example.test/auth/callback");
    expect(JSON.stringify(status)).not.toContain("refresh");
  });

  it("refuses a wrong state, a missing cookie, a replayed callback, another user, and bad token answers", async () => {
    const g = await start(host);
    const state = g.searchParams.get("state")!;
    mockTokenEndpoint(tokenResponse(g));
    // Wrong state: cookie is consumed too.
    const jar2 = new Map(host);
    expect((await call(`/auth/gmail/callback?state=x${state.slice(1)}&code=c`, { jar: jar2 })).headers.get("Location")).toBe(
      "/admin/?gmail_error=state",
    );
    // No cookie (another browser).
    const noCookie = new Map([["__Host-sid", host.get("__Host-sid")!]]);
    expect((await call(`/auth/gmail/callback?state=${state}&code=c`, { jar: noCookie })).headers.get("Location")).toBe(
      "/admin/?gmail_error=state",
    );
    // The member presenting the host's cookie.
    const stolen = new Map([...member, ["__Host-gmail-oauth", host.get("__Host-gmail-oauth")!]]);
    expect((await call(`/auth/gmail/callback?state=${state}&code=c`, { jar: stolen })).headers.get("Location")).toBe(
      "/admin/?gmail_error=forbidden",
    );
    // Single use: after a callback the cookie is gone.
    await call(`/auth/gmail/callback?state=${state}&code=c`, { jar: host });
    expect((await call(`/auth/gmail/callback?state=${state}&code=c`, { jar: host })).headers.get("Location")).toBe(
      "/admin/?gmail_error=state",
    );
    // User cancelled.
    await start(host);
    expect((await call(`/auth/gmail/callback?error=access_denied`, { jar: host })).headers.get("Location")).toBe(
      "/admin/?gmail_error=cancelled",
    );
  });

  it("the old /auth/gmail/callback path still finishes a connection (existing installs, flows already started)", async () => {
    const g = await start(host);
    const seen = mockTokenEndpoint(tokenResponse(g));
    const cb = await call(`/auth/gmail/callback?state=${g.searchParams.get("state")}&code=c0de`, { jar: host });
    expect(cb.headers.get("Location")).toBe("/admin/?gmail=connected");
    // The token request repeats the redirect URI the authorization used.
    expect(seen[0]!.get("redirect_uri")).toBe("https://review.example.test/auth/callback");
  });

  it("a pending connection started before the update keeps its old redirect URI", async () => {
    const state = "legacyStateAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const pending = { s: state, v: "verifier".repeat(6), n: "nonceAAAAAAAAAAA", u: "sub-ghost", e: Math.floor(Date.now() / 1000) + 300 };
    host.set("__Host-gmail-oauth", await encryptString(env.ENCRYPTION_KEY, JSON.stringify(pending), "gmail-oauth-pending"));
    const google = new URL(`https://accounts.google.com/?nonce=${pending.n}`);
    const seen = mockTokenEndpoint(tokenResponse(google));
    const cb = await call(`/auth/gmail/callback?state=${state}&code=c0de`, { jar: host });
    expect(cb.headers.get("Location")).toBe("/admin/?gmail=connected");
    expect(seen[0]!.get("redirect_uri")).toBe("https://review.example.test/auth/gmail/callback");
  });

  it("on the shared callback: Gmail errors go back to the admin page, and sign-in is unaffected", async () => {
    const g = await start(host);
    const state = g.searchParams.get("state")!;
    expect((await call(`/auth/callback?error=access_denied&state=${state}`, { jar: host })).headers.get("Location")).toBe(
      "/admin/?gmail_error=cancelled",
    );
    // A Gmail-shaped state without the Gmail cookie is refused like any bad state.
    expect((await call(`/auth/callback?state=${state}&code=c`, { jar: new Map(host) })).headers.get("Location")).toBe(
      "/admin/?gmail_error=state",
    );
    // A sign-in state still goes through sign-in.
    expect((await call("/auth/callback?state=abcdefabcdefabcdef&code=c", { jar: new Map() })).headers.get("Location")).toBe(
      "/?login_error=state",
    );
  });

  it("needs the gmail.send scope, a refresh token and a valid ID token with the nonce", async () => {
    for (const [over, claims, reason] of [
      [{ scope: "openid email" }, {}, "scope"],
      [{ refresh_token: undefined }, {}, "no_refresh_token"],
      [{}, { nonce: "other" }, "id_token"],
      [{}, { aud: "someone-else" }, "id_token"],
      [{}, { email_verified: false }, "id_token"],
    ] as const) {
      vi.restoreAllMocks();
      const g = await start(host);
      mockTokenEndpoint(tokenResponse(g, over, claims));
      const r = await call(`/auth/gmail/callback?state=${g.searchParams.get("state")}&code=c`, { jar: host });
      expect(r.headers.get("Location"), reason).toBe(`/admin/?gmail_error=${reason}`);
    }
    vi.restoreAllMocks();
    const g = await start(host);
    mockTokenEndpoint({ error: "invalid_grant" }, 400);
    expect((await call(`/auth/gmail/callback?state=${g.searchParams.get("state")}&code=c`, { jar: host })).headers.get("Location")).toBe(
      "/admin/?gmail_error=token",
    );
    invalidateSettingsCache();
    expect(await getSetting(env, SETTING.gmailToken)).toBeNull();
  });

  it("status and disconnect are host only; disconnect forgets the token and revokes it", async () => {
    expect((await call("/api/admin/gmail", { jar: member })).status).toBe(403);
    expect((await call("/api/admin/gmail/disconnect", { method: "POST", jar: member })).status).toBe(403);
    await connectGmail();
    await env.DB.prepare(
      "INSERT INTO notifications (id, user_id, kind, created_at, email_state) VALUES ('nAAAAAAAAAAAAAAAAAAAAA', 'u1', 'notes_added', 1, 'pending')",
    ).run();
    const g = mockGoogle();
    const r = await call("/api/admin/gmail/disconnect", { method: "POST", jar: host });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { connected: boolean }).connected).toBe(false);
    expect(g.calls).toEqual(["https://oauth2.googleapis.com/revoke"]);
    invalidateSettingsCache();
    expect(await getSetting(env, SETTING.gmailToken)).toBeNull();
    const n = await env.DB.prepare("SELECT email_state FROM notifications").first<{ email_state: string }>();
    expect(n!.email_state).toBe("none");
  });

  it("refreshes the access token; invalid_grant is shown to the host", async () => {
    await connectGmail();
    const g = mockGoogle();
    expect(await gmailSender(env)).toEqual({ accessToken: "gmail-access", sender: "host@example.test" });
    g.refreshError = "invalid_grant";
    await expect(gmailSender(env)).rejects.toBeInstanceOf(GmailAuthError);
    invalidateSettingsCache();
    expect(await getSetting(env, SETTING.gmailError)).toBe("invalid_grant");
    const status = (await (await call("/api/admin/gmail", { jar: host })).json()) as { error: string };
    expect(status.error).toBe("invalid_grant");
  });
});
