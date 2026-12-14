import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv, Env } from "../core/env";
import { b64urlDecode, b64urlEncode, decryptString, encryptString, randomId, safeEqual } from "../core/crypto";
import { GOOGLE_AUTH_URL, GOOGLE_TOKEN_URL } from "../core/auth";
import { deleteSetting, getOAuthConfig, getSetting, setSetting, SETTING } from "../core/settings";
import { now } from "../core/time";
import { isMailAddress } from "./mime";

/**
 * Notification email through the host's Gmail (free plan: no paid email service).
 * The host connects once from the admin page: Google OAuth with the existing client, scope
 * gmail.send (+ openid email to learn the sender address), offline access, consent prompt.
 * The refresh token is stored encrypted (setting "gmail", which is also its AAD).
 * The host's own sign-in scope (openid email profile) does not change.
 */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
/** Emails a day (UTC), well under Gmail's own limit for a personal account. */
export const GMAIL_DAILY_CAP = 400;

const STATE_COOKIE = "__Host-gmail-oauth";
const STATE_AAD = "gmail-oauth-pending";
const STATE_TTL = 600;

interface PendingConnect {
  s: string; // state
  v: string; // PKCE verifier
  n: string; // nonce
  u: string; // host user id that started it
  e: number; // expires at
  r?: string; // redirect URI the authorization used (absent in flows started before the shared callback)
}

/**
 * Gmail's state starts with this; the sign-in state never does (randomId() has no "."). /auth/callback
 * hands such a callback to finishGmailConnect().
 */
export const GMAIL_STATE_PREFIX = "g.";

/**
 * Where Google sends the host back: the sign-in callback, so a new install registers one redirect URI.
 * The former /auth/gmail/callback still works (installs that registered it, flows already started).
 */
export const gmailRedirectUri = (requestUrl: string) => `${new URL(requestUrl).origin}/auth/callback`;
const legacyRedirectUri = (requestUrl: string) => `${new URL(requestUrl).origin}/auth/gmail/callback`;

// The admin page lives at /admin/ (a static index): go straight there so the query is not lost in a redirect.
const back = (q: string) => `/admin/?${q}`;
const fail = (reason: string) => back(`gmail_error=${encodeURIComponent(reason)}`);

export const gmailAuthRoutes = new Hono<AppEnv>();

gmailAuthRoutes.get("/connect", async (c) => {
  const user = c.get("user");
  if (!user) return c.redirect(`/auth/login?return_to=${encodeURIComponent("/admin")}`, 302);
  if (user.role !== "host" || user.guest) return c.redirect(fail("forbidden"), 302);
  const cfg = await getOAuthConfig(c.env);
  if (!cfg) return c.redirect(fail("not_configured"), 302);

  const pending: PendingConnect = {
    s: GMAIL_STATE_PREFIX + randomId(32),
    v: randomId(48),
    n: randomId(16),
    u: user.id,
    e: now() + STATE_TTL,
    r: gmailRedirectUri(c.req.url),
  };
  const challenge = b64urlEncode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.v)));
  const sealed = await encryptString(c.env.ENCRYPTION_KEY, JSON.stringify(pending), STATE_AAD);
  setCookie(c, STATE_COOKIE, sealed, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: STATE_TTL });

  const u = new URL(GOOGLE_AUTH_URL);
  u.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: pending.r!,
    response_type: "code",
    scope: `openid email ${GMAIL_SCOPE}`,
    access_type: "offline",
    prompt: "consent",
    state: pending.s,
    nonce: pending.n,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return c.redirect(u.toString(), 302);
});

interface IdClaims {
  iss?: string;
  aud?: string;
  exp?: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
}

function claimsOf(idToken: unknown): IdClaims | null {
  if (typeof idToken !== "string") return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64urlDecode(idToken.split(".")[1] ?? ""))) as IdClaims;
  } catch {
    return null;
  }
}

gmailAuthRoutes.get("/callback", (c) => finishGmailConnect(c));

/**
 * Google's answer to the connect request, on /auth/callback (state starting with GMAIL_STATE_PREFIX) or
 * on the former /auth/gmail/callback. The state is checked against the encrypted, single-use cookie.
 */
export async function finishGmailConnect(c: Context<AppEnv>): Promise<Response> {
  const state = c.req.query("state") ?? "";
  const code = c.req.query("code") ?? "";
  const sealed = getCookie(c, STATE_COOKIE) ?? "";
  deleteCookie(c, STATE_COOKIE, { path: "/", secure: true });

  if (c.req.query("error")) return c.redirect(fail("cancelled"), 302);
  if (!state || !code || state.length > 80 || code.length > 2048 || !sealed || sealed.length > 2048) {
    return c.redirect(fail("state"), 302);
  }
  let pending: PendingConnect;
  try {
    pending = JSON.parse(await decryptString(c.env.ENCRYPTION_KEY, sealed, STATE_AAD)) as PendingConnect;
  } catch {
    return c.redirect(fail("state"), 302);
  }
  if (!(await safeEqual(state, pending.s))) return c.redirect(fail("state"), 302);
  if (pending.e < now()) return c.redirect(fail("expired"), 302);
  // The same host who started it, still the host.
  const user = c.get("user");
  if (!user || user.role !== "host" || user.id !== pending.u) return c.redirect(fail("forbidden"), 302);

  const cfg = await getOAuthConfig(c.env);
  if (!cfg) return c.redirect(fail("not_configured"), 302);
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: pending.r ?? legacyRedirectUri(c.req.url),
      grant_type: "authorization_code",
      code_verifier: pending.v,
    }),
  });
  if (!res.ok) return c.redirect(fail("token"), 302);
  const tokens = (await res.json().catch(() => ({}))) as { refresh_token?: string; scope?: string; id_token?: string };
  const scopes = (tokens.scope ?? "").split(/\s+/);
  if (!scopes.includes(GMAIL_SCOPE)) return c.redirect(fail("scope"), 302);
  if (typeof tokens.refresh_token !== "string" || !tokens.refresh_token || tokens.refresh_token.length > 2048) {
    return c.redirect(fail("no_refresh_token"), 302);
  }
  const claims = claimsOf(tokens.id_token);
  const email = claims?.email?.toLowerCase();
  if (
    !claims ||
    (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") ||
    claims.aud !== cfg.clientId ||
    typeof claims.exp !== "number" ||
    claims.exp < now() ||
    claims.nonce !== pending.n ||
    claims.email_verified !== true ||
    !isMailAddress(email)
  ) {
    return c.redirect(fail("id_token"), 302);
  }

  await setSetting(c.env, SETTING.gmailToken, tokens.refresh_token);
  await setSetting(c.env, SETTING.gmailSender, email);
  await setSetting(c.env, SETTING.gmailConnectedAt, String(now()));
  await setSetting(c.env, SETTING.siteOrigin, new URL(c.req.url).origin);
  await deleteSetting(c.env, SETTING.gmailError);
  return c.redirect(back("gmail=connected"), 302);
}

// ---- Status, disconnect ----

export const dayKey = (t = now()) => `gmail_sent:${new Date(t * 1000).toISOString().slice(0, 10)}`;

export interface GmailStatus {
  connected: boolean;
  sender: string | null;
  connectedAt: number | null;
  /** "invalid_grant": Google refused the token (revoked, or consent screen still in Testing); connect again. */
  error: string | null;
  /** True while `error` is set: no email is queued or sent until the host connects Gmail again. */
  needsReconnect: boolean;
  sentToday: number;
  dailyCap: number;
  /** Must be listed under "Authorized redirect URIs" of the OAuth client. */
  redirectUri: string;
}

export async function gmailStatus(env: Env, requestUrl: string): Promise<GmailStatus> {
  const [token, sender, at, error, sent] = await Promise.all([
    getSetting(env, SETTING.gmailToken),
    getSetting(env, SETTING.gmailSender),
    getSetting(env, SETTING.gmailConnectedAt),
    getSetting(env, SETTING.gmailError),
    env.DB.prepare("SELECT value FROM notify_runs WHERE key = ?").bind(dayKey()).first<{ value: string }>(),
  ]);
  return {
    connected: !!token && !!sender,
    sender: sender ?? null,
    connectedAt: at ? Number(at) : null,
    error: error ?? null,
    needsReconnect: !!error,
    sentToday: Number(sent?.value ?? 0) || 0,
    dailyCap: GMAIL_DAILY_CAP,
    redirectUri: gmailRedirectUri(requestUrl),
  };
}

/** Forgets the token (and asks Google to revoke it, best effort). Pending emails turn to "none". */
export async function disconnectGmail(env: Env): Promise<void> {
  let token: string | null = null;
  try {
    token = await getSetting(env, SETTING.gmailToken);
  } catch {
    token = null;
  }
  for (const key of [SETTING.gmailToken, SETTING.gmailSender, SETTING.gmailConnectedAt, SETTING.gmailError]) {
    await deleteSetting(env, key);
  }
  await env.DB.prepare("UPDATE notifications SET email_state = 'none' WHERE email_state = 'pending'").run();
  if (token) {
    try {
      const res = await fetch(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
      });
      await res.body?.cancel();
    } catch {
      // The token is gone from here either way.
    }
  }
}

// ---- Sending ----

export class GmailAuthError extends Error {
  /** Google refused the refresh token: it will not work again until the host reconnects. */
  invalidGrant = false;
}

/** Connected and not refused: new rows may wait for an email. */
export async function gmailUsable(env: Env): Promise<boolean> {
  const [token, sender, error] = await Promise.all([
    getSetting(env, SETTING.gmailToken),
    getSetting(env, SETTING.gmailSender),
    getSetting(env, SETTING.gmailError),
  ]);
  return !!token && !!sender && !error;
}

export interface GmailSender {
  accessToken: string;
  sender: string;
}

/** One refresh-token exchange (1 subrequest). Null when Gmail is not connected. */
export async function gmailSender(env: Env): Promise<GmailSender | null> {
  const [refresh, sender, cfg] = await Promise.all([
    getSetting(env, SETTING.gmailToken),
    getSetting(env, SETTING.gmailSender),
    getOAuthConfig(env),
  ]);
  if (!refresh || !sender || !cfg) return null;
  const res = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!res.ok || !data.access_token) {
    const err = new GmailAuthError(`Gmail token refresh failed: ${res.status} ${data.error ?? ""}`);
    if (data.error === "invalid_grant") {
      await setSetting(env, SETTING.gmailError, "invalid_grant");
      err.invalidGrant = true;
    }
    throw err;
  }
  return { accessToken: data.access_token, sender };
}

/** messages.send with a base64url RFC 2822 message (1 subrequest). True on success. */
export async function sendGmail(accessToken: string, raw: string): Promise<boolean> {
  try {
    const res = await fetch(GMAIL_SEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw }),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}
