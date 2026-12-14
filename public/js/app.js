// Entry point: language, session, header, router, service worker.
import { applyDocumentLang, getLang, t } from "./i18n.js";
import { startLangSync } from "./lang-switch.js";
import { loadSession } from "./session.js";
import { renderHeader } from "./ui/header.js";
import { startRouter, navigate } from "./router.js";
import { mockMode } from "./net.js";
import { refreshUnread, startUnreadWatch } from "./notify.js";
import { safePath } from "./notify-helpers.js";

const header = /** @type {HTMLElement} */ (document.getElementById("app-header"));
const main = /** @type {HTMLElement} */ (document.getElementById("main"));

// The static shell in index.html is Arabic; put it in the device's language before anything waits.
applyDocumentLang();
document.title = t("app.name");
const skip = document.querySelector(".skip-link");
if (skip) skip.textContent = t("app.skip");
const shellLoading = main.querySelector(".state--loading > span:last-child");
if (shellLoading) shellLoading.textContent = t("common.loading");

await loadSession();
renderHeader(header);
startRouter(main);
startUnreadWatch();
startLangSync();

if ("serviceWorker" in navigator && !mockMode && window.isSecureContext) {
  // ?lang= gives the worker its fallback texts (it cannot read localStorage); a switch re-registers it.
  navigator.serviceWorker.register(`/sw.js?lang=${getLang()}`, { scope: "/" }).catch(() => {
    /* offline shell is optional */
  });
}

// The service worker tells open tabs about a push (refresh the bell) and asks one of them
// to open a notification's page in place (keeps the app and its drafts).
if ("serviceWorker" in navigator && !mockMode) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.origin && e.origin !== location.origin) return;
    const d = e.data;
    if (!d || typeof d !== "object") return;
    if (d.type === "dr:pushed") refreshUnread(true);
    if (d.type === "dr:open") navigate(safePath(d.url, location.origin));
  });
}
