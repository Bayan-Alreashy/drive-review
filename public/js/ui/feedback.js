// Shared states and feedback: toasts, loading, empty, error (with the not_shared and not_trusted help).
import { h, ltr } from "../dom.js";
import { icon } from "../icons.js";
import { errorText, t } from "../i18n.js";
import { call } from "../net.js";
import { getConfig, getUser } from "../session.js";

/** First-strong isolate around a name or address inserted into a sentence (FSI … PDI). */
const iso = (s) => `\u2068${s}\u2069`;

/** @param {string} message @param {{ kind?: "ok" | "error" | "info", ms?: number }} [o] */
export function toast(message, o = {}) {
  const region = document.getElementById("toasts");
  if (!region) return;
  const kind = o.kind ?? "info";
  const el = h(
    "div",
    { class: `toast toast--${kind}`, role: kind === "error" ? "alert" : null },
    icon(kind === "ok" ? "check" : kind === "error" ? "alert" : "circle", { size: 18 }),
    h("span", null, message),
  );
  region.appendChild(el);
  requestAnimationFrame(() => el.classList.add("is-in"));
  const close = () => {
    el.classList.remove("is-in");
    setTimeout(() => el.remove(), 250);
  };
  setTimeout(close, o.ms ?? (kind === "error" ? 5000 : 2600));
}

/** Toast with errorText(err). Returns the text. */
export function toastError(err) {
  const msg = errorText(err);
  toast(msg, { kind: "error" });
  return msg;
}

export function loadingState(text = t("common.loading")) {
  return h("div", { class: "state state--loading", role: "status" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", null, text));
}

/** @param {{ icon?: string, title: string, text?: string, action?: Node | null }} o */
export function emptyState(o) {
  return h(
    "div",
    { class: "state state--empty" },
    h("span", { class: "state__icon" }, icon(o.icon ?? "circle", { size: 28 })),
    h("p", { class: "state__title" }, o.title),
    o.text ? h("p", { class: "state__text" }, o.text) : null,
    o.action ?? null,
  );
}

/** Copies text; returns true on success. Works without the async clipboard API too. */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h("textarea", { class: "visually-hidden", readonly: true, "aria-hidden": "true" });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

/**
 * Copy button that flips to "copied" for a moment.
 * @param {() => string} getText @param {{ label?: string, cls?: string }} [o]
 */
export function copyButton(getText, o = {}) {
  const label = o.label ?? t("common.copy");
  const text = h("span", null, label);
  const ic = h("span", { class: "btn__icon" }, icon("copy", { size: 18 }));
  const btn = h("button", { type: "button", class: o.cls ?? "btn btn--secondary" }, ic, text);
  let timer = 0;
  btn.addEventListener("click", async () => {
    const ok = await copyText(getText());
    clearTimeout(timer);
    text.textContent = ok ? t("common.copied") : t("common.copyFailed");
    ic.replaceChildren(icon(ok ? "check" : "alert", { size: 18 }));
    btn.classList.toggle("is-done", ok);
    timer = window.setTimeout(() => {
      text.textContent = label;
      ic.replaceChildren(icon("copy", { size: 18 }));
      btn.classList.remove("is-done");
    }, 1800);
  });
  return btn;
}

export function serviceEmailFrom(err) {
  const d = err && typeof err === "object" ? err.data : null;
  return (
    (d && typeof d === "object" && (d.error?.serviceAccountEmail || d.serviceAccountEmail)) ||
    getConfig().serviceAccountEmail ||
    ""
  );
}

/**
 * Error block. For `not_shared` the server sends the service-account email to the host only: the host
 * gets it, a copy button, and how to share the folder with it; everyone else "ask whoever sent the link".
 * @param {any} err
 * @param {{ retry?: () => void, driveUrl?: string, compact?: boolean }} [o]
 */
export function errorState(err, o = {}) {
  const code = err?.code;
  const box = h("div", { class: `state state--error${o.compact ? " state--compact" : ""}`, role: "alert" });
  box.append(h("span", { class: "state__icon" }, icon("alert", { size: 26 })), h("p", { class: "state__title" }, errorText(err)));

  if (code === "not_shared") {
    const email = serviceEmailFrom(err);
    if (email) {
      box.querySelector(".state__title").textContent = t("err.not_shared_host");
      box.append(
        h(
          "div",
          { class: "share-help" },
          h("p", { class: "share-help__label" }, t("share.label")),
          h("div", { class: "share-help__email" }, ltr(email, "mono"), copyButton(() => email, { label: t("share.copyEmail"), cls: "btn btn--secondary btn--sm" })),
          h(
            "ol",
            { class: "share-help__steps" },
            h("li", null, t("share.step1")),
            h("li", null, t("share.step2")),
          ),
        ),
      );
    }
  }

  const actions = h("div", { class: "state__actions" });
  if (code === "not_trusted") untrustedHelp(err, box, actions);
  if (o.retry) actions.append(h("button", { type: "button", class: "btn btn--primary", onclick: o.retry }, icon("refresh", { size: 18 }), t("common.retry")));
  if (o.driveUrl) actions.append(driveLink(o.driveUrl, { cls: "btn btn--secondary" }));
  if (actions.childNodes.length) box.append(actions);
  return box;
}

/**
 * not_trusted: the server says, from the signed-in session, what this person may do. Registered staff
 * (the host, editors) get "Trust this folder" (the same endpoint as the admin page), confirmed in a
 * second step that names the folder and its Drive owner. When the item's
 * folder can't be read, the host gets a pointer to settings and other staff a hint to open the folder's
 * link; everyone else gets the host's email, already masked by the server.
 */
function untrustedHelp(err, box, actions) {
  const e = err?.data?.error ?? {};
  if (e.canTrust === true) {
    const folder = e.trustFolder && typeof e.trustFolder.id === "string" ? e.trustFolder : null;
    if (!folder) {
      // The settings page is the host's only; the server still decides who may do what.
      const host = getUser()?.role === "host";
      box.append(h("p", { class: "state__text" }, t(host ? "trust.noFolder" : "trust.noFolderStaff")));
      if (host) actions.append(h("a", { class: "btn btn--secondary", href: "/admin/" }, icon("settings", { size: 18 }), t("header.settings")));
      return;
    }
    box.append(h("p", { class: "state__text" }, t("trust.folder", { name: iso(folder.name || folder.id) })));
    // Two steps: the folder may come from a link someone sent, so the page first says what trusting
    // means and whose folder it is, and only an explicit "Yes" adds it.
    const btn = h("button", { type: "button", class: "btn btn--primary" }, icon("folder", { size: 18 }), t("trust.action"));
    btn.addEventListener("click", () => {
      const owner = typeof folder.owner === "string" && folder.owner ? folder.owner : null;
      const yes = h("button", { type: "button", class: "btn btn--primary" }, icon("check", { size: 18 }), t("trust.confirmYes"));
      const no = h("button", { type: "button", class: "btn btn--secondary" }, t("common.cancel"));
      const panel = h(
        "div",
        { class: "trust-confirm", role: "group", "aria-label": t("trust.action") },
        h("p", { class: "state__text" }, t("trust.confirm", { name: iso(folder.name || folder.id) })),
        h("p", { class: "state__text" }, owner ? t("trust.owner", { email: iso(owner) }) : t("trust.ownerUnknown")),
        h("div", { class: "state__actions" }, yes, no),
      );
      btn.hidden = true;
      box.insertBefore(panel, actions);
      yes.focus();
      no.addEventListener("click", () => {
        panel.remove();
        btn.hidden = false;
        btn.focus();
      });
      yes.addEventListener("click", async () => {
        yes.disabled = true;
        try {
          await call("/api/admin/trusted-folders", { method: "POST", body: { folderUrl: folder.id } });
          location.reload();
        } catch (err2) {
          yes.disabled = false;
          toastError(err2);
        }
      });
    });
    actions.append(btn);
    return;
  }
  if (typeof e.ownerContact === "string" && e.ownerContact) {
    box.append(h("p", { class: "state__text" }, t("trust.contact", { email: iso(e.ownerContact) })));
  }
}

/** "Open in Drive" link. Always a new tab without opener/referrer. */
export function driveLink(url, o = {}) {
  const safe = typeof url === "string" && url.startsWith("https://drive.google.com/") ? url : "https://drive.google.com/";
  return h(
    "a",
    {
      href: safe,
      target: "_blank",
      rel: "noopener noreferrer",
      class: o.cls ?? "btn btn--secondary",
      "aria-label": o.iconOnly ? o.label ?? t("drive.open") : null,
      title: o.iconOnly ? o.label ?? t("drive.open") : null,
    },
    icon("drive", { size: 18 }),
    o.iconOnly ? null : h("span", null, o.label ?? t("drive.open")),
  );
}
