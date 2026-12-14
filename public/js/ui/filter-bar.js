// Tag select + "Filter" dropdown, shared by the folder page and the folder's notes page.
// Each group in the dropdown holds one choice; pressing the chosen item turns it off.
// "No notes" turns the note filters off.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { t } from "../i18n.js";

/** [title, key, [value, label][]] */
const GROUPS = [
  [t("filter.groupHas"), "has", [["yes", t("filter.hasYes")], ["no", t("filter.hasNo")]]],
  [t("filter.groupStatus"), "status", [["open", t("filter.open")], ["done", t("filter.done")]]],
  [t("filter.groupPriority"), "urgent", [[true, t("filter.urgent")]]],
  [t("filter.groupDate"), "when", [["today", t("filter.today")], ["yesterday", t("filter.yesterday")]]],
  [t("filter.groupKind"), "kind", [["audio", t("filter.audio")], ["text", t("filter.text")]]],
];

let seq = 0;

/**
 * @param {{ view: any, tags: { id: string, name: string }[], withHas: boolean, onChange: (view: any) => void }} o
 * @returns {{ el: HTMLElement, set: (view: any) => void }}
 */
export function createFilterBar(o) {
  let view = o.view;
  const groups = GROUPS.filter(([, key]) => o.withHas || key !== "has");

  const tagSelect = h("select", { class: "field field--sm", "aria-label": t("filter.byTag") });
  tagSelect.addEventListener("change", () => o.onChange({ ...view, tag: tagSelect.value }));

  const panelId = `filter-menu-${++seq}`;
  const label = h("span", {}, t("filter.button"));
  const btn = h(
    "button",
    { type: "button", class: "field field--sm filter-btn", "aria-haspopup": "true", "aria-expanded": "false", "aria-controls": panelId },
    label,
    h("span", { class: "filter-btn__chev", "aria-hidden": "true" }, icon("caretDown", { size: 14 })),
  );
  const panel = h("div", { class: "menu__panel filter-menu", id: panelId, hidden: true });
  const menu = h("div", { class: "menu filter-dd" }, btn, panel);
  const el = h("div", { class: "view-bar__filters" }, tagSelect, menu);

  const close = () => {
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", outside, true);
    document.removeEventListener("keydown", onKey);
  };
  const outside = (e) => {
    if (!menu.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === "Escape") {
      close();
      btn.focus();
    }
  };
  btn.addEventListener("click", () => {
    if (!panel.hidden) return close();
    panel.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", onKey);
  });

  function draw() {
    const noNotes = view.has === "no";
    let count = 0;
    mount(
      panel,
      groups.map(([title, key, items]) =>
        h(
          "div",
          { class: "filter-menu__group", role: "group", "aria-label": title },
          h("p", { class: "filter-menu__title" }, title),
          items.map(([value, text]) => {
            const on = view[key] === value;
            if (on) count++;
            const off = value === true ? false : "";
            return h(
              "button",
              {
                type: "button",
                class: `menu__item filter-menu__item${key === "urgent" ? " is-red" : ""}`,
                "aria-pressed": String(on),
                disabled: noNotes && key !== "has",
                onclick: () => o.onChange({ ...view, [key]: on ? off : value }),
              },
              h("span", { class: "filter-menu__check", "aria-hidden": "true" }, on ? icon("check", { size: 16 }) : null),
              text,
            );
          }),
        ),
      ),
    );
    mount(label, count ? t("filter.buttonCount", { n: count }) : t("filter.button"));
    btn.classList.toggle("is-active", count > 0);

    const known = o.tags.some((tag) => tag.id === view.tag);
    mount(
      tagSelect,
      h("option", { value: "" }, t("filter.allTags")),
      o.tags.map((tag) => h("option", { value: tag.id }, tag.name)),
      view.tag && !known ? h("option", { value: view.tag }, t("filter.missingTag")) : null,
    );
    tagSelect.value = view.tag;
    tagSelect.disabled = noNotes;
  }

  draw();
  return {
    el,
    set(v) {
      view = v;
      draw();
    },
  };
}
