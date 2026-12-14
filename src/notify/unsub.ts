import { Hono } from "hono";
import type { AppEnv, Env } from "../core/env";
import { b64urlDecode, b64urlEncode, sha256 } from "../core/crypto";
import { hit } from "../core/ratelimit";
import { now } from "../core/time";
import { escapeHtml } from "./mime";
import { htmlAttrs, instanceLang, langOr, type Lang } from "../core/i18n";

/**
 * Email unsubscribe without signing in. Token = `<base64url(user id)>.<base64url(HMAC-SHA256(k, "unsub:<user id>"))>`,
 * k derived from ENCRYPTION_KEY with HKDF (info "drive-review unsubscribe"), so it changes with nothing else
 * and cannot be forged without the key. The token is the credential, so `/u/*` is exempt from the CSRF check
 * (mail providers post the one-click request cross-site, RFC 8058).
 */
const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function unsubKey(keyB64: string): Promise<CryptoKey> {
  let p = keyCache.get(keyB64);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", b64urlDecode(keyB64), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode("drive-review unsubscribe") },
        base,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign", "verify"],
      );
    })();
    keyCache.set(keyB64, p);
  }
  return p;
}

const MAX_USER_ID = 128;

export async function unsubToken(env: Pick<Env, "ENCRYPTION_KEY">, userId: string): Promise<string> {
  const key = await unsubKey(env.ENCRYPTION_KEY);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`unsub:${userId}`));
  return `${b64urlEncode(enc.encode(userId))}.${b64urlEncode(mac)}`;
}

/** The user ID the token was made for, or null (malformed or forged). Constant-time MAC check. */
export async function verifyUnsubToken(env: Pick<Env, "ENCRYPTION_KEY">, token: string): Promise<string | null> {
  if (typeof token !== "string" || token.length > 400) return null;
  const m = /^([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return null;
  let userId: string;
  let mac: Uint8Array;
  try {
    userId = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b64urlDecode(m[1]!));
    mac = b64urlDecode(m[2]!);
  } catch {
    return null;
  }
  if (!userId || userId.length > MAX_USER_ID || mac.length !== 32) return null;
  const key = await unsubKey(env.ENCRYPTION_KEY);
  return (await crypto.subtle.verify("HMAC", key, mac, enc.encode(`unsub:${userId}`))) ? userId : null;
}

export function unsubUrl(origin: string, token: string): string {
  return `${origin}/u/${token}`;
}

// ---- Pages ----

function page(lang: Lang, title: string, body: string): string {
  return [
    `<!DOCTYPE html><html ${htmlAttrs(lang)}><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">',
    `<title>${escapeHtml(title)}</title><style>`,
    "body{margin:0;padding:32px 16px;font-family:system-ui,Tahoma,Arial,sans-serif;background:#f4f4f5;color:#1f2937}",
    "main{max-width:420px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;text-align:center}",
    "h1{font-size:20px;margin:0 0 12px}p{margin:0 0 20px;line-height:1.6}",
    "button{font:inherit;padding:10px 22px;border:0;border-radius:8px;background:#1a73e8;color:#fff;cursor:pointer}",
    "a{color:#1a73e8}",
    `</style></head><body><main>${body}</main></body></html>`,
  ].join("");
}

const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

function html(_c: unknown, body: string, status: 200 | 404 | 429 = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP, "Cache-Control": "no-store" },
  });
}

/** The page texts (static: nothing from the request is ever put in them). */
const TEXT: Record<Lang, { invalid: string; invalidBody: string; notifications: string; stop: string; stopBody: string; button: string; later: string; laterBody: string; done: string; doneBody: string }> = {
  ar: {
    invalid: "الرابط غير صالح",
    invalidBody: "افتح الأداة وأوقف الرسائل من صفحة الإشعارات.",
    notifications: "الإشعارات",
    stop: "إيقاف رسائل البريد",
    stopBody: "لن تصلك رسائل الأداة على بريدك. تبقى الإشعارات داخل الأداة.",
    button: "أوقف الرسائل",
    later: "حاول لاحقاً",
    laterBody: "طلبات كثيرة على هذا الرابط. حاول بعد ساعة.",
    done: "أُوقفت الرسائل",
    doneBody: "لن تصلك رسائل الأداة على بريدك بعد الآن. يمكنك تشغيلها من صفحة الإشعارات.",
  },
  en: {
    invalid: "This link isn't valid",
    invalidBody: "Open the tool and turn emails off on the notifications page.",
    notifications: "Notifications",
    stop: "Stop these emails",
    stopBody: "You won't get the tool's emails any more. Notifications stay inside the tool.",
    button: "Stop emails",
    later: "Try again later",
    laterBody: "Too many requests for this link. Try again in an hour.",
    done: "Emails stopped",
    doneBody: "You won't get the tool's emails any more. You can turn them back on from the notifications page.",
  },
};

function invalidPage(l: Lang): string {
  const T = TEXT[l];
  return page(l, T.invalid, `<h1>${T.invalid}</h1><p>${T.invalidBody}</p><p><a href="/notifications">${T.notifications}</a></p>`);
}

/** The page language: the person's saved language, else the instance default. */
async function pageLang(env: Env, userId: string | null): Promise<Lang> {
  const fallback = await instanceLang(env);
  if (!userId) return fallback;
  const row = await env.DB.prepare("SELECT lang FROM users WHERE id = ?").bind(userId).first<{ lang: string | null }>();
  return langOr(row?.lang, fallback);
}

export const unsubRoutes = new Hono<AppEnv>();

unsubRoutes.get("/:token", async (c) => {
  const userId = await verifyUnsubToken(c.env, c.req.param("token"));
  const lang = await pageLang(c.env, userId);
  if (!userId) return html(c, invalidPage(lang), 404);
  const T = TEXT[lang];
  // A form posting to this same URL (relative, so the token is not repeated in the page).
  return html(
    c,
    page(lang, T.stop, `<h1>${T.stop}</h1><p>${T.stopBody}</p><form method="post"><button type="submit">${T.button}</button></form>`),
  );
});

/** POSTs per token per hour: keyed by a hash of the token (never by IP address). */
export const UNSUB_POSTS_PER_HOUR = 10;

unsubRoutes.post("/:token", async (c) => {
  const token = c.req.param("token");
  const userId = await verifyUnsubToken(c.env, token);
  const lang = await pageLang(c.env, userId);
  const T = TEXT[lang];
  if (!userId) return html(c, invalidPage(lang), 404);
  // Only valid tokens reach the limiter, so forged ones cost no D1 write.
  if (!(await hit(c.env, `unsub:${await sha256(token)}`, UNSUB_POSTS_PER_HOUR, 3600))) {
    return html(c, page(lang, T.later, `<h1>${T.later}</h1><p>${T.laterBody}</p>`), 429);
  }
  await c.env.DB.prepare(
    `INSERT INTO notify_prefs (user_id, email_on, push_on, updated_at) VALUES (?1, 0, 1, ?2)
     ON CONFLICT (user_id) DO UPDATE SET email_on = 0, updated_at = ?2`,
  )
    .bind(userId, now())
    .run();
  return html(
    c,
    page(lang, T.done, `<h1>${T.done}</h1><p>${T.doneBody}</p>`),
  );
});
