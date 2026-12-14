import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "./env";
import { b64urlDecode, b64urlEncode, decryptString, encryptString, randomId, safeEqual } from "./crypto";
import { apiError, safeReturnTo } from "./http";
import { createSession, destroySession } from "./session";
import { getOAuthConfig } from "./settings";
import { hasSetupGrant, hostExists, markSetupCodeUsed, revokeSetupGrants } from "./setup-grant";
import { now } from "./time";
import { mergeGuestInto } from "./guest";
import { invalidateTrustCaches } from "../drive/trust";
import { finishGmailConnect, GMAIL_STATE_PREFIX } from "../notify/gmail";

/**
 * Google sign-in, identity only (scopes: openid email profile).
 * Authorization-code flow with PKCE, a single-use state bound to a cookie, and
 * a nonce checked in the ID token.
 */
export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const STATE_COOKIE = "__Host-oauth";
const STATE_TTL = 600;
const STATE_AAD = "oauth-pending-login";

interface PendingLogin {
  s: string; // state
  v: string; // PKCE verifier
  n: string; // nonce
  r: string; // return_to
  p: "login" | "claim_host";
  e: number; // expires at
}

export function redirectUri(requestUrl: string): string {
  return `${new URL(requestUrl).origin}/auth/callback`;
}

interface IdTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  exp: number;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  nonce?: string;
}

/**
 * The ID token comes straight from Google's token endpoint over TLS, so per
 * OpenID Connect Core 3.1.3.7 the signature check may be replaced by TLS server
 * validation. Claims are still fully validated.
 */
function parseIdToken(idToken: string): IdTokenClaims | null {
  const part = idToken.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(part))) as IdTokenClaims;
  } catch {
    return null;
  }
}

function fail(reason: string) {
  return `/?login_error=${encodeURIComponent(reason)}`;
}

export const authRoutes = new Hono<AppEnv>();


authRoutes.get("/login", async (c) => {
  const cfg = await getOAuthConfig(c.env);
  if (!cfg) return apiError(c, 503, "login_not_configured", "Sign-in is not set up yet");

  const state = randomId(32);
  const verifier = randomId(48);
  const nonce = randomId(16);
  const challenge = b64urlEncode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const purpose = (await hasSetupGrant(c)) && !(await hostExists(c.env)) ? "claim_host" : "login";

  // The pending sign-in lives in an encrypted, HttpOnly cookie (no D1 write for
  // anonymous visits). It is single-use: the callback deletes it.
  const pending: PendingLogin = {
    s: state,
    v: verifier,
    n: nonce,
    r: safeReturnTo(c.req.query("return_to")),
    p: purpose,
    e: now() + STATE_TTL,
  };
  const sealed = await encryptString(c.env.ENCRYPTION_KEY, JSON.stringify(pending), STATE_AAD);
  setCookie(c, STATE_COOKIE, sealed, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: STATE_TTL });

  const u = new URL(GOOGLE_AUTH_URL);
  u.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri(c.req.url),
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return c.redirect(u.toString(), 302);
});

authRoutes.get("/callback", async (c) => {
  // The admin's Gmail connection comes back here too (one redirect URI for the tool).
  if ((c.req.query("state") ?? "").startsWith(GMAIL_STATE_PREFIX)) return finishGmailConnect(c);
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code") ?? "";
  const sealed = getCookie(c, STATE_COOKIE) ?? "";
  deleteCookie(c, STATE_COOKIE, { path: "/", secure: true });

  if (c.req.query("error")) return c.redirect(fail("cancelled"), 302);
  if (!state || !code || state.length > 64 || code.length > 2048 || !sealed || sealed.length > 2048) {
    return c.redirect(fail("state"), 302);
  }
  let pending: PendingLogin;
  try {
    pending = JSON.parse(await decryptString(c.env.ENCRYPTION_KEY, sealed, STATE_AAD)) as PendingLogin;
  } catch {
    return c.redirect(fail("state"), 302);
  }
  if (!(await safeEqual(state, pending.s))) return c.redirect(fail("state"), 302);
  if (pending.e < now()) return c.redirect(fail("expired"), 302);
  const st = { code_verifier: pending.v, nonce: pending.n, return_to: safeReturnTo(pending.r), purpose: pending.p };

  const cfg = await getOAuthConfig(c.env);
  if (!cfg) return c.redirect(fail("not_configured"), 302);

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri(c.req.url),
      grant_type: "authorization_code",
      code_verifier: st.code_verifier,
    }),
  });
  if (!tokenRes.ok) return c.redirect(fail("token"), 302);
  const tokens = (await tokenRes.json()) as { id_token?: string };
  const claims = tokens.id_token ? parseIdToken(tokens.id_token) : null;

  if (
    !claims ||
    (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") ||
    claims.aud !== cfg.clientId ||
    typeof claims.exp !== "number" ||
    claims.exp < now() ||
    claims.nonce !== st.nonce ||
    !claims.sub ||
    !claims.email ||
    claims.email_verified !== true
  ) {
    return c.redirect(fail("id_token"), 302);
  }

  const email = claims.email.toLowerCase();
  const name = (claims.name ?? email).slice(0, 120);
  const picture = claims.picture?.startsWith("https://lh3.googleusercontent.com/") ? claims.picture.slice(0, 500) : null;
  const t = now();
  await c.env.DB.prepare(
    `INSERT INTO users (id, email, name, picture, created_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
     ON CONFLICT (id) DO UPDATE SET email = ?2, name = ?3, picture = ?4, last_seen_at = ?5`,
  )
    .bind(claims.sub, email, name, picture, t)
    .run();

  // Bind a listed editor to this Google account on first sign-in, so the role
  // follows the account (sub), not just an email address.
  await c.env.DB.prepare(
    "UPDATE hosts_editors SET google_sub = ?1 WHERE role = 'editor' AND email = ?2 AND google_sub IS NULL",
  )
    .bind(claims.sub, email)
    .run();

  if (st.purpose === "claim_host" && (await hasSetupGrant(c))) {
    // The partial unique index guarantees a single host even under a race.
    await c.env.DB.prepare(
      `INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES (?1, 'host', ?2, ?3)
       ON CONFLICT DO NOTHING`,
    )
      .bind(email, claims.sub, t)
      .run();
    invalidateTrustCaches(); // the host's files are trusted sources
    if (await hostExists(c.env)) {
      await revokeSetupGrants(c.env);
      await markSetupCodeUsed(c.env);
    }
  }

  // Notes written without an account in this browser now belong to the account.
  const prev = c.get("user");
  if (prev?.guest) await mergeGuestInto(c.env, prev.id, claims.sub, name);

  // Replace, never pile up: the browser's previous session ends here.
  await destroySession(c);
  await createSession(c, claims.sub);
  return c.redirect(st.return_to, 302);
});

authRoutes.post("/logout", async (c) => {
  await destroySession(c);
  return c.json({ ok: true });
});
