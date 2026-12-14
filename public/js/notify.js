// Notifications state shared by the header bell and the /notifications page:
// the unread count (refreshed on navigation and when the tab comes back, never by a timer)
// and this device's Web Push subscription.
import { call, mockMode } from "./net.js";
import { getUser, onUserChange } from "./session.js";
import { base64UrlToBytes, deviceAction, pushSupport } from "./notify-helpers.js";

/** Do not ask again within this many ms on navigation or tab focus. */
const MIN_GAP_MS = 30_000;

let unread = 0;
let lastAt = 0;
let inflight = null;
const listeners = new Set();

export const getUnread = () => unread;

/** @param {(n: number) => void} fn */
export function onUnreadChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Set the count from a response that already carries it (list, mark read). */
export function setUnread(n) {
  const v = Math.max(0, Number(n) || 0);
  lastAt = Date.now();
  if (v === unread) return;
  unread = v;
  for (const fn of listeners) fn(unread);
}

/** Ask the server for the unread count, at most once per MIN_GAP_MS unless forced. */
export async function refreshUnread(force = false) {
  if (!getUser()) {
    setUnread(0);
    return;
  }
  if (!force && Date.now() - lastAt < MIN_GAP_MS) return;
  if (inflight) return inflight;
  lastAt = Date.now();
  inflight = (async () => {
    try {
      const r = await call("/api/notifications/latest");
      setUnread(r?.unread);
    } catch {
      /* keep the last count; a signed-out 401 is handled by the user change */
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Wire the refresh triggers once (app start). */
export function startUnreadWatch() {
  window.addEventListener("dr:navigate", () => refreshUnread());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshUnread();
  });
  onUserChange(() => {
    refreshUnread(true);
    syncDevice();
  });
  refreshUnread(true);
  syncDevice();
}

/** The user id (or "" when signed out) the device was last synced for; undefined = not yet. */
let syncedFor;

/**
 * The device's push subscription follows whoever is signed in (deviceAction in notify-helpers.js):
 * signed in → POST the endpoint, which moves it to this person on the server (a device last used by
 * someone else, or a lost pushsubscriptionchange, is fixed here); signed out → drop it from the browser.
 * Once per page load and per user change, so "on for this device" tells the truth.
 */
export async function syncDevice() {
  const u = getUser();
  const key = u ? u.id : "";
  if (syncedFor === key) return;
  syncedFor = key;
  const endpoint = await deviceEndpoint();
  const action = deviceAction({ signedIn: !!u, endpoint });
  try {
    if (action === "claim") {
      try {
        await call("/api/push/subscribe", { method: "POST", body: { endpoint } });
      } catch (e) {
        // Signed out after all, push switched off on the server, or an endpoint the server refuses.
        const st = /** @type {any} */ (e)?.status;
        if (st === 401 || st === 422 || st === 503) await dropDevice();
      }
    } else if (action === "clear") {
      // Only when the server confirms nobody is signed in here (a network failure is not "signed out").
      try {
        await call("/api/notifications/latest");
      } catch (e) {
        if (/** @type {any} */ (e)?.status === 401) await dropDevice();
      }
    }
  } catch {
    /* best effort; next page load tries again */
  }
}

/** Remove this browser's subscription without telling the server (it may not be ours to delete). */
async function dropDevice() {
  if (mockMode) {
    try {
      sessionStorage.removeItem(MOCK_PUSH);
    } catch {
      /* storage blocked */
    }
    return;
  }
  const reg = await navigator.serviceWorker?.getRegistration("/");
  const sub = await reg?.pushManager?.getSubscription();
  await sub?.unsubscribe().catch(() => {});
}

// ---------------------------------------------------------------- Web Push on this device

const MOCK_PUSH = "dr.mock.push";

function env() {
  const nav = /** @type {any} */ (navigator);
  return {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: nav.standalone === true,
    displayStandalone: matchMedia("(display-mode: standalone)").matches,
    hasServiceWorker: "serviceWorker" in navigator && window.isSecureContext,
    hasPushManager: "PushManager" in window,
    hasNotification: "Notification" in window,
    permission: "Notification" in window ? Notification.permission : "default",
  };
}

/** "ios_install" | "unsupported" | "denied" | "ok" for this device. */
export function deviceSupport() {
  const e = env();
  // Mock mode has no service worker; pretend the browser supports push (the iPhone and denied hints still show).
  if (mockMode) return pushSupport({ ...e, hasServiceWorker: true, hasPushManager: true, hasNotification: true });
  return pushSupport(e);
}

/** The active service worker registration (subscribe needs an active worker). */
async function registration() {
  if (!(await navigator.serviceWorker.getRegistration("/"))) await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  return navigator.serviceWorker.ready;
}

/** This device's endpoint if it is subscribed, else null. */
export async function deviceEndpoint() {
  if (mockMode) {
    try {
      return sessionStorage.getItem(MOCK_PUSH);
    } catch {
      return null;
    }
  }
  if (deviceSupport() !== "ok") return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    return sub?.endpoint ?? null;
  } catch {
    return null;
  }
}

/**
 * Ask permission, subscribe and register the endpoint. Call straight from a click
 * (Safari only shows the permission prompt inside a user gesture).
 * @returns {Promise<{ ok: true, devices: number } | { ok: false, reason: "denied" | "dismissed" | "unsupported" | "ios_install" }>}
 */
export async function enablePush() {
  const support = deviceSupport();
  if (support !== "ok") return { ok: false, reason: support };
  const permission = mockMode ? "granted" : await Notification.requestPermission();
  if (permission === "denied") return { ok: false, reason: "denied" };
  if (permission !== "granted") return { ok: false, reason: "dismissed" };
  if (mockMode) {
    const endpoint = "https://fcm.googleapis.com/fcm/send/mock-device";
    const r = await call("/api/push/subscribe", { method: "POST", body: { endpoint, enable: true } });
    sessionStorage.setItem(MOCK_PUSH, endpoint);
    return { ok: true, devices: r.devices };
  }
  const { key } = await call("/api/push/key");
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(key) });
  try {
    // enable: true: this explicit turn-on also turns receiving on for the account (the re-claim does not).
    const r = await call("/api/push/subscribe", { method: "POST", body: { endpoint: sub.endpoint, enable: true } });
    return { ok: true, devices: r.devices };
  } catch (e) {
    // The server refused it: do not leave a browser subscription nobody will use.
    await sub.unsubscribe().catch(() => {});
    throw e;
  }
}

/** Unsubscribe this device (browser and server). */
export async function disablePush() {
  if (mockMode) {
    let endpoint = null;
    try {
      endpoint = sessionStorage.getItem(MOCK_PUSH);
    } catch {
      /* storage blocked */
    }
    sessionStorage.removeItem(MOCK_PUSH);
    if (endpoint) await call("/api/push/subscribe", { method: "DELETE", body: { endpoint } });
    return;
  }
  if (!("serviceWorker" in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration("/");
  const sub = await reg?.pushManager?.getSubscription();
  if (!sub) return;
  const endpoint = sub.endpoint;
  await sub.unsubscribe().catch(() => {});
  await call("/api/push/subscribe", { method: "DELETE", body: { endpoint } });
}
