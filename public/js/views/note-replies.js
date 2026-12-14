// Replies under a note (watch page and the folder's notes page): the list,
// "Reply" with the count, an inline box to write one, edit and delete.
// What is open and the text being typed live here, outside the DOM, so the
// page may redraw its list at any time without losing a draft.
import { h } from "../dom.js";
import { icon } from "../icons.js";
import { t } from "../i18n.js";
import { personAvatar } from "../ui/people.js";
import { call } from "../net.js";
import { getUser } from "../session.js";
import { formatRelative, countReplies } from "../format.js";
import { toastError } from "../ui/feedback.js";

/** Server limit (src/notes/validate.ts MAX_REPLY). */
export const MAX_REPLY = 2000;

/**
 * @param {{ onChange: (note: any) => void, redraw: () => void }} o
 *   onChange: the note with its new replies (after a send, edit or delete);
 *   redraw: draw the list again (a box opened or closed)
 */
export function createReplies(o) {
  /** Note whose reply box is open, reply being edited, their text, and whether to focus on the next draw. */
  const st = { composeFor: null, editId: null, draft: "", focus: false, busy: false };

  const close = () => {
    st.composeFor = null;
    st.editId = null;
    st.draft = "";
    st.focus = false;
  };

  function box(label, onSave, onCancel, saveLabel) {
    const ta = h("textarea", { class: "field reply__input", rows: 2, maxlength: MAX_REPLY, dir: "auto", "aria-label": label, placeholder: label });
    ta.value = st.draft;
    ta.addEventListener("input", () => (st.draft = ta.value));
    const save = h("button", { type: "button", class: "btn btn--primary btn--xs", disabled: st.busy }, saveLabel);
    const cancel = h("button", { type: "button", class: "btn btn--ghost btn--xs", onclick: onCancel }, t("common.cancel"));
    save.addEventListener("click", async () => {
      const text = ta.value.trim();
      if (!text) return ta.focus();
      save.disabled = true;
      await onSave(text);
      save.disabled = false;
    });
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") cancel.click();
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save.click();
    });
    if (st.focus) {
      st.focus = false;
      queueMicrotask(() => {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      });
    }
    return h("div", { class: "reply__box no-print" }, ta, h("div", { class: "reply__box-actions" }, cancel, save));
  }

  async function send(n, text) {
    st.busy = true;
    try {
      const r = await call(`/api/notes/${encodeURIComponent(n.id)}/replies`, { method: "POST", body: { body: text } });
      close();
      o.onChange({ ...n, replies: [...(n.replies ?? []), r.reply] });
    } catch (e) {
      toastError(e);
    } finally {
      st.busy = false;
    }
  }

  async function save(n, reply, text) {
    st.busy = true;
    try {
      const r = await call(`/api/replies/${encodeURIComponent(reply.id)}`, { method: "PATCH", body: { body: text } });
      close();
      o.onChange({ ...n, replies: (n.replies ?? []).map((x) => (x.id === reply.id ? r.reply : x)) });
    } catch (e) {
      toastError(e);
    } finally {
      st.busy = false;
    }
  }

  async function remove(n, reply) {
    if (!confirm(t("replies.deleteConfirm"))) return;
    try {
      await call(`/api/replies/${encodeURIComponent(reply.id)}`, { method: "DELETE" });
      if (st.editId === reply.id) close();
      o.onChange({ ...n, replies: (n.replies ?? []).filter((x) => x.id !== reply.id) });
    } catch (e) {
      toastError(e);
    }
  }

  function replyEl(n, r, readOnly) {
    const editing = st.editId === r.id && !readOnly;
    const actions = [];
    if (!readOnly && !editing) {
      if (r.canEdit)
        actions.push(
          h("button", { type: "button", class: "reply__action", onclick: () => ((st.editId = r.id), (st.composeFor = null), (st.draft = r.body), (st.focus = true), o.redraw()) }, t("notes.edit")),
        );
      if (r.canDelete) actions.push(h("button", { type: "button", class: "reply__action reply__action--danger", onclick: () => remove(n, r) }, t("fnotes.delete")));
    }
    return h(
      "li",
      { class: "reply", id: `reply-${r.id}` },
      personAvatar(r.author, { small: true }),
      h(
        "div",
        { class: "reply__main" },
        h(
          "div",
          { class: "reply__top" },
          h("span", { class: "reply__author" }, r.author?.name || "—"),
          h("span", { class: "reply__date" }, formatRelative(r.createdAt)),
          actions.length ? h("span", { class: "reply__actions no-print" }, actions) : null,
        ),
        editing
          ? box(t("replies.editTitle"), (text) => save(n, r, text), () => (close(), o.redraw()), t("common.save"))
          : h("p", { class: "reply__body", dir: "auto" }, r.body),
      ),
    );
  }

  /**
   * The replies of one note in three parts: the list (peach blocks), the box to write one (when open)
   * and the "Reply" button for the note's footer. `readOnly` hides every button (e.g. while selecting notes).
   * @param {any} n @param {{ readOnly?: boolean }} [opt]
   * @returns {{ list: HTMLElement | null, box: HTMLElement | null, button: HTMLElement | null }}
   */
  function parts(n, opt = {}) {
    const readOnly = !!opt.readOnly;
    const list = Array.isArray(n.replies) ? n.replies : [];
    const composing = st.composeFor === n.id && !readOnly;
    const canReply = !readOnly && !!getUser();
    return {
      list: list.length ? h("ul", { class: "replies__list", "aria-label": t("replies.listLabel", { count: countReplies(list.length) }) }, list.map((r) => replyEl(n, r, readOnly))) : null,
      box: composing ? box(t("replies.write"), (text) => send(n, text), () => (close(), o.redraw()), t("compose.send")) : null,
      button:
        canReply && !composing
          ? h(
              "button",
              {
                type: "button",
                class: "reply-link no-print",
                "aria-label": t("replies.replyTo", { name: n.author?.name ?? "" }),
                onclick: () => {
                  st.composeFor = n.id;
                  st.editId = null;
                  st.draft = "";
                  st.focus = true;
                  o.redraw();
                },
              },
              icon("reply", { size: 15 }),
              t("replies.reply"),
            )
          : null,
    };
  }

  /** All three parts in one block (the folder's notes page). @param {any} n @param {{ readOnly?: boolean }} [opt] */
  function render(n, opt = {}) {
    const p = parts(n, opt);
    if (!p.list && !p.box && !p.button) return null;
    return h("div", { class: "replies" }, p.list, p.box, p.button ? h("div", { class: "replies__bar" }, p.button) : null);
  }

  return {
    render,
    parts,
    /** True while a reply is being written or edited (the page should not replace the list then). */
    isActive: () => st.composeFor !== null || st.editId !== null,
    /**
     * Forget an open box whose note or reply is gone.
     * @param {any[]} notes @returns {boolean} true if a box was closed
     */
    prune(notes) {
      const was = st.composeFor !== null || st.editId !== null;
      if (st.composeFor && !notes.some((n) => n.id === st.composeFor)) close();
      if (st.editId && !notes.some((n) => (n.replies ?? []).some((r) => r.id === st.editId))) close();
      return was && st.composeFor === null && st.editId === null;
    },
  };
}
