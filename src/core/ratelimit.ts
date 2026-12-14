import type { MiddlewareHandler } from "hono";
import type { AppEnv, Env } from "./env";
import { apiError, clientIp } from "./http";
import { now } from "./time";

/**
 * Fixed-window counter in D1. Returns true while under the limit.
 * Each call is one D1 write: use on writes, uploads and sensitive endpoints only.
 */
export async function hit(env: Env, key: string, limit: number, windowSec: number): Promise<boolean> {
  const t = now();
  const start = t - (t % windowSec);
  // Read first: once over the limit, rejected calls cost a D1 read, not a write.
  const seen = await env.DB.prepare("SELECT count FROM rate_limits WHERE bucket = ?")
    .bind(`${key}:${start}`)
    .first<{ count: number }>();
  if (seen && seen.count >= limit) return false;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, count, expires_at) VALUES (?1, 1, ?2)
     ON CONFLICT (bucket) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(`${key}:${start}`, start + windowSec)
    .first<{ count: number }>();
  return (row?.count ?? 1) <= limit;
}

/**
 * Middleware: at most `limit` requests per `windowSec`, keyed by the signed-in
 * user if any, else by client IP.
 */
export function rateLimit(name: string, limit: number, windowSec: number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const who = c.get("user")?.id ?? `ip:${clientIp(c)}`;
    if (!(await hit(c.env, `${name}:${who}`, limit, windowSec))) {
      return apiError(c, 429, "rate_limited", "Too many requests, try again later");
    }
    return next();
  };
}

export async function purgeExpiredRateLimits(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM rate_limits WHERE expires_at < ?").bind(now()).run();
}
