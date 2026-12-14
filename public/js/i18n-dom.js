// Static pages (admin, setup, privacy) carry keys, not text: a data-i18n attribute (a catalogue key) fills the element's text,
// data-i18n-attr ("aria-label:<key>;placeholder:<key>") fills attributes. A {name} in the string is replaced
// by the element's own child with data-slot="name" (e.g. a left-to-right span), so word order can
// differ per language without innerHTML.
import { applyDocumentLang, t } from "./i18n.js";

/** @param {ParentNode} [root] */
export function applyI18n(root = document) {
  if (root === document) {
    applyDocumentLang();
    const title = document.querySelector("title[data-i18n]");
    if (title) document.title = t(/** @type {HTMLElement} */ (title).dataset.i18n ?? "");
  }
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll("[data-i18n]"))) {
    const text = t(el.dataset.i18n ?? "");
    const slots = new Map([...el.querySelectorAll(":scope > [data-slot]")].map((c) => [/** @type {HTMLElement} */ (c).dataset.slot, c]));
    if (!slots.size) {
      el.textContent = text;
      continue;
    }
    const parts = text.split(/\{(\w+)\}/);
    el.replaceChildren(...parts.map((p, i) => (i % 2 ? slots.get(p) ?? `{${p}}` : p)));
  }
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll("[data-i18n-attr]"))) {
    for (const pair of (el.dataset.i18nAttr ?? "").split(";")) {
      const [attr, key] = pair.split(":").map((s) => s.trim());
      if (attr && key) el.setAttribute(attr, t(key));
    }
  }
}
