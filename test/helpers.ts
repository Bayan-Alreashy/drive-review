// Shared test helpers.
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { expect, vi } from "vitest";
import worker from "../src/index";
import { randomId, sha256 } from "../src/core/crypto";
import { setSetting, SETTING } from "../src/core/settings";
import { GOOGLE_TOKEN_URL } from "../src/core/auth";
import { invalidateTrustCaches } from "../src/drive/trust";

export const ORIGIN = "https://review.example.test";
export const CLIENT_ID = "123456789-abcdefghijklmnop.apps.googleusercontent.com";

/** Cookie jar: name -> value. */
export type Jar = Map<string, string>;

/**
 * Calls the Worker like a same-origin browser would. Non-GET requests get the
 * Origin and CSRF headers automatically; string bodies default to JSON.
 */
export async function call(path: string, init: RequestInit & { jar?: Jar } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.jar?.size) headers.set("Cookie", [...init.jar].map(([k, v]) => `${k}=${v}`).join("; "));
  const method = init.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    if (!headers.has("Origin")) headers.set("Origin", ORIGIN);
    if (!headers.has("X-Requested-With")) headers.set("X-Requested-With", "drive-review");
    if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  }
  const ctx = createExecutionContext();
  const { jar: _jar, ...rest } = init;
  const req = new Request(ORIGIN + path, { ...rest, method, headers, redirect: "manual" }) as Parameters<typeof worker.fetch>[0];
  const res = await worker.fetch(req, env, ctx);
  await waitOnExecutionContext(ctx);
  if (init.jar) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(";");
      const [k, ...v] = pair!.split("=");
      const val = v.join("=");
      if (/Max-Age=0/i.test(sc) || val === "") init.jar.delete(k!);
      else init.jar.set(k!, val);
    }
  }
  return res;
}

/**
 * Fast sign-in for tests: creates the user, an optional role row and a session
 * directly in D1, and puts the session cookie in a new jar.
 */
export async function loginAs(
  who: { sub: string; email: string; name?: string; role?: "host" | "editor" | "member"; guest?: boolean },
): Promise<Jar> {
  const email = who.email.toLowerCase();
  const t = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, picture, created_at, last_seen_at, is_guest) VALUES (?1, ?2, ?3, NULL, ?4, ?4, ?5)
     ON CONFLICT (id) DO NOTHING`,
  )
    .bind(who.sub, email, who.name ?? email, t, who.guest ? 1 : 0)
    .run();
  // D1 state persists across tests in the same file, so replace any earlier host.
  if (who.role === "host") await env.DB.prepare("DELETE FROM hosts_editors WHERE role = 'host'").run();
  if (who.role === "host" || who.role === "editor") {
    await env.DB.prepare(
      "INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
    )
      .bind(email, who.role, who.role === "host" ? who.sub : null, t)
      .run();
  }
  const token = randomId(32);
  await env.DB.prepare(
    "INSERT INTO sessions (id_hash, user_id, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(await sha256(token), who.sub, t, t, t + 86_400)
    .run();
  return new Map([["__Host-sid", token]]);
}

export function fakeIdToken(claims: Record<string, unknown>): string {
  const enc = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${enc({ alg: "RS256" })}.${enc(claims)}.sig`;
}

export async function configureOAuth(): Promise<void> {
  await setSetting(env, SETTING.oauthClientId, CLIENT_ID);
  await setSetting(env, SETTING.oauthClientSecret, "secret_value_0123456789");
}

/** Runs the real Google sign-in flow with a mocked token endpoint. */
export async function signIn(jar: Jar, who: { sub: string; email: string; name: string }, returnTo = "/") {
  const login = await call(`/auth/login?return_to=${encodeURIComponent(returnTo)}`, { jar });
  expect(login.status).toBe(302);
  const google = new URL(login.headers.get("Location")!);
  expect(google.origin).toBe("https://accounts.google.com");
  expect(google.searchParams.get("scope")).toBe("openid email profile");
  expect(google.searchParams.get("code_challenge_method")).toBe("S256");
  const state = google.searchParams.get("state")!;
  const nonce = google.searchParams.get("nonce")!;

  const realFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === GOOGLE_TOKEN_URL) {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("code_verifier")).toBeTruthy();
      return Response.json({
        id_token: fakeIdToken({
          iss: "https://accounts.google.com",
          aud: CLIENT_ID,
          sub: who.sub,
          email: who.email,
          email_verified: true,
          name: who.name,
          nonce,
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      });
    }
    return realFetch(input, init);
  });
  const cb = await call(`/auth/callback?state=${state}&code=abc`, { jar });
  spy.mockRestore();
  return cb;
}

/** A service-account key JSON string with a freshly generated RSA key. */
export async function testServiceAccountKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let bin = "";
  for (const b of der) bin += String.fromCharCode(b);
  const b64 = btoa(bin).replace(/(.{64})/g, "$1\n");
  const private_key = `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`;
  return JSON.stringify({
    type: "service_account",
    client_email: "sa-test@proj.iam.gserviceaccount.com",
    private_key,
    private_key_id: "kid-test",
  });
}

/**
 * Trusted sources for Drive fixtures (src/drive/trust.ts): marks folders as trusted, so that test
 * files without the host's or an editor's ownership are served.
 */
export async function trustFolders(...ids: string[]): Promise<void> {
  for (const id of ids) {
    await env.DB.prepare("INSERT OR IGNORE INTO trusted_folders (folder_id, name, added_by, added_at) VALUES (?, ?, NULL, 0)")
      .bind(id, id)
      .run();
  }
  invalidateTrustCaches();
}

/** Lists an email as an editor so the fixture files it owns are trusted sources. */
export async function trustOwner(email: string): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO hosts_editors (email, role, google_sub, added_at) VALUES (?, 'editor', NULL, 0)")
    .bind(email.toLowerCase())
    .run();
  invalidateTrustCaches();
}

/**
 * Freezes Date.now() at the start of the next hour plus 5 s (restored by vi.restoreAllMocks()). Rate-limit
 * tests use it so a fixed window (60 s, 10 min, 1 h; src/core/ratelimit.ts) cannot roll over mid-loop, and the
 * bucket is one no earlier test used. Sessions made just before stay valid (they last a day).
 */
export function freezeClock(): number {
  const t = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 5_000;
  vi.spyOn(Date, "now").mockReturnValue(t);
  return t;
}
