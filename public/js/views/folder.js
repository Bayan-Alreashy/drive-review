// "/f/<folderId>" — the folder's videos, review status of the notes you may see,
// sort and filters (kept in the address), search by name or note text, and a
// link to all the folder's notes. The list shown is saved for the watch page arrows.
import { h, mount, ltr } from "../dom.js";
import { icon } from "../icons.js";
import { t } from "../i18n.js";
import { call, thumbnailUrl } from "../net.js";
import { remember, driveUrlFor } from "../history.js";
import { clock, formatTime, formatDate, countVideos } from "../format.js";
import { loadingState, errorState, emptyState, driveLink } from "../ui/feedback.js";
import { shareLinkButton } from "../ui/share-link.js";
import { shareUrl } from "../share-url.js";
import { norm, snippet } from "../search-text.js";
import { createFilterBar } from "../ui/filter-bar.js";
import {
  readView,
  writeView,
  effectiveSort,
  filterVideos,
  sortVideos,
  groupByVideo,
  clearFilters,
  hasActiveFilters,
  navKey,
  searchableNotes,
  SORT_KEY,
} from "../note-filters.js";

const MAX_SNIPPETS = 3;

const SORT_OPTIONS = [
  ["name-asc", t("sort.nameAsc")],
  ["name-desc", t("sort.nameDesc")],
  ["notes-new", t("sort.notesNew")],
  ["notes-old", t("sort.notesOld")],
  ["added-new", t("sort.addedNew")],
  ["added-old", t("sort.addedOld")],
];

function readSavedSort() {
  try {
    return localStorage.getItem(SORT_KEY);
  } catch {
    return null;
  }
}
function saveSort(sort) {
  try {
    localStorage.setItem(SORT_KEY, sort);
  } catch {
    /* storage blocked */
  }
}
function saveNav(folderId, nav) {
  try {
    sessionStorage.setItem(navKey(folderId), JSON.stringify(nav));
  } catch {
    /* storage blocked: the watch page falls back to the folder listing */
  }
}

/** @param {HTMLElement} root @param {{ params: string[], signal: AbortSignal }} ctx */
export async function renderFolder(root, ctx) {
  const [folderId] = ctx.params;
  const page = h("div", { class: "page page--folder" });
  root.appendChild(page);

  async function load() {
    mount(page, loadingState(t("folder.loading")));
    let folder;
    let tags = [];
    try {
      // Videos + the notes this person may see, in one call; tags for the filter.
      const [r, tagList] = await Promise.all([
        call(`/api/folders/${encodeURIComponent(folderId)}/notes`, { signal: ctx.signal }),
        call("/api/tags", { signal: ctx.signal })
          .then((x) => (Array.isArray(x?.tags) ? x.tags : []))
          .catch(() => []),
      ]);
      folder = {
        ...r.folder,
        videos: r.videos,
        notes: r.notes ?? [],
        summary: r.summary ?? {},
        subfolders: Array.isArray(r.subfolders) ? r.subfolders : [],
        parent: r.parent && typeof r.parent.id === "string" ? r.parent : null,
      };
      tags = tagList;
    } catch (e) {
      if (ctx.signal.aborted) return;
      mount(page, backLink(), errorState(e, { retry: load, driveUrl: driveUrlFor("folder", folderId) }));
      return;
    }
    if (ctx.signal.aborted) return;
    remember("folder", folder.id, folder.name);
    document.title = t("app.titleWith", { name: folder.name });
    drawFolder(folder, tags);
  }

  /**
   * @param {{ id: string, name: string, driveUrl: string, videos: any[], notes: any[], summary: Record<string, any>, subfolders: { id: string, name: string }[], parent: { id: string, name: string } | null }} folder
   * @param {{ id: string, name: string }[]} tags
   */
  function drawFolder(folder, tags) {
    const videos = Array.isArray(folder.videos) ? folder.videos : [];
    const notes = Array.isArray(folder.notes) ? folder.notes : [];
    const fid = encodeURIComponent(folder.id);
    const head = h(
      "div",
      { class: "page-head" },
      backLink(folder.parent),
      h(
        "div",
        { class: "page-head__row" },
        h(
          "div",
          { class: "page-head__text" },
          h("h1", { class: "page-head__title" }, icon("folder", { size: 22 }), h("span", null, folder.name)),
          h("p", { class: "page-head__meta" }, countVideos(videos.length)),
        ),
        h(
          "div",
          { class: "page-head__actions" },
          notes.length
            ? h("a", { href: `/f/${fid}/notes`, class: "btn btn--primary btn--sm" }, icon("list", { size: 18 }), t("folder.allNotes"))
            : null,
          shareLinkButton(() => shareUrl("folder", folder.id, location.origin), () => folder.name),
          driveLink(folder.driveUrl, { cls: "btn btn--secondary btn--sm" }),
        ),
      ),
    );

    const subs = subfolderList(folder.subfolders);
    if (!videos.length) {
      mount(page, head, subs, emptyState({ icon: "video", title: t("folder.emptyTitle"), text: subs ? undefined : t("folder.emptyText") }));
      return;
    }

    /** @type {Map<string, HTMLElement>} */
    const statusEls = new Map();
    const notesByVideo = groupByVideo(notes);
    const rows = videos.map((v) => {
      const status = h("span", { class: "status status--pending" });
      statusEls.set(v.id, status);
      const thumb = h("span", { class: "thumb" }, icon("video", { size: 24 }));
      if (v.hasThumbnail) {
        const img = h("img", { src: thumbnailUrl(v.id), alt: "", loading: "lazy", decoding: "async" });
        img.addEventListener("error", () => img.remove());
        // Follow the video's own shape: tall, square or wide.
        img.addEventListener("load", () => {
          if (img.naturalWidth && img.naturalHeight) setThumbShape(thumb, img.naturalWidth / img.naturalHeight);
        });
        thumb.appendChild(img);
      }
      if (Number.isFinite(v.durationSec)) thumb.appendChild(h("span", { class: "thumb__duration" }, ltr(clock(v.durationSec))));
      const row = h(
        "div",
        { class: "video-row", dataset: { name: String(v.name).toLowerCase() } },
        h(
          "a",
          {
            href: `/v/${encodeURIComponent(v.id)}?f=${fid}`,
            class: "video-row__main",
            dataset: { state: JSON.stringify({ folder: { id: folder.id, name: folder.name } }) },
          },
          thumb,
          h(
            "span",
            { class: "video-row__text" },
            h("span", { class: "video-row__title" }, v.name),
            h("span", { class: "video-row__meta" }, v.modifiedTime ? formatDate(v.modifiedTime) : ""),
            status,
          ),
        ),
        driveLink(v.driveUrl, { iconOnly: true, cls: "icon-btn", label: t("drive.openNamed", { name: v.name }) }),
      );
      const hits = h("ul", { class: "search-hits", hidden: true });
      const item = h("li", { class: "video-item" }, row, hits);
      return { item, v, hits, name: norm(v.name) };
    });
    const rowById = new Map(rows.map((r) => [r.v.id, r]));
    const list = h("ul", { class: "video-list" });

    // --- sort and filters
    let view = readView(location.search);
    const sortSelect = h(
      "select",
      { class: "field field--sm", "aria-label": t("sort.label") },
      SORT_OPTIONS.map(([value, label]) => h("option", { value }, label)),
    );
    sortSelect.addEventListener("change", () => {
      saveSort(sortSelect.value);
      setView({ ...view, sort: sortSelect.value });
    });
    const filterBar = createFilterBar({ view, tags, withHas: true, onChange: (v) => setView(v) });
    const clearBtn = h(
      "button",
      { type: "button", class: "btn btn--ghost btn--sm", onclick: () => setView(clearFilters(view)) },
      icon("close", { size: 18 }),
      t("filter.clear"),
    );
    const toolbar = h("div", { class: "fn-toolbar view-bar" }, sortSelect, filterBar.el, clearBtn);
    const filteredEmpty = emptyState({
      icon: "video",
      title: t("folder.filteredEmpty"),
      action: h("button", { type: "button", class: "btn btn--secondary", onclick: () => setView(clearFilters(view)) }, t("filter.clear")),
    });

    // --- search (works inside the filtered list)
    let shownRows = rows;
    let input = null;
    let none = null;
    let search = null;
    if (videos.length > 3 || notes.length) {
      input = h("input", {
        type: "search",
        class: "field",
        placeholder: notes.length ? t("folder.searchAll") : t("folder.searchNames"),
        "aria-label": t("folder.searchLabel"),
        dir: "auto",
      });
      none = h("p", { class: "muted search-empty", hidden: true }, t("folder.searchNone"));
      input.addEventListener("input", runSearch);
      search = h("div", { class: "search" }, icon("search", { size: 18, cls: "search__icon" }), input, none);
    }

    function runSearch() {
      if (!input || !none) return;
      const q = norm(input.value);
      let shown = 0;
      const now = new Date();
      for (const r of shownRows) {
        const matches = q
          ? searchableNotes(notesByVideo.get(r.v.id) ?? [], view, now).filter((n) => norm(n.body).includes(q) || norm(n.audio?.transcript).includes(q))
          : [];
        const hit = !q || r.name.includes(q) || matches.length > 0;
        r.item.hidden = !hit;
        mount(
          r.hits,
          matches.slice(0, MAX_SNIPPETS).map((n) =>
            h(
              "li",
              null,
              h(
                "a",
                { href: `/v/${encodeURIComponent(n.videoId)}?t=${Math.floor(n.at)}&f=${fid}`, class: "search-hit" },
                h("span", { class: "search-hit__time", "aria-label": formatTime(n.at) }, ltr(clock(n.at))),
                h("span", { class: "search-hit__text" }, snippet(norm(n.body).includes(q) ? n.body : n.audio?.transcript, q)),
              ),
            ),
          ),
        );
        r.hits.hidden = matches.length === 0;
        if (hit) shown++;
      }
      none.hidden = shown > 0 || shownRows.length === 0;
    }

    function setView(next) {
      view = next;
      const q = writeView(view);
      history.replaceState(history.state, "", location.pathname + (q ? `?${q}` : ""));
      apply();
    }

    function apply() {
      const sort = effectiveSort(view, readSavedSort());
      sortSelect.value = sort;
      filterBar.set(view);
      clearBtn.hidden = !hasActiveFilters(view);
      const shown = sortVideos(filterVideos(videos, notesByVideo, view, new Date()), sort, notesByVideo);
      shownRows = shown.map((v) => rowById.get(v.id));
      mount(list, shownRows.map((r) => r.item));
      filteredEmpty.hidden = shownRows.length > 0;
      saveNav(folder.id, { ids: shown.map((v) => v.id), query: writeView(view), name: folder.name });
      runSearch();
    }

    mount(page, head, subs, toolbar, search, filteredEmpty, list);
    apply();
    for (const [id, el] of statusEls) drawStatus(el, folder.summary[id]);
  }

  load();
}

/** @param {HTMLElement} el @param {{ open: number, urgent: number, total: number } | undefined} s */
function drawStatus(el, s) {
  const total = s?.total ?? 0;
  const open = s?.open ?? 0;
  const urgent = s?.urgent ?? 0;
  if (!total) {
    el.className = "status status--none";
    mount(el, h("span", { class: "muted" }, t("folder.statusNone")));
  } else if (open > 0) {
    el.className = "status status--open";
    mount(
      el,
      h("span", { class: "pill pill--soft" }, t("folder.statusOpen", { n: open })),
      urgent > 0 ? h("span", { class: "pill pill--warm", title: t("folder.statusUrgentTitle") }, icon("flag", { size: 12 }), t("folder.statusUrgent", { n: urgent })) : null,
    );
  } else {
    el.className = "status status--done";
    mount(el, h("span", { class: "pill pill--done" }, icon("checkCircle", { size: 13 }), t("folder.statusAllDone")));
  }
}

/** Tall videos get a narrower box so rows stay short; wide ones keep the usual width. */
function setThumbShape(thumb, ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  thumb.style.aspectRatio = String(ratio);
  thumb.classList.toggle("thumb--tall", ratio < 0.9);
  thumb.classList.toggle("thumb--square", ratio >= 0.9 && ratio <= 1.1);
  thumb.classList.toggle("thumb--wide", ratio > 1.1);
}

/** Back to the parent folder when the server says it is reachable, else home. @param {{ id: string, name: string } | null} [parent] */
function backLink(parent = null) {
  if (parent) {
    return h("a", { href: `/f/${encodeURIComponent(parent.id)}`, class: "back-link" }, icon("back", { size: 18 }), h("span", { dir: "auto" }, parent.name || t("folder.parent")));
  }
  return h("a", { href: "/", class: "back-link" }, icon("back", { size: 18 }), t("nav.home"));
}

/** The folder's subfolders (from trusted sources only; the server leaves out the rest), or null. */
function subfolderList(subfolders) {
  if (!subfolders?.length) return null;
  return h(
    "section",
    { class: "subfolders", "aria-label": t("folder.subfolders") },
    h(
      "ul",
      { class: "list subfolders__list" },
      subfolders.map((f) =>
        h(
          "li",
          { class: "list-row" },
          h(
            "a",
            { href: `/f/${encodeURIComponent(f.id)}`, class: "list-row__main" },
            h("span", { class: "kind-icon kind-icon--folder" }, icon("folder", { size: 20 })),
            h("span", { class: "list-row__text" }, h("span", { class: "list-row__title", dir: "auto" }, f.name)),
          ),
        ),
      ),
    ),
  );
}
