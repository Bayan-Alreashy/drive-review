// "/f/<folderId>/notes" — every note of the folder you may see, grouped by
// video, with the shared filters (kept in the address), a checkbox per note,
// bulk actions on the selection (done / open / delete / share as a quote),
// "copy all" and print, and replies under each note. Bulk actions only touch
// notes this person may change (never replies).
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { t } from "../i18n.js";
import { call, goToLogin, thumbnailUrl } from "../net.js";
import { getUser } from "../session.js";
import { clock, formatTime, formatRelative, countNotes } from "../format.js";
import { personAvatar } from "../ui/people.js";
import { loadingState, errorState, emptyState, copyText, toast, toastError } from "../ui/feedback.js";
import { createFilterBar } from "../ui/filter-bar.js";
import { createReplies } from "./note-replies.js";
import {
  readView,
  writeView,
  clearFilters,
  hasActiveFilters,
  noteMatches,
  batchIds,
  allNotesText,
  quoteText,
  BULK_IDS,
  BULK_VIDEOS,
} from "../note-filters.js";

const skippedText = (n) => (n ? t("fnotes.skipped", { n }) : "");

/** @param {HTMLElement} root @param {{ params: string[], signal: AbortSignal }} ctx */
export async function renderFolderNotes(root, ctx) {
  const [folderId] = ctx.params;
  const fid = encodeURIComponent(folderId);
  const page = h("div", { class: "page page--folder-notes" });
  root.appendChild(page);
  const back = () => h("a", { href: `/f/${fid}`, class: "back-link" }, icon("back", { size: 18 }), t("fnotes.back"));

  mount(page, loadingState(t("fnotes.loading")));
  let data;
  let tags = [];
  try {
    [data, tags] = await Promise.all([
      call(`/api/folders/${fid}/notes`, { signal: ctx.signal }),
      call("/api/tags", { signal: ctx.signal }).then((r) => r?.tags ?? []).catch(() => []),
    ]);
  } catch (e) {
    if (ctx.signal.aborted) return;
    mount(page, back(), errorState(e, { retry: () => location.reload() }));
    return;
  }
  if (ctx.signal.aborted) return;
  document.title = t("fnotes.docTitle", { name: data.folder?.name ?? "" });

  const videos = Array.isArray(data.videos) ? data.videos : [];
  /** @type {any[]} */
  let notes = Array.isArray(data.notes) ? data.notes : [];
  // No "has notes" filter and no sort on this page.
  let view = { ...readView(location.search), sort: null, has: "" };
  const selected = new Set();
  let busy = false;
  const replies = createReplies({
    onChange: (n) => {
      notes = notes.map((x) => (x.id === n.id ? n : x));
      draw();
    },
    redraw: () => draw(),
  });

  const head = h(
    "div",
    { class: "page-head" },
    back(),
    h("h1", { class: "page-head__title" }, icon("list", { size: 22 }), h("span", null, t("fnotes.title"))),
    h("p", { class: "page-head__meta" }, data.folder?.name ?? ""),
  );

  if (!notes.length) {
    const signedIn = !!getUser();
    mount(
      page,
      head,
      emptyState({
        icon: "list",
        title: signedIn ? t("fnotes.emptyTitle") : t("fnotes.emptyHidden"),
        text: signedIn ? undefined : t("fnotes.emptyHiddenText"),
        action: signedIn
          ? null
          : h("button", { type: "button", class: "btn btn--primary", onclick: () => goToLogin() }, icon("user", { size: 18 }), t("auth.signInGoogle")),
      }),
    );
    return;
  }

  // --- toolbar
  const filterBar = createFilterBar({ view, tags, withHas: false, onChange: (v) => setView(v) });
  const clearBtn = h(
    "button",
    { type: "button", class: "btn btn--ghost btn--sm", onclick: () => setView(clearFilters(view)) },
    icon("close", { size: 18 }),
    t("filter.clear"),
  );
  const copyBtn = h("button", { type: "button", class: "btn btn--secondary btn--sm" }, icon("copy", { size: 18 }), t("fnotes.copyAll"));
  const printBtn = h("button", { type: "button", class: "btn btn--secondary btn--sm", onclick: () => window.print() }, icon("print", { size: 18 }), t("fnotes.print"));
  const toolbar = h("div", { class: "fn-toolbar view-bar no-print" }, filterBar.el, clearBtn, h("div", { class: "fn-toolbar__actions" }, copyBtn, printBtn));
  const truncated = data.truncated ? h("p", { class: "banner banner--info" }, t("fnotes.truncated")) : null;

  // --- selection
  const selectAll = h("input", {
    type: "checkbox",
    onchange: (e) => {
      if (e.target.checked) for (const n of visible()) selected.add(n.id);
      else selected.clear();
      draw();
    },
  });
  const shownCount = h("span", { class: "muted" });
  const selectRow = h("div", { class: "fn-selectall no-print" }, h("label", { class: "check" }, selectAll, h("span", null, t("fnotes.selectAll"))), shownCount);
  const body = h("div", { class: "fn-groups" });
  const actions = h("div", { class: "fn-actions no-print", hidden: true, role: "region", "aria-label": t("fnotes.actionsLabel") });

  const visible = () => {
    const now = new Date();
    return notes.filter((n) => noteMatches(n, view, now));
  };
  const selectedNotes = () => notes.filter((n) => selected.has(n.id));

  /** Groups in folder order: [video, notes][] */
  const grouped = (list) => {
    const byVideo = new Map();
    for (const n of list) {
      const l = byVideo.get(n.videoId) ?? [];
      l.push(n);
      byVideo.set(n.videoId, l);
    }
    return videos.filter((v) => byVideo.has(v.id)).map((v) => [v, byVideo.get(v.id)]);
  };

  function setView(next) {
    view = { ...next, sort: null, has: "" };
    const q = writeView(view);
    history.replaceState(history.state, "", location.pathname + (q ? `?${q}` : ""));
    draw();
  }

  copyBtn.addEventListener("click", async () => {
    const text = allNotesText(grouped(visible()));
    if (await copyText(text)) toast(t("fnotes.copied"), { kind: "ok" });
    else toast(t("fnotes.copyFailed"), { kind: "error" });
  });

  // --- bulk actions
  function setBusy(on) {
    busy = on;
    drawActions();
  }

  async function setStatus(status) {
    const chosen = selectedNotes();
    const allowed = chosen.filter((n) => n.canSetStatus);
    const skipped = chosen.length - allowed.length;
    if (!allowed.length) {
      toast(t("fnotes.cantStatus"), { kind: "error" });
      return;
    }
    setBusy(true);
    let changed = 0;
    try {
      for (const ids of batchIds(allowed, BULK_IDS, BULK_VIDEOS)) {
        await call("/api/notes/status", { method: "POST", body: { ids, status } });
        const done = new Set(ids);
        notes = notes.map((n) => (done.has(n.id) ? { ...n, status } : n));
        changed += ids.length;
      }
      selected.clear();
      toast(t(status === "done" ? "fnotes.markedDone" : "fnotes.reopened", { count: countNotes(changed), skipped: skippedText(skipped) }), { kind: "ok" });
    } catch (e) {
      if (changed > 0) {
        toast(t(status === "done" ? "fnotes.doneThenFailed" : "fnotes.reopenThenFailed", { n: changed }), { kind: "error" });
      } else toastError(e);
    } finally {
      busy = false;
      draw();
    }
  }

  async function deleteSelected() {
    const chosen = selectedNotes();
    const allowed = chosen.filter((n) => n.canDelete);
    const skipped = chosen.length - allowed.length;
    if (!allowed.length) {
      toast(t("fnotes.cantDelete"), { kind: "error" });
      return;
    }
    if (!confirm(t("fnotes.deleteConfirm", { count: countNotes(allowed.length) }))) return;
    setBusy(true);
    let deleted = 0;
    try {
      for (const ids of batchIds(allowed, BULK_IDS, BULK_VIDEOS)) {
        const r = await call("/api/notes/delete", { method: "POST", body: { ids } });
        const gone = new Set(ids);
        notes = notes.filter((n) => !gone.has(n.id));
        deleted += Number(r?.deleted ?? 0);
      }
      selected.clear();
      toast(t("fnotes.deleted", { count: countNotes(deleted), skipped: skippedText(skipped) }), { kind: "ok" });
    } catch (e) {
      if (deleted > 0) toast(t("fnotes.deleteThenFailed", { n: deleted }), { kind: "error" });
      else toastError(e);
    } finally {
      busy = false;
      draw();
    }
  }

  async function shareSelected() {
    const text = quoteText(grouped(selectedNotes()), location.origin, folderId);
    if (navigator.share) {
      try {
        await navigator.share({ text });
        return;
      } catch (e) {
        if (e?.name === "AbortError") return; // the person closed the share sheet
      }
    }
    if (await copyText(text)) toast(t("fnotes.quoteCopied"), { kind: "ok" });
    else toast(t("fnotes.copyFailed"), { kind: "error" });
  }

  function drawActions() {
    const vis = visible();
    selectAll.checked = vis.length > 0 && vis.every((n) => selected.has(n.id));
    selectAll.indeterminate = selected.size > 0 && !selectAll.checked;
    shownCount.textContent = countNotes(vis.length);
    actions.hidden = selected.size === 0;
    if (!selected.size) return;
    const btn = (label, iconName, onclick, cls = "btn--secondary") =>
      h("button", { type: "button", class: `btn ${cls} btn--sm`, disabled: busy, onclick }, icon(iconName, { size: 18 }), label);
    mount(
      actions,
      h("span", { class: "fn-actions__count" }, t("fnotes.selected", { n: selected.size })),
      btn(t("fnotes.markDone"), "checkCircle", () => setStatus("done"), "btn--primary"),
      btn(t("fnotes.markOpen"), "reopen", () => setStatus("open")),
      btn(t("fnotes.delete"), "trash", deleteSelected, "btn--danger"),
      btn(t("fnotes.share"), "send", shareSelected),
      btn(t("fnotes.clearSelection"), "close", () => {
        selected.clear();
        draw();
      }, "btn--tertiary"),
    );
  }

  function noteEl(n) {
    const href = `/v/${encodeURIComponent(n.videoId)}?t=${Math.floor(n.at)}&f=${fid}`;
    const li = h("li", { class: `fn-note${n.status === "done" ? " is-done" : ""}${selected.has(n.id) ? " is-selected" : ""}` });
    const check = h("input", {
      type: "checkbox",
      class: "note__check no-print",
      checked: selected.has(n.id),
      "aria-label": t("fnotes.selectNote", { time: formatTime(n.at) }),
      onchange: (e) => {
        if (e.target.checked) selected.add(n.id);
        else selected.delete(n.id);
        li.classList.toggle("is-selected", e.target.checked);
        drawActions();
      },
    });
    return mount(
      li,
      h(
        "div",
        { class: "fn-note__top" },
        check,
        personAvatar(n.author, { small: true }),
        h("span", { class: "fn-note__author" }, n.author?.name ?? "—"),
        n.author?.guest ? h("span", { class: "note__guest" }, t("note.guest")) : null,
        h("span", { class: "fn-note__date" }, formatRelative(n.createdAt)),
        h("span", { class: `pill ${n.status === "done" ? "pill--done" : "pill--soft"}` }, n.status === "done" ? t("note.done") : t("note.open")),
        h("a", { href, class: "tc", "aria-label": t("note.openAt", { time: formatTime(n.at) }) }, icon("play", { size: 11 }), clock(n.at)),
      ),
      n.body ? h("p", { class: "fn-note__body", dir: "auto" }, n.body) : null,
      n.kind === "audio" && n.audio
        ? h(
            "div",
            { class: "fn-note__audio" },
            h("audio", { controls: true, preload: "none", src: n.audio.url, class: "no-print" }),
            n.audio.transcript ? h("p", { class: "fn-note__transcript", dir: "auto" }, n.audio.transcript) : h("p", { class: "muted" }, t("note.voice")),
          )
        : null,
      n.tags?.length
        ? h("ul", { class: "tag-row fn-note__tags", "aria-label": t("note.tags") }, n.tags.map((tag) => h("li", { class: "tag" }, tag.name)))
        : null,
      replies.render(n),
    );
  }

  function draw() {
    replies.prune(notes);
    filterBar.set(view);
    clearBtn.hidden = !hasActiveFilters(view);
    const vis = visible();
    // Only what the filter shows stays selected.
    const shownIds = new Set(vis.map((n) => n.id));
    for (const id of [...selected]) if (!shownIds.has(id)) selected.delete(id);
    selectRow.hidden = vis.length === 0;
    const groups = grouped(vis);
    if (!groups.length) {
      mount(
        body,
        emptyState({
          icon: "list",
          title: t("fnotes.filteredEmpty"),
          action: hasActiveFilters(view)
            ? h("button", { type: "button", class: "btn btn--secondary", onclick: () => setView(clearFilters(view)) }, t("filter.clear"))
            : null,
        }),
      );
    } else {
      mount(
        body,
        groups.map(([v, list]) =>
          h(
            "section",
            { class: "fn-group" },
            h(
              "a",
              { href: `/v/${encodeURIComponent(v.id)}?f=${fid}`, class: "fn-group__head" },
              h(
                "span",
                { class: "thumb fn-group__thumb" },
                icon("video", { size: 20 }),
                v.hasThumbnail ? h("img", { src: thumbnailUrl(v.id), alt: "", loading: "lazy", decoding: "async" }) : null,
              ),
              h(
                "span",
                { class: "fn-group__text" },
                h("span", { class: "fn-group__name" }, v.name),
                h("span", { class: "fn-group__count" }, t("fnotes.groupCount", { n: list.length })),
              ),
            ),
            h("ul", { class: "fn-list" }, list.map(noteEl)),
          ),
        ),
      );
    }
    drawActions();
  }

  mount(page, head, toolbar, truncated, selectRow, body, actions);
  draw();
}
