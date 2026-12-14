// Notes panel: status tabs, tag chips, the note cards, status toggle, edit/delete («…» menu),
// multi-select delete. Layout: docs/design/DESIGN.md "Watch page blocks" and "Note card".
import { h, mount, ltr } from "../dom.js";
import { icon } from "../icons.js";
import { t as tr } from "../i18n.js";
import { clock, formatTime, formatRelative, countNotes } from "../format.js";
import { emptyState } from "../ui/feedback.js";
import { moreMenu } from "../ui/menu.js";
import { personAvatar } from "../ui/people.js";
import { createReplies } from "./note-replies.js";

const STATUSES = /** @type {const} */ ([
  ["", tr("notes.tabAll")],
  ["open", tr("note.open")],
  ["done", tr("note.done")],
]);

/**
 * @param {{
 *   onSeek: (note: any) => void,
 *   onToggleStatus: (note: any) => Promise<void>,
 *   onEdit: (note: any, body: string) => Promise<boolean>,
 *   onDelete: (note: any) => Promise<void>,
 *   onDeleteMany: (ids: string[]) => Promise<boolean>,
 *   onRefresh: () => void,
 *   onReplyChange: (note: any) => void,
 *   renderAudio: (note: any) => HTMLElement,
 * }} o
 */
export function createNotesPanel(o) {
  /** @type {any[]} */
  let notes = [];
  /** @type {any[]} */
  let tags = [];
  const filter = { tag: "", status: "" };
  let selecting = false;
  const selected = new Set();
  let editingId = null;
  /** Text of the note being edited and whether to focus it on the next draw (so a redraw keeps both). */
  let editDraft = "";
  let editFocus = false;
  let activeId = null;
  const replies = createReplies({ onChange: (n) => o.onReplyChange(n), redraw: () => draw() });

  const title = h("h2", { class: "notes__title", id: "notes-title" }, tr("notes.title"));
  const count = h("span", { class: "notes__count" });
  const refreshBtn = h(
    "button",
    { type: "button", class: "icon-btn", "aria-label": tr("notes.refreshLabel"), title: tr("notes.refresh"), onclick: () => o.onRefresh() },
    icon("refresh", { size: 18 }),
  );
  const selectBtn = h("button", { type: "button", class: "btn btn--tertiary btn--sm", hidden: true, onclick: () => setSelecting(!selecting) }, tr("notes.select"));
  const head = h("div", { class: "notes__head" }, h("div", { class: "notes__heading" }, title, count), h("div", { class: "notes__head-actions" }, selectBtn, refreshBtn));

  // Status tabs (role=tablist): arrows move and select, Home / End jump.
  const tabs = h("div", { class: "tabs", role: "tablist", "aria-label": tr("notes.statusLabel") });
  const tagRow = h("div", { class: "chip-row notes__chips", role: "group", "aria-label": tr("filter.byTag") });
  const selectBar = h("div", { class: "select-bar", hidden: true });
  const list = h("ol", { class: "notes__list", "aria-labelledby": "notes-title" });
  const panel = h("div", { class: "notes__panel", role: "tabpanel", id: "notes-panel" }, tagRow, selectBar, list);
  const el = h("section", { class: "notes", "aria-labelledby": "notes-title" }, head, tabs, panel);

  function visible() {
    return notes.filter(
      (n) => (!filter.status || n.status === filter.status) && (!filter.tag || n.tags?.some((t) => t.id === filter.tag)),
    );
  }

  function setStatusFilter(v, focus = false) {
    filter.status = v;
    draw();
    if (focus) /** @type {HTMLElement | null} */ (tabs.querySelector('[aria-selected="true"]'))?.focus();
  }

  function drawTabs() {
    const n = { "": notes.length, open: notes.filter((x) => x.status === "open").length, done: notes.filter((x) => x.status === "done").length };
    mount(
      tabs,
      STATUSES.map(([v, label]) => {
        const on = filter.status === v;
        return h(
          "button",
          {
            type: "button",
            class: "tab",
            role: "tab",
            id: `notes-tab-${v || "all"}`,
            "aria-selected": String(on),
            "aria-controls": "notes-panel",
            tabindex: on ? "0" : "-1",
            onclick: () => setStatusFilter(v),
          },
          label,
          h("span", { class: "tab__n" }, ltr(String(n[v]))),
        );
      }),
    );
    panel.setAttribute("aria-labelledby", `notes-tab-${filter.status || "all"}`);
  }
  tabs.addEventListener("keydown", (e) => {
    const i = STATUSES.findIndex(([v]) => v === filter.status);
    const rtl = getComputedStyle(tabs).direction === "rtl";
    let j = null;
    if (e.key === "ArrowLeft") j = rtl ? i + 1 : i - 1;
    else if (e.key === "ArrowRight") j = rtl ? i - 1 : i + 1;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = STATUSES.length - 1;
    if (j === null) return;
    e.preventDefault();
    setStatusFilter(STATUSES[(j + STATUSES.length) % STATUSES.length][0], true);
  });

  function drawChips() {
    const used = new Set(notes.flatMap((n) => (n.tags ?? []).map((t) => t.id)));
    const shown = tags.filter((t) => used.has(t.id) || t.id === filter.tag);
    tagRow.hidden = shown.length === 0;
    mount(
      tagRow,
      h("button", { type: "button", class: "chip chip--filter", "aria-pressed": String(!filter.tag), onclick: () => ((filter.tag = ""), draw()) }, tr("filter.allTags")),
      shown.map((t) =>
        h(
          "button",
          {
            type: "button",
            class: "chip chip--filter",
            "aria-pressed": String(filter.tag === t.id),
            onclick: () => {
              filter.tag = filter.tag === t.id ? "" : t.id;
              draw();
            },
          },
          t.name,
        ),
      ),
    );
  }

  function setSelecting(on) {
    selecting = on;
    selected.clear();
    el.classList.toggle("is-selecting", on);
    selectBtn.textContent = on ? tr("common.cancel") : tr("notes.select");
    draw();
  }

  function drawSelectBar() {
    selectBar.hidden = !selecting;
    if (!selecting) return;
    const deletable = visible().filter((n) => n.canDelete);
    const all = deletable.length > 0 && deletable.every((n) => selected.has(n.id));
    const delBtn = h(
      "button",
      {
        type: "button",
        class: "btn btn--danger btn--sm",
        disabled: selected.size === 0,
        onclick: async () => {
          const ids = [...selected];
          if (!ids.length) return;
          if (!confirm(tr("notes.deleteManyConfirm", { count: countNotes(ids.length) }))) return;
          delBtn.disabled = true;
          const ok = await o.onDeleteMany(ids);
          if (ok) setSelecting(false);
          else delBtn.disabled = false;
        },
      },
      icon("trash", { size: 18 }),
      selected.size ? tr("notes.deleteCount", { n: selected.size }) : tr("fnotes.delete"),
    );
    mount(
      selectBar,
      h(
        "label",
        { class: "check" },
        h("input", {
          type: "checkbox",
          checked: all,
          disabled: deletable.length === 0,
          onchange: (e) => {
            selected.clear();
            if (e.target.checked) for (const n of deletable) selected.add(n.id);
            draw();
          },
        }),
        h("span", null, tr("fnotes.selectAll")),
      ),
      h("span", { class: "select-bar__count" }, selected.size ? tr("notes.selectedCount", { n: selected.size }) : tr("notes.choose")),
      delBtn,
    );
  }

  /** "Mark done" / "Done" pill; a plain label for people who may not change it. */
  function statePill(n) {
    const done = n.status === "done";
    const content = [icon("checkCircle", { size: 15 }), done ? tr("note.done") : tr("notes.markDone")];
    // Only the author, the video's editor and the host change the status; others see it.
    if (n.canSetStatus === false) {
      return h("span", { class: `state-pill${done ? " is-done" : ""}` }, icon("checkCircle", { size: 15 }), done ? tr("note.done") : tr("note.open"));
    }
    const btn = h(
      "button",
      {
        type: "button",
        class: `state-pill${done ? " is-done" : ""}`,
        "aria-pressed": String(done),
        "aria-label": done ? tr("notes.doneToggle") : tr("notes.openToggle"),
        title: done ? tr("notes.reopen") : tr("notes.markDone"),
        onclick: async () => {
          btn.disabled = true;
          await o.onToggleStatus(n);
          btn.disabled = false;
        },
      },
      content,
    );
    return btn;
  }

  function noteRow(n) {
    const isEditing = editingId === n.id;
    const timeBtn = h(
      "button",
      { type: "button", class: "tc", "aria-label": tr("notes.goTo", { time: formatTime(n.at) }), onclick: () => o.onSeek(n) },
      icon("play", { size: 11 }),
      clock(n.at),
    );

    let bodyEl;
    if (isEditing) {
      const ta = h("textarea", { class: "field note__edit", rows: 3, maxlength: 5000, dir: "auto", "aria-label": tr("compose.textLabel") });
      ta.value = editDraft;
      ta.addEventListener("input", () => (editDraft = ta.value));
      const save = h("button", { type: "button", class: "btn btn--primary btn--sm" }, tr("common.save"));
      const cancel = h("button", { type: "button", class: "btn btn--tertiary btn--sm", onclick: () => ((editingId = null), draw()) }, tr("common.cancel"));
      save.addEventListener("click", async () => {
        const v = ta.value.trim();
        if (!v && n.kind === "text") return ta.focus();
        save.disabled = true;
        const ok = await o.onEdit(n, v);
        save.disabled = false;
        if (ok) {
          editingId = null;
          draw();
        }
      });
      ta.addEventListener("keydown", (e) => {
        if (e.key === "Escape") cancel.click();
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save.click();
      });
      bodyEl = h("div", { class: "note__editing" }, ta, h("div", { class: "note__edit-actions" }, cancel, save));
      if (editFocus) {
        editFocus = false;
        queueMicrotask(() => ta.focus());
      }
    } else {
      bodyEl = n.body ? h("p", { class: "note__body", dir: "auto" }, n.body) : null;
    }

    const menuItems = [];
    if (!selecting && !isEditing) {
      if (n.canEdit) menuItems.push({ label: tr("notes.edit"), icon: "edit", onSelect: () => ((editingId = n.id), (editDraft = n.body ?? ""), (editFocus = true), draw()) });
      if (n.canDelete)
        menuItems.push({
          label: tr("fnotes.delete"),
          icon: "trash",
          danger: true,
          onSelect: async () => {
            if (confirm(tr("notes.deleteConfirm"))) await o.onDelete(n);
          },
        });
    }

    const check =
      selecting && n.canDelete
        ? h("input", {
            type: "checkbox",
            class: "note__check",
            checked: selected.has(n.id),
            "aria-label": tr("fnotes.selectNote", { time: formatTime(n.at) }),
            onchange: (e) => {
              if (e.target.checked) selected.add(n.id);
              else selected.delete(n.id);
              drawSelectBar();
            },
          })
        : null;

    const rp = replies.parts(n, { readOnly: selecting || isEditing });
    const foot = [
      n.tags?.length ? h("ul", { class: "tag-row", "aria-label": tr("note.tags") }, n.tags.map((tag) => h("li", { class: "tag" }, tag.name))) : null,
      rp.button,
      selecting ? null : statePill(n),
      menuItems.length ? moreMenu({ label: tr("notes.options"), items: menuItems }) : null,
    ].filter(Boolean);

    return h(
      "li",
      {
        class: `note${n.status === "done" ? " is-done" : ""}${n.id === activeId ? " is-active" : ""}`,
        id: `note-${n.id}`,
        dataset: { id: n.id, at: String(n.at) },
      },
      check,
      h(
        "div",
        { class: "note__main" },
        h(
          "div",
          { class: "note__top" },
          personAvatar(n.author),
          h(
            "div",
            { class: "note__who" },
            h(
              "div",
              { class: "note__author" },
              h("span", { class: "note__author-name" }, n.author?.name || "—"),
              n.author?.guest ? h("span", { class: "note__guest" }, tr("note.guest")) : null,
            ),
            h("div", { class: "note__date" }, formatRelative(n.createdAt)),
          ),
          timeBtn,
        ),
        bodyEl,
        n.kind === "audio" && n.audio ? h("div", { class: "note__audio" }, o.renderAudio(n)) : null,
        rp.list,
        rp.box,
        foot.length ? h("div", { class: "note__foot" }, foot) : null,
      ),
    );
  }

  function draw() {
    const v = visible();
    const open = notes.filter((n) => n.status === "open").length;
    count.textContent = !notes.length ? "" : open ? tr("folder.statusOpen", { n: open }) : tr("folder.statusAllDone");
    selectBtn.hidden = !notes.some((n) => n.canDelete);
    tabs.hidden = notes.length === 0;
    drawTabs();
    drawChips();
    if (!notes.length) tagRow.hidden = true;
    drawSelectBar();
    if (!notes.length) {
      mount(list, h("li", null, emptyState({ icon: "note", title: tr("notes.emptyTitle"), text: tr("notes.emptyText") })));
      return;
    }
    if (!v.length) {
      mount(
        list,
        h(
          "li",
          null,
          emptyState({
            icon: "tag",
            title: tr("fnotes.filteredEmpty"),
            action: h("button", { type: "button", class: "btn btn--secondary btn--sm", onclick: () => ((filter.tag = ""), (filter.status = ""), draw()) }, tr("notes.showAll")),
          }),
        ),
      );
      return;
    }
    mount(list, v.map(noteRow));
  }

  return {
    el,
    /**
     * @param {any[]} n
     * @param {{ quiet?: boolean }} [opt] quiet: keep the new list but do not redraw now (someone is typing);
     *   it shows on the next draw. A box whose note or reply is gone is closed and drawn at once.
     */
    setNotes(n, opt = {}) {
      notes = n;
      let gone = false;
      if (editingId && !notes.some((x) => x.id === editingId)) ((editingId = null), (gone = true));
      if (replies.prune(notes)) gone = true;
      for (const id of [...selected]) if (!notes.some((x) => x.id === id)) selected.delete(id);
      if (opt.quiet && !gone) return;
      if (selecting && !notes.some((x) => x.canDelete)) setSelecting(false);
      else draw();
    },
    /** @param {any[]} t */
    setTags(t) {
      tags = t;
      draw();
    },
    /** True while a note or a reply is being written or edited. */
    isEditing: () => editingId !== null || replies.isActive(),
    /** Highlight a note and bring it into view. */
    highlight(id, scroll = true) {
      activeId = id;
      for (const li of list.children) li.classList?.toggle("is-active", /** @type {HTMLElement} */ (li).dataset.id === id);
      if (scroll) document.getElementById(`note-${id}`)?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    },
    /** Mark notes close to the playhead. */
    setTime(t) {
      for (const li of list.children) {
        const at = Number(/** @type {HTMLElement} */ (li).dataset.at);
        if (Number.isFinite(at)) li.classList.toggle("is-now", t >= at - 0.25 && t < at + 2);
      }
    },
  };
}
