import type { Env } from "../core/env";
import { b64urlDecode, b64urlEncode } from "../core/crypto";
import { now } from "../core/time";

/**
 * Web Push without payload (RFC 8030 + VAPID, RFC 8292). The service worker fetches
 * /api/notifications/latest when a push arrives, so nothing is encrypted or carried.
 */

/** Push services we post to. Anything else is refused at subscribe time and again before sending (SSRF). */
const EXACT_HOSTS = new Set(["fcm.googleapis.com", "web.push.apple.com"]);
const SUFFIX_HOSTS = [".push.services.mozilla.com", ".notify.windows.com"];
export const MAX_ENDPOINT = 1000;
/** Devices one person may register; the oldest go first. */
export const MAX_SUBSCRIPTIONS_PER_USER = 5;
/** A subscription that failed this many times in a row (not 404/410) is dropped. */
export const MAX_PUSH_FAILURES = 5;
export const PUSH_TTL = 86_400;

export function isAllowedEndpoint(v: unknown): v is string {
  if (typeof v !== "string" || v.length > MAX_ENDPOINT || /[\s]/.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const host = u.hostname.toLowerCase();
  return EXACT_HOSTS.has(host) || SUFFIX_HOSTS.some((s) => host.endsWith(s) && host.length > s.length);
}

export const pushConfigured = (env: Env) => !!env.VAPID_PUBLIC && !!env.VAPID_PRIVATE;

const keyCache = new Map<string, Promise<CryptoKey>>();
function privateKey(pkcs8B64: string): Promise<CryptoKey> {
  let p = keyCache.get(pkcs8B64);
  if (!p) {
    p = crypto.subtle.importKey("pkcs8", b64urlDecode(pkcs8B64), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    keyCache.set(pkcs8B64, p);
  }
  return p;
}

/**
 * ES256 JWT for one push service origin, valid 12 hours. `subject` is the tool's https origin
 * (or a mailto: address). WebCrypto's ECDSA signature is already the raw r||s form JWS wants.
 */
export async function vapidJwt(env: Env, audience: string, subject: string, iat = now()): Promise<string> {
  if (!env.VAPID_PRIVATE) throw new Error("VAPID_PRIVATE is not set");
  const te = new TextEncoder();
  const part = (o: object) => b64urlEncode(te.encode(JSON.stringify(o)));
  const input = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: audience, exp: iat + 12 * 3600, sub: subject })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await privateKey(env.VAPID_PRIVATE), te.encode(input));
  return `${input}.${b64urlEncode(sig)}`;
}

export type PushResult = "ok" | "gone" | "failed";

/** One empty push. Never throws. */
export async function sendPush(env: Env, endpoint: string, subject: string): Promise<PushResult> {
  if (!pushConfigured(env) || !isAllowedEndpoint(endpoint)) return "failed";
  try {
    const jwt = await vapidJwt(env, new URL(endpoint).origin, subject);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC}`,
        TTL: String(PUSH_TTL),
        Urgency: "normal",
        "Content-Length": "0",
      },
      redirect: "manual",
    });
    await res.body?.cancel();
    if (res.status === 404 || res.status === 410) return "gone";
    return res.ok ? "ok" : "failed";
  } catch (err) {
    console.error("push failed", err instanceof Error ? err.message : String(err));
    return "failed";
  }
}

export interface Subscription {
  id: string;
  user_id: string;
  endpoint: string;
}

/** What the senders learned; written back in one D1 batch by `pushOutcomeStmts`. */
export interface PushOutcome {
  ok: string[];
  gone: string[];
  failed: string[];
}

/** Pushes to each subscription (in parallel). Returns per-subscription outcomes. */
export async function pushAll(env: Env, subs: Subscription[], subject: string): Promise<PushOutcome> {
  const out: PushOutcome = { ok: [], gone: [], failed: [] };
  const results = await Promise.all(subs.map((s) => sendPush(env, s.endpoint, subject)));
  results.forEach((r, i) => out[r].push(subs[i]!.id));
  return out;
}

/** 404/410 → delete; success → reset failures; other failures count up, deleted at MAX_PUSH_FAILURES. */
export function pushOutcomeStmts(env: Env, o: PushOutcome): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  const t = now();
  if (o.ok.length) {
    stmts.push(
      env.DB.prepare("UPDATE push_subscriptions SET failures = 0, last_ok_at = ? WHERE id IN (SELECT value FROM json_each(?))").bind(
        t,
        JSON.stringify(o.ok),
      ),
    );
  }
  if (o.failed.length) {
    stmts.push(
      env.DB.prepare("UPDATE push_subscriptions SET failures = failures + 1 WHERE id IN (SELECT value FROM json_each(?))").bind(
        JSON.stringify(o.failed),
      ),
    );
  }
  if (o.gone.length || o.failed.length) {
    stmts.push(
      env.DB.prepare(
        "DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?1)) OR (id IN (SELECT value FROM json_each(?2)) AND failures >= ?3)",
      ).bind(JSON.stringify(o.gone), JSON.stringify(o.failed), MAX_PUSH_FAILURES),
    );
  }
  return stmts;
}

/** VAPID `sub`: the tool's origin when known, else a placeholder mailto (required by some services). */
export function vapidSubject(origin: string | null | undefined): string {
  return origin && origin.startsWith("https://") ? origin : "mailto:notifications@invalid.example";
}
