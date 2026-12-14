// Small DOM helpers shared by the admin screens. Text only, never innerHTML.
import { errorText, t as tr } from "/js/i18n.js";

/** @param {string} id */
export const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * Creates an element with text and attributes.
 * @param {string} tag @param {Record<string, string>} [attrs] @param {(Node|string)[]} [children]
 */
export function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "text") e.textContent = v;
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

/** Shows a message in a .msg element. @param {HTMLElement} box @param {string} text @param {"ok"|"error"} kind */
export function say(box, text, kind = "ok") {
  box.textContent = text;
  box.className = `msg ${kind}`;
  box.setAttribute("role", kind === "error" ? "alert" : "status");
}

/** @param {HTMLElement} box @param {unknown} err */
export function sayError(box, err) {
  say(box, errorText(err), "error");
}

/** @param {HTMLElement} box */
export function clear(box) {
  box.textContent = "";
}

/**
 * Disables the button while `fn` runs and shows a busy label.
 * @param {HTMLButtonElement} btn @param {() => Promise<void>} fn
 */
export async function busy(btn, fn, label = tr("admin.working")) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try {
    await fn();
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/** Copies text to the clipboard. @param {string} text */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const t = document.createElement("textarea");
    t.value = text;
    t.setAttribute("readonly", "");
    t.className = "ltr";
    document.body.append(t);
    t.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    t.remove();
    return ok;
  }
}

/**
 * A code box with a copy button. @param {string} value
 * @returns {HTMLElement}
 */
export function copyBox(value) {
  const code = el("code", { class: "ltr", text: value });
  const btn = /** @type {HTMLButtonElement} */ (el("button", { type: "button", text: tr("common.copy") }));
  btn.addEventListener("click", async () => {
    const ok = await copyText(value);
    btn.textContent = ok ? tr("admin.copiedTick") : tr("admin.copyByHand");
    setTimeout(() => (btn.textContent = tr("common.copy")), 2000);
  });
  return el("div", { class: "copy-box" }, [code, btn]);
}

/** Reads a picked file as text, refusing anything over `max` bytes. @param {File} file */
export function readFileText(file, max = 10 * 1024) {
  if (file.size > max) return Promise.reject({ code: "too_large" });
  return file.text();
}

/** Two-line explanation shown with the service-account email. */
export function shareHelp() {
  return el("div", {}, [
    el("p", { text: tr("admin.shareHelp1") }),
    el("p", { class: "muted", text: tr("admin.shareHelp2") }),
  ]);
}

export function formatBytes(n) {
  if (typeof n !== "number" || !isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
