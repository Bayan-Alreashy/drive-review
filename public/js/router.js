// Client router: history.pushState + one view mounted in <main> at a time.
// A view is `(root, ctx) => cleanup | void | Promise<cleanup | void>`.
import { renderHome } from "./views/home.js";
import { renderFolder } from "./views/folder.js";
import { renderFolderNotes } from "./views/folder-notes.js";
import { renderWatch } from "./views/watch.js";
import { renderNotFound } from "./views/not-found.js";
import { renderLinks } from "./views/links.js";
import { renderNotifications } from "./views/notifications.js";

const DRIVE_ID = "([A-Za-z0-9_-]{10,100})";
const ROUTES = [
  { re: /^\/$/, view: renderHome },
  { re: new RegExp(`^/f/${DRIVE_ID}/?$`), view: renderFolder },
  { re: new RegExp(`^/f/${DRIVE_ID}/notes/?$`), view: renderFolderNotes },
  { re: new RegExp(`^/v/${DRIVE_ID}/?$`), view: renderWatch },
  { re: /^\/links\/?$/, view: renderLinks },
  { re: /^\/notifications\/?$/, view: renderNotifications },
];

/** Paths the SPA must never handle itself (server routes and the admin app). */
const SERVER_PATHS = /^\/(api|auth|admin)(\/|$)/;

/** @type {HTMLElement} */
let root;
let cleanup = null;
let controller = null;

/**
 * @param {string} path  e.g. "/v/abc?t=12"
 * @param {{ replace?: boolean, state?: any }} [o]
 */
export function navigate(path, o = {}) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin || SERVER_PATHS.test(url.pathname)) {
    location.assign(url.href);
    return;
  }
  const target = url.pathname + url.search + url.hash;
  if (o.replace) history.replaceState(o.state ?? null, "", target);
  else history.pushState(o.state ?? null, "", target);
  render();
}

/** Update the query string without re-rendering (e.g. the ?t= of the current video). */
export function setQuery(params) {
  const url = new URL(location.href);
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined || v === "") url.searchParams.delete(k);
    else url.searchParams.set(k, String(v));
  }
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
}

async function render() {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  try {
    if (typeof cleanup === "function") cleanup();
  } catch (e) {
    console.error(e);
  }
  cleanup = null;

  const path = location.pathname;
  let view = renderNotFound;
  let params = [];
  for (const r of ROUTES) {
    const m = r.re.exec(path);
    if (m) {
      view = r.view;
      params = m.slice(1);
      break;
    }
  }
  root.replaceChildren();
  root.dataset.view = view.name;
  window.scrollTo(0, 0);
  const ctx = { params, query: new URLSearchParams(location.search), state: history.state, signal };
  // Listeners such as the header bell's unread count (js/notify.js).
  window.dispatchEvent(new Event("dr:navigate"));
  try {
    const c = await view(root, ctx);
    if (signal.aborted) {
      if (typeof c === "function") c();
    } else cleanup = c;
  } catch (e) {
    if (!signal.aborted) console.error(e);
  }
}

function onClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (!a || a.target || a.hasAttribute("download") || a.dataset.external !== undefined) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin || SERVER_PATHS.test(url.pathname)) return;
  e.preventDefault();
  if (url.pathname + url.search === location.pathname + location.search) return;
  navigate(url.pathname + url.search + url.hash, { state: a.dataset.state ? JSON.parse(a.dataset.state) : null });
}

/** @param {HTMLElement} main */
export function startRouter(main) {
  root = main;
  document.addEventListener("click", onClick);
  window.addEventListener("popstate", () => render());
  render();
}
