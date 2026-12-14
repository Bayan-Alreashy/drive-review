import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv, Env, Role, SessionUser } from "./env";
import { randomId, sha256 } from "./crypto";
import { apiError } from "./http";
import { DAY, now } from "./time";

export const SESSION_COOKIE = "__Host-sid";
/** 400 days is the longest cookie lifetime browsers accept; renewed on use. */
export const SESSION_TTL = 400 * DAY;
/** Renew expiry at most once a day to limit D1 writes. */
const RENEW_AFTER = DAY;

function cookieOpts(maxAge: number) {
  return { path: "/", secure: true, httpOnly: true, sameSite: "Lax" as const, maxAge };
}

export async function createSession(c: Context<AppEnv>, userId: string): Promise<void> {
  const token = randomId(32);
  const t = now();
  await c.env.DB.prepare(
    "INSERT INTO sessions (id_hash, user_id, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(await sha256(token), userId, t, t, t + SESSION_TTL)
    .run();
  setCookie(c, SESSION_COOKIE, token, cookieOpts(SESSION_TTL));
}

export async function destroySession(c: Context<AppEnv>): Promise<void> {
  const hash = c.get("sessionHash");
  if (hash) await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(hash).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
}

/** Host is matched by Google sub; editors by verified email. */
export async function roleFor(env: Env, userId: string, email: string): Promise<Role> {
  const row = await env.DB.prepare(
    `SELECT role FROM hosts_editors
     WHERE (role = 'host' AND google_sub = ?1)
        OR (role = 'editor' AND (google_sub = ?1 OR (google_sub IS NULL AND email = ?2)))
     ORDER BY role = 'host' DESC LIMIT 1`,
  )
    .bind(userId, email.toLowerCase())
    .first<{ role: "host" | "editor" }>();
  return row?.role ?? "member";
}

/** Loads the signed-in user (or null) into c.var.user for every request. */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set("user", null);
  c.set("sessionHash", null);
  const token = getCookie(c, SESSION_COOKIE);
  if (token && token.length <= 64) {
    const hash = await sha256(token);
    const row = await c.env.DB.prepare(
      `SELECT s.user_id, s.last_used_at, s.expires_at, u.email, u.name, u.picture, u.is_guest, u.lang
       FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`,
    )
      .bind(hash)
      .first<{ user_id: string; last_used_at: number; expires_at: number; email: string; name: string; picture: string | null; is_guest: number; lang: string | null }>();
    const t = now();
    if (row && row.expires_at > t) {
      c.set("sessionHash", hash);
      c.set("user", {
        id: row.user_id,
        email: row.email,
        name: row.name,
        picture: row.picture,
        // Guests have no verified email, so they never hold a role.
        role: row.is_guest ? "member" : await roleFor(c.env, row.user_id, row.email),
        guest: !!row.is_guest,
        lang: row.lang === "ar" || row.lang === "en" ? row.lang : null,
      });
      if (t - row.last_used_at > RENEW_AFTER) {
        await c.env.DB.prepare("UPDATE sessions SET last_used_at = ?1, expires_at = ?2 WHERE id_hash = ?3")
          .bind(t, t + SESSION_TTL, hash)
          .run();
        setCookie(c, SESSION_COOKIE, token, cookieOpts(SESSION_TTL));
      }
    } else if (row) {
      await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(hash).run();
    }
  }
  return next();
};

/** 401 unless signed in. */
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) return apiError(c, 401, "login_required", "Sign in to continue");
  return next();
};

/** 403 unless the signed-in user has one of the roles. */
export function requireRole(...roles: Role[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const u = c.get("user");
    if (!u) return apiError(c, 401, "login_required", "Sign in to continue");
    if (!roles.includes(u.role)) return apiError(c, 403, "forbidden", "Not allowed");
    return next();
  };
}

/**
 * Registered staff: a signed-in Google account (never a guest) whose current role is host or editor
 * (roleFor(): the host by Google sub, an editor by bound sub or, while unbound, verified email). A
 * folder-editor assignment needs an editor and is removed with them, so it adds nobody. Decided from the
 * session only (never from the request or the address it comes from). Staff may trust a folder from the
 * rejection screen.
 */
export async function isRegisteredStaff(_env: Env, user: SessionUser | null | undefined): Promise<boolean> {
  return !!user && !user.guest && (user.role === "host" || user.role === "editor");
}

/** 401 unless signed in, 403 unless registered staff (isRegisteredStaff()). */
export const requireStaff: MiddlewareHandler<AppEnv> = async (c, next) => {
  const u = c.get("user");
  if (!u) return apiError(c, 401, "login_required", "Sign in to continue");
  if (!(await isRegisteredStaff(c.env, u))) return apiError(c, 403, "forbidden", "Not allowed");
  return next();
};

export async function purgeExpiredSessions(env: Env): Promise<void> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(t),
    env.DB.prepare("DELETE FROM setup_grants WHERE expires_at < ?").bind(t),
  ]);
}
