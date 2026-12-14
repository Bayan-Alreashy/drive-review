import type { Context, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppEnv } from "./env";

/** Error body for every API failure: { error: { code, message } }. */
export function apiError(c: Context<AppEnv>, status: ContentfulStatusCode, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

/** Security headers for every Worker-generated response (static assets use public/_headers). */
export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "strict-origin-when-cross-origin");
  h.set("X-Frame-Options", "DENY");
  if (!h.has("Content-Security-Policy")) {
    h.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  }
  if (!h.has("Cache-Control")) h.set("Cache-Control", "no-store");
};

export const CSRF_HEADER = "X-Requested-With";
export const CSRF_VALUE = "drive-review";

/**
 * CSRF protection for state-changing requests: same-origin Origin header and a
 * custom header (which a cross-site page cannot send without a CORS preflight,
 * and the Worker never answers preflights).
 */
export const csrf: MiddlewareHandler<AppEnv> = async (c, next) => {
  const m = c.req.method;
  if (m === "GET" || m === "HEAD") return next();
  // Email unsubscribe: the HMAC token in the path is the credential, and mail providers send the
  // one-click POST (RFC 8058) cross-site without our header. It only ever turns email off.
  if (new URL(c.req.url).pathname.startsWith("/u/")) return next();
  const self = new URL(c.req.url).origin;
  const origin = c.req.header("Origin");
  const site = c.req.header("Sec-Fetch-Site");
  if (origin !== self || (site && site !== "same-origin") || c.req.header(CSRF_HEADER) !== CSRF_VALUE) {
    return apiError(c, 403, "csrf", "Cross-site request blocked");
  }
  return next();
};

/** Parse a JSON object body, or return null. */
export async function readJson(c: Context<AppEnv>, maxBytes = 32 * 1024): Promise<Record<string, unknown> | null> {
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return null;
  const declared = Number(c.req.header("Content-Length") ?? "0");
  if (!Number.isFinite(declared) || declared > maxBytes) return null;
  try {
    const text = await c.req.text();
    if (text.length > maxBytes) return null;
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Only same-site relative paths are allowed as post-login destinations. */
export function safeReturnTo(v: string | undefined | null): string {
  if (!v || v.length > 512 || !v.startsWith("/") || v.startsWith("//") || v.startsWith("/\\")) return "/";
  return /^\/[A-Za-z0-9/_\-?=&.%~]*$/.test(v) ? v : "/";
}

export function clientIp(c: Context<AppEnv>): string {
  return c.req.header("CF-Connecting-IP") ?? "unknown";
}
