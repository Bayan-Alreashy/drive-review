// Message templates for the /links page. Built-in ones plus the person's own, saved on this
// device only: localStorage["dr-link-templates"], at most 10, newest first.
import { t } from "./i18n.js";

export const TEMPLATES_KEY = "dr-link-templates";
export const MAX_TEMPLATES = 10;
export const MAX_NOTE = 120;
/** Built-in messages, in the interface language. */
export const BUILT_IN = [t("links.tplFirst"), t("links.tplDone"), t("links.tplFinal")];

/** @param {Pick<Storage, "getItem">} [store] @returns {string[]} */
export function readTemplates(store = globalThis.localStorage) {
  try {
    const v = JSON.parse(store.getItem(TEMPLATES_KEY) || "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((x) => typeof x === "string" && x.trim() && x.length <= MAX_NOTE).slice(0, MAX_TEMPLATES);
  } catch {
    return [];
  }
}

/** @param {string[]} list @param {Pick<Storage, "setItem">} [store] */
function write(list, store = globalThis.localStorage) {
  try {
    store.setItem(TEMPLATES_KEY, JSON.stringify(list.slice(0, MAX_TEMPLATES)));
    return true;
  } catch {
    return false;
  }
}

/**
 * Saves a template. Returns "saved", "exists" (built-in or already saved), "full", "empty" or "failed".
 * @param {string} text @param {Pick<Storage, "getItem" | "setItem">} [store]
 */
export function saveTemplate(text, store = globalThis.localStorage) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!t || t.length > MAX_NOTE) return "empty";
  const list = readTemplates(store);
  if (BUILT_IN.includes(t) || list.includes(t)) return "exists";
  if (list.length >= MAX_TEMPLATES) return "full";
  return write([t, ...list], store) ? "saved" : "failed";
}

/** @param {string} text @param {Pick<Storage, "getItem" | "setItem">} [store] */
export function removeTemplate(text, store = globalThis.localStorage) {
  write(readTemplates(store).filter((x) => x !== text), store);
}
