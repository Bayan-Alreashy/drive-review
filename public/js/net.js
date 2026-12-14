// Every UI request goes through `call()`. Normally it is `api()` from api.js;
// in dev mock mode (?mock=1) it is answered by fixtures in js/mock/.
//
// Mock modes (remembered for the tab in sessionStorage["dr.mock"]):
//   ?mock=1       signed in as host
//   ?mock=member  signed in as a member (can only edit/delete own notes)
//   ?mock=editor  signed in as an editor
//   ?mock=anon    not signed in (send asks for a name; the fake Google sign-in returns as host)
//   ?mock=guest   wrote without an account on this device
//   ?mock=0       back to the real API
import { api, loginUrl } from "./api.js";

const KEY = "dr.mock";

function readMode() {
  // Dev only: a shared link with ?mock=1 must never show fake data in production.
  if (!["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) return null;
  let mode = null;
  try {
    const q = new URLSearchParams(location.search).get("mock");
    if (q === "0") sessionStorage.removeItem(KEY);
    else if (q) sessionStorage.setItem(KEY, q);
    mode = sessionStorage.getItem(KEY);
  } catch {
    /* storage blocked */
  }
  return mode && ["1", "member", "editor", "anon", "guest"].includes(mode) ? mode : null;
}

/** null in production; "1" | "member" | "anon" in mock mode. */
export const mockMode = readMode();

let server = null;

/**
 * Same signature as api() from api.js.
 * @param {string} path
 * @param {Parameters<typeof api>[1]} [opts]
 */
export async function call(path, opts = {}) {
  if (!mockMode) return api(path, opts);
  server ??= await import("./mock/server.js");
  return server.handle(path, opts);
}

/** Send the browser to Google sign-in and come back to `returnTo`. */
export function goToLogin(returnTo = location.pathname + location.search) {
  if (mockMode) {
    // Fake round trip: become signed in and reload the return page.
    sessionStorage.setItem(KEY, "1");
    location.assign(returnTo);
    return;
  }
  location.assign(loginUrl(returnTo));
}

/** Mock-only: sign out locally. */
export function mockSignOut() {
  if (mockMode) sessionStorage.setItem(KEY, "anon");
}

export function streamUrl(videoId) {
  return mockMode ? "" : `/api/videos/${encodeURIComponent(videoId)}/stream`;
}

export function thumbnailUrl(videoId) {
  if (!mockMode) return `/api/videos/${encodeURIComponent(videoId)}/thumbnail`;
  // A generated placeholder frame (data: URLs are allowed by the CSP).
  const hue = [...videoId].reduce((a, c) => a + c.charCodeAt(0), 0) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 45% 42%)"/><stop offset="1" stop-color="hsl(${(hue + 50) % 360} 50% 22%)"/></linearGradient></defs><rect width="160" height="90" fill="url(#g)"/><circle cx="118" cy="30" r="14" fill="hsl(${hue} 70% 80%)" opacity=".5"/><path d="M0 90 L55 45 L90 72 L115 55 L160 90Z" fill="#000" opacity=".25"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
