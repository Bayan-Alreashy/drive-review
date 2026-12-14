import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AppEnv, Env } from "./env";
import { randomId, sha256 } from "./crypto";
import { now } from "./time";
import { getSetting, setSetting, SETTING } from "./settings";

/**
 * Entering the deploy-time SETUP_TOKEN gives the browser a short-lived setup
 * grant. The grant allows: saving the Google sign-in (OAuth) credentials, and,
 * while no host exists, claiming the host role on the next sign-in. After a
 * host exists the code is single-use (see setupCodeUsable): a fresh code from
 * the deploy script is the recovery path if the sign-in credentials break.
 */
export const SETUP_COOKIE = "__Host-setup";
const GRANT_TTL = 3600;

export async function issueSetupGrant(c: Context<AppEnv>): Promise<void> {
  const token = randomId(32);
  await c.env.DB.prepare("INSERT INTO setup_grants (id_hash, expires_at, token_hash) VALUES (?, ?, ?)")
    .bind(await sha256(token), now() + GRANT_TTL, await sha256(c.env.SETUP_TOKEN))
    .run();
  setCookie(c, SETUP_COOKIE, token, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: GRANT_TTL });
}

export async function hasSetupGrant(c: Context<AppEnv>): Promise<boolean> {
  const token = getCookie(c, SETUP_COOKIE);
  if (!token || token.length > 64) return false;
  const row = await c.env.DB.prepare("SELECT expires_at, token_hash FROM setup_grants WHERE id_hash = ?")
    .bind(await sha256(token))
    .first<{ expires_at: number; token_hash: string }>();
  // A grant made with an older setup code is void once the code is rotated.
  return !!row && row.expires_at > now() && row.token_hash === (await sha256(c.env.SETUP_TOKEN));
}

/**
 * The setup code is single-use once a host exists: after the host claims the
 * tool (or after a recovery use), the code is recorded as used, and only a new
 * code from `npm run deploy -- --new-setup-code` works again.
 */
export async function setupCodeUsable(env: Env): Promise<boolean> {
  if (!(await hostExists(env))) return true;
  const used = await getSetting(env, SETTING.setupTokenUsed);
  if (!used) {
    // Host claimed before this check existed: treat the current code as used,
    // so only a newly rotated code can be used for recovery.
    await markSetupCodeUsed(env);
    return false;
  }
  return used !== (await sha256(env.SETUP_TOKEN));
}

export async function markSetupCodeUsed(env: Env): Promise<void> {
  await setSetting(env, SETTING.setupTokenUsed, await sha256(env.SETUP_TOKEN));
}

export async function revokeSetupGrants(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM setup_grants").run();
}

export async function hostExists(env: Env): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM hosts_editors WHERE role = 'host'").first());
}
