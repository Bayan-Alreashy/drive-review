// «…» menu: a small popover of actions under a button (edit, delete …). Closes on choice, outside click or Escape.
import { h } from "../dom.js";
import { icon } from "../icons.js";

let seq = 0;

/**
 * @param {{ label: string, items: { label: string, icon?: string, danger?: boolean, onSelect: () => void }[] }} o
 * @returns {HTMLElement}
 */
export function moreMenu(o) {
  const id = `more-${++seq}`;
  const btn = h(
    "button",
    { type: "button", class: "icon-btn icon-btn--sm", "aria-label": o.label, title: o.label, "aria-haspopup": "true", "aria-expanded": "false", "aria-controls": id },
    icon("more", { size: 18 }),
  );
  const panel = h(
    "div",
    { class: "menu__panel menu__panel--small", id, role: "menu", hidden: true },
    o.items.map((it) =>
      h(
        "button",
        {
          type: "button",
          role: "menuitem",
          class: `menu__item${it.danger ? " menu__item--danger" : ""}`,
          onclick: () => {
            close();
            it.onSelect();
          },
        },
        it.icon ? icon(it.icon, { size: 18 }) : null,
        it.label,
      ),
    ),
  );
  const wrap = h("div", { class: "menu more" }, btn, panel);
  const items = () => /** @type {HTMLElement[]} */ ([...panel.querySelectorAll(".menu__item")]);
  function close(focus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside, true);
    document.removeEventListener("keydown", onKey);
    if (focus) btn.focus();
  }
  function outside(e) {
    if (!wrap.contains(e.target)) close();
  }
  function onKey(e) {
    if (e.key === "Escape") return close(true);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const list = items();
      const i = list.indexOf(/** @type {HTMLElement} */ (document.activeElement));
      const next = e.key === "ArrowDown" ? (i + 1) % list.length : (i - 1 + list.length) % list.length;
      list[next]?.focus();
    }
  }
  btn.addEventListener("click", () => {
    if (!panel.hidden) return close();
    panel.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", onKey);
    items()[0]?.focus();
  });
  return wrap;
}
