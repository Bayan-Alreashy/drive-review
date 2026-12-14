// Minimal service worker: caches the app shell only, and shows Web Push notifications.
// /api/*, /auth/*, /admin and /u/* are never cached or even intercepted.
const VERSION = "dr-shell-v16";
// Self-hosted fonts (/fonts/*.woff2, ~290 KB) are not in SHELL: they are cached the first time a page
// uses them, in their own cache that survives shell updates (the files never change in place).
const FONTS = "dr-fonts-v1";
const SHELL = [
  "/",
  "/index.html",
  "/css/tokens.css",
  "/css/app.css",
  "/css/audio.css",
  "/js/audio/player.js",
  "/js/app.js",
  "/js/api.js",
  "/js/i18n.js",
  "/js/lang/ar.js",
  "/js/lang/en.js",
  "/js/lang-boot.js",
  "/js/lang-switch.js",
  "/js/net.js",
  "/js/router.js",
  "/js/dom.js",
  "/js/icons.js",
  "/js/session.js",
  "/js/history.js",
  "/js/format.js",
  "/js/ui/header.js",
  "/js/brand.js",
  "/js/ui/feedback.js",
  "/js/ui/share-link.js",
  "/js/share-url.js",
  "/js/ui/preview-link.js",
  "/js/preview-request.js",
  "/js/ui/guest-sheet.js",
  "/js/search-text.js",
  "/js/note-filters.js",
  "/js/ui/filter-bar.js",
  "/js/views/home.js",
  "/js/views/folder.js",
  "/js/views/folder-notes.js",
  "/js/views/watch.js",
  "/js/views/watch-notes.js",
  "/js/views/watch-compose.js",
  "/js/views/watch-player.js",
  "/js/ui/menu.js",
  "/js/ui/people.js",
  "/js/views/note-replies.js",
  "/js/views/not-found.js",
  "/js/views/links.js",
  "/js/link-parse.js",
  "/js/link-templates.js",
  "/js/notify.js",
  "/js/notify-helpers.js",
  "/js/views/notifications.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/favicon-32.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== FONTS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isPrivate(url) {
  return url.pathname.startsWith("/api/") || url.pathname === "/api" ||
    url.pathname.startsWith("/auth/") || url.pathname === "/auth" ||
    url.pathname.startsWith("/admin") ||
    url.pathname.startsWith("/u/");
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || isPrivate(url)) return; // network only, untouched

  // Page navigations: network first (fresh HTML), fall back to the cached shell offline.
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).catch(() => caches.match("/index.html")));
    return;
  }
  // Fonts: cache first (cached on first use).
  if (url.pathname.startsWith("/fonts/") && url.pathname.endsWith(".woff2")) {
    event.respondWith(
      caches.open(FONTS).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok && res.type === "basic") cache.put(req, res.clone());
        return res;
      }),
    );
    return;
  }
  // Static shell files: network first so fixes apply at once; the cache is only
  // the offline fallback. Only files listed in SHELL are touched.
  if (!SHELL.includes(url.pathname)) return;
  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      try {
        const res = await fetch(req);
        if (res.ok && res.type === "basic") cache.put(req, res.clone());
        return res;
      } catch {
        return (await cache.match(req)) ?? Response.error();
      }
    }),
  );
});

// ---------------------------------------------------------------- Web Push
// Pushes carry no payload: ask the server what to show (docs/API.md "Notifications").

const FALLBACK_PATH = "/notifications";

/**
 * Fallback texts for a push, per language: the same strings as "push.title", "push.signIn" and
 * "push.fallback" in /js/lang/*.js (test/i18n.test.js checks). The page registers /sw.js?lang=xx.
 */
const PUSH_TEXTS = {
  ar: { title: "أداة المراجعة", signIn: "سجّل الدخول لترى إشعاراتك", fallback: "لديك إشعار جديد" },
  en: { title: "Review tool", signIn: "Sign in to see your notifications", fallback: "You have a new notification" },
};
const SW_LANG = new URL(self.location.href).searchParams.get("lang") === "en" ? "en" : "ar";
const PUSH_TEXT = PUSH_TEXTS[SW_LANG];

/** Same rule as safePath() in /js/notify-helpers.js: a same-origin path or FALLBACK_PATH. */
function safePath(url) {
  if (typeof url !== "string" || !url || url.length > 2000 || !url.startsWith("/") || url.startsWith("//") || url.includes("\\")) {
    return FALLBACK_PATH;
  }
  try {
    const u = new URL(url, self.location.origin);
    if (u.origin !== self.location.origin) return FALLBACK_PATH;
    const path = u.pathname + u.search + u.hash;
    // "/.//evil.com" normalises to "//evil.com": protocol-relative, another origin once used as a link.
    if (path.startsWith("//") || path.startsWith("/\\")) return FALLBACK_PATH;
    return path;
  } catch {
    return FALLBACK_PATH;
  }
}

/** Same as pushView() in /js/notify-helpers.js. */
function pushView(status, d, T = PUSH_TEXT) {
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
/** Same as pickTab() in /js/notify-helpers.js. */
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

/** Same rule as sessionTag() in /js/notify-helpers.js: one tag per session, so they replace each other. */
function sessionTag(path, serverTag) {
  const m = /^\/(f|v)\/([A-Za-z0-9_-]{10,100})(\/|$|\?)/.exec(path);
  if (m) return `dr-${m[1]}-${m[2]}`;
  return typeof serverTag === "string" && /^[\w-]{1,80}$/.test(serverTag) ? serverTag : "dr-notifications";
}


self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let status = 0;
      let d = null;
      try {
        const res = await fetch("/api/notifications/latest", { credentials: "same-origin", cache: "no-store" });
        status = res.status;
        if (res.ok) d = await res.json();
      } catch {
        /* offline: show the fallback */
      }
      const v = pushView(status, d);
      const url = safePath(v.url);
      // Always show something: a push without a notification is penalised by the browser.
      await self.registration.showNotification(v.title, {
        body: v.body,
        tag: sessionTag(url, d && d.tag),
        renotify: true,
        data: { url },
        icon: "/icons/icon-192.png",
        badge: "/icons/favicon-32.png",
        lang: "ar",
        dir: "rtl",
      });
      // Nobody is signed in here any more: stop this device's pushes (the server drops the endpoint on 404/410).
      if (v.signedOut) {
        try {
          await (await self.registration.pushManager.getSubscription())?.unsubscribe();
        } catch {
          /* best effort */
        }
      }
      // Open tabs refresh the bell's count.
      const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of tabs) c.postMessage({ type: "dr:pushed" });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = safePath(event.notification.data && event.notification.data.url);
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const pick = pickTab(tabs, target, self.location.origin);
      if (pick && pick.exact) return pick.tab.focus();
      if (pick) {
        // The app routes in place (keeps drafts); see the message listener in /js/app.js.
        await pick.tab.focus();
        pick.tab.postMessage({ type: "dr:open", url: path });
        return;
      }
      return self.clients.openWindow(target);
    })(),
  );
});

// The browser replaced the subscription (expired keys): register the new endpoint, drop the old one.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const headers = { "Content-Type": "application/json", "X-Requested-With": "drive-review" };
      const old = event.oldSubscription && event.oldSubscription.endpoint;
      let sub = event.newSubscription;
      if (!sub) {
        const r = await fetch("/api/push/key", { credentials: "same-origin" });
        if (!r.ok) return;
        const { key } = await r.json();
        const s = String(key).replace(/-/g, "+").replace(/_/g, "/");
        const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
        sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: Uint8Array.from(bin, (ch) => ch.charCodeAt(0)),
        });
      }
      await fetch("/api/push/subscribe", { method: "POST", credentials: "same-origin", headers, body: JSON.stringify({ endpoint: sub.endpoint }) });
      if (old && old !== sub.endpoint) {
        await fetch("/api/push/subscribe", { method: "DELETE", credentials: "same-origin", headers, body: JSON.stringify({ endpoint: old }) });
      }
    })().catch(() => {}),
  );
});
