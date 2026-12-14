// Pure helpers for notifications (no DOM, no network), unit-tested in test/notify-ui.test.js.
// public/sw.js keeps its own copy of safePath() (a classic service worker cannot import modules).
import { t } from "./i18n.js";

/** Where a notification with no usable link goes. */
export const FALLBACK_PATH = "/notifications";

/**
 * A same-origin path (pathname + search + hash) from a server-given url, or FALLBACK_PATH.
 * Refuses other origins, protocol-relative and backslash tricks, and non-http schemes.
 * @param {unknown} url @param {string} origin e.g. "https://review.example.com"
 */
export function safePath(url, origin) {
  if (typeof url !== "string" || !url || url.length > 2000 || !url.startsWith("/") || url.startsWith("//") || url.includes("\\")) {
    return FALLBACK_PATH;
  }
  try {
    const u = new URL(url, origin);
    if (u.origin !== origin) return FALLBACK_PATH;
    const path = u.pathname + u.search + u.hash;
    // "/.//evil.com" normalises to "//evil.com": protocol-relative, another origin once used as a link.
    if (path.startsWith("//") || path.startsWith("/\\")) return FALLBACK_PATH;
    return path;
  } catch {
    return FALLBACK_PATH;
  }
}

/**
 * What the service worker shows for a push, from the /api/notifications/latest answer.
 * status 401 = this device's person is signed out: say so, and the SW unsubscribes the device.
 * Pushes carry no payload, so this is all there is. public/sw.js keeps a copy.
 * @param {number} status HTTP status (0 = network failure) @param {any} d the JSON body when ok
 * @param {{ title: string, signIn: string, fallback: string }} [T] fallback texts (default: the active language)
 */
function pushView(status, d, T = pushTexts()) {
  const text = (v, fallback, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : fallback);
  if (status === 401) return { title: T.title, body: T.signIn, url: FALLBACK_PATH, signedOut: true };
  const ok = status >= 200 && status < 300 && d && typeof d === "object";
  return {
    title: text(ok ? d.title : null, T.title, 80),
    body: text(ok ? d.body : null, T.fallback, 300),
    url: ok && typeof d.url === "string" ? d.url : FALLBACK_PATH,
    signedOut: false,
  };
}
export { pushView };

/** The push fallback texts in the active language (public/sw.js keeps a copy per language). */
export function pushTexts() {
  return { title: t("push.title"), signIn: t("push.signIn"), fallback: t("push.fallback") };
}

/**
 * Which open tab a notification click should use: same origin, never /admin (it has no app router);
 * the tab already on the target, else the focused one, else the first. null = open a new window.
 * public/sw.js keeps a copy.
 * @param {{ url: string, focused?: boolean }[]} tabs @param {string} target absolute URL @param {string} origin
 */
function pickTab(tabs, target, origin) {
  const app = tabs.filter((c) => {
    try {
      const u = new URL(c.url);
      return u.origin === origin && !u.pathname.startsWith("/admin");
    } catch {
      return false;
    }
  });
  const same = app.find((c) => c.url === target);
  if (same) return { tab: same, exact: true };
  const tab = app.find((c) => c.focused) || app[0];
  return tab ? { tab, exact: false } : null;
}
export { pickTab };

/**
 * The device's push subscription follows whoever is signed in: signed in → claim it on the server
 * (the server moves the endpoint to this person); signed out → drop it. public/sw.js keeps a copy.
 * @param {{ signedIn: boolean, endpoint: string | null }} s @returns {"claim" | "clear" | "none"}
 */
function deviceAction(s) {
  if (!s.endpoint) return "none";
  return s.signedIn ? "claim" : "clear";
}
export { deviceAction };

/**
 * Push needs the app installed on iPhone/iPad (Safari 16.4+ only offers Web Push to Home Screen apps).
 * @param {{ userAgent?: string, maxTouchPoints?: number, standalone?: boolean, displayStandalone?: boolean }} env
 */
export function isIos(env) {
  const ua = env.userAgent || "";
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  // iPadOS asks for the desktop site: "Macintosh" with a touch screen.
  return /Macintosh/.test(ua) && (env.maxTouchPoints ?? 0) > 1;
}

/** @param {{ userAgent?: string, maxTouchPoints?: number, standalone?: boolean, displayStandalone?: boolean }} env */
export function iosNeedsInstall(env) {
  return isIos(env) && !env.standalone && !env.displayStandalone;
}

/**
 * What this device can do about push, in order of what to tell the person.
 * @param {{ userAgent?: string, maxTouchPoints?: number, standalone?: boolean, displayStandalone?: boolean,
 *   hasServiceWorker?: boolean, hasPushManager?: boolean, hasNotification?: boolean, permission?: string }} env
 * @returns {"ios_install" | "unsupported" | "denied" | "ok"}
 */
export function pushSupport(env) {
  if (iosNeedsInstall(env)) return "ios_install";
  if (!env.hasServiceWorker || !env.hasPushManager || !env.hasNotification) return "unsupported";
  if (env.permission === "denied") return "denied";
  return "ok";
}

/** VAPID key (base64url) -> bytes for pushManager.subscribe. */
export function base64UrlToBytes(b64) {
  const s = String(b64).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Badge text: "" for none, "99+" past 99. */
export function badgeText(n) {
  const v = Number(n) || 0;
  if (v <= 0) return "";
  return v > 99 ? "99+" : String(Math.floor(v));
}

/** Accessible name of the header bell. */
export function bellLabel(n) {
  const v = Number(n) || 0;
  return v > 0 ? t("notif.bellUnread", { n: badgeText(v) }) : t("notif.title");
}

/** Icon name per notification kind (public/js/icons.js). */
export function kindIcon(kind) {
  return kind === "edits_done" ? "checkCircle" : kind === "reply" ? "reply" : "edit";
}

/**
 * Session name to show under the line, unless the line already names it.
 * @param {{ text?: string, folderName?: string | null }} n
 */
export function sessionLabel(n) {
  const name = typeof n.folderName === "string" ? n.folderName.trim() : "";
  if (!name || (n.text || "").includes(name)) return "";
  return t("notif.session", { name });
}

/**
 * Notification tag so one session's pushes replace each other on the device.
 * @param {string} path a safePath() result @param {unknown} serverTag
 */
export function sessionTag(path, serverTag) {
  const m = /^\/(f|v)\/([A-Za-z0-9_-]{10,100})(\/|$|\?)/.exec(path);
  if (m) return `dr-${m[1]}-${m[2]}`;
  return typeof serverTag === "string" && /^[\w-]{1,80}$/.test(serverTag) ? serverTag : "dr-notifications";
}
