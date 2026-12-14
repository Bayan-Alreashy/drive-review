// Sort, filters and video-to-video navigation shared by the folder page, the
// folder's notes page and the watch page. Pure functions: no DOM and no
// storage (callers pass `now` and stored values in), so they run in unit tests.
import { formatTime, URGENT_TAG_ID } from "./format.js";
import { t as tr } from "./i18n.js";

export const SORTS = ["name-asc", "name-desc", "notes-new", "notes-old", "added-new", "added-old"];
export const DEFAULT_SORT = "name-asc";
/** localStorage: the sort last picked on a folder page, used when the address has none. */
export const SORT_KEY = "dr-folder-sort";
/** sessionStorage: the video list last shown for a folder (for the watch page arrows). */
export const navKey = (folderId) => `dr-nav:${folderId}`;
/** Bulk request limits: MAX_BULK_IDS (src/notes/validate.ts) and MAX_BULK_VIDEOS (src/notes/routes.ts). */
export const BULK_IDS = 500;
export const BULK_VIDEOS = 20;

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;
const TAG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const isDriveIdLike = (s) => typeof s === "string" && DRIVE_ID_RE.test(s);

const pick = (v, allowed) => (allowed.includes(v) ? v : "");

/**
 * @typedef {{ sort: string | null, has: "" | "yes" | "no", status: "" | "open" | "done", urgent: boolean,
 *   when: "" | "today" | "yesterday", kind: "" | "audio" | "text", tag: string }} View
 */

/** @param {string | URLSearchParams} [input] @returns {View} */
export function readView(input) {
  const p = input instanceof URLSearchParams ? input : new URLSearchParams(input ?? "");
  const sort = p.get("sort");
  const tag = p.get("tag") ?? "";
  return {
    sort: SORTS.includes(sort) ? sort : null,
    has: pick(p.get("has"), ["yes", "no"]),
    status: pick(p.get("status"), ["open", "done"]),
    urgent: p.get("urgent") === "1",
    when: pick(p.get("when"), ["today", "yesterday"]),
    kind: pick(p.get("kind"), ["audio", "text"]),
    tag: TAG_ID_RE.test(tag) ? tag : "",
  };
}

/** Query string (without "?") holding only what is set; "" when nothing is. @param {View} v */
export function writeView(v) {
  const p = new URLSearchParams();
  if (v.sort) p.set("sort", v.sort);
  if (v.has) p.set("has", v.has);
  if (v.status) p.set("status", v.status);
  if (v.urgent) p.set("urgent", "1");
  if (v.when) p.set("when", v.when);
  if (v.kind) p.set("kind", v.kind);
  if (v.tag) p.set("tag", v.tag);
  return p.toString();
}

/** Any filter on the notes themselves (everything but "has" and the sort). @param {View} v */
export const noteFiltersActive = (v) => !!(v.status || v.urgent || v.when || v.kind || v.tag);
/** @param {View} v */
export const hasActiveFilters = (v) => !!v.has || noteFiltersActive(v);
/** @param {View} v @returns {View} */
export const clearFilters = (v) => ({ sort: v.sort, has: "", status: "", urgent: false, when: "", kind: "", tag: "" });
/** The address wins, then the saved sort, then name order. @param {View} v @param {string | null} saved */
export const effectiveSort = (v, saved) => v.sort ?? (SORTS.includes(saved) ? saved : DEFAULT_SORT);

const sec = (d) => Math.floor(d.getTime() / 1000);
/** Local midnights around `now`, in unix seconds. @param {Date} now */
export function dayBounds(now) {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();
  return { yesterday: sec(new Date(y, m, d - 1)), today: sec(new Date(y, m, d)), tomorrow: sec(new Date(y, m, d + 1)) };
}

/** True when the note passes every note filter in `v` ("has" is ignored). @param {any} n @param {View} v @param {Date} now */
export function noteMatches(n, v, now) {
  if (v.status && n.status !== v.status) return false;
  if (v.kind && n.kind !== v.kind) return false;
  const tags = Array.isArray(n.tags) ? n.tags : [];
  if (v.urgent && !tags.some((t) => t.id === URGENT_TAG_ID)) return false;
  if (v.tag && !tags.some((t) => t.id === v.tag)) return false;
  if (v.when) {
    const b = dayBounds(now);
    const [from, to] = v.when === "today" ? [b.today, b.tomorrow] : [b.yesterday, b.today];
    const t = Number(n.createdAt);
    if (!(t >= from && t < to)) return false;
  }
  return true;
}

/** Notes of one video that search may use: all of them, or only those the active note filters keep. @param {any[]} list @param {View} v @param {Date} now */
export const searchableNotes = (list, v, now) => (noteFiltersActive(v) ? list.filter((n) => noteMatches(n, v, now)) : list);

/** @param {any[]} notes @returns {Map<string, any[]>} */
export function groupByVideo(notes) {
  const m = new Map();
  for (const n of notes) {
    const list = m.get(n.videoId) ?? [];
    list.push(n);
    m.set(n.videoId, list);
  }
  return m;
}

/**
 * "Without notes" ignores the other filters. Otherwise a video shows when at
 * least one of its notes matches every note filter.
 * @param {any[]} list notes of one video @param {View} v @param {Date} now
 */
export function videoMatches(list, v, now) {
  if (v.has === "no") return list.length === 0;
  if (!noteFiltersActive(v)) return v.has === "yes" ? list.length > 0 : true;
  return list.some((n) => noteMatches(n, v, now));
}

/** Keeps the input order. @param {any[]} videos @param {Map<string, any[]>} byVideo @param {View} v @param {Date} now */
export function filterVideos(videos, byVideo, v, now) {
  return videos.filter((x) => videoMatches(byVideo.get(x.id) ?? [], v, now));
}

const collator = new Intl.Collator("ar", { numeric: true });
const byName = (a, b) => collator.compare(String(a.name ?? ""), String(b.name ?? ""));

/** Compare by `key`; missing values (null or "") always last; ties by name. */
function by(key, dir) {
  return (a, b) => {
    const x = key(a);
    const y = key(b);
    const xm = x === null || x === "";
    const ym = y === null || y === "";
    if (xm || ym) return xm === ym ? byName(a, b) : xm ? 1 : -1;
    return (x < y ? -1 : x > y ? 1 : 0) * dir || byName(a, b);
  };
}

/** A sorted copy. Unknown sorts mean name order. @param {any[]} videos @param {string} sort @param {Map<string, any[]>} byVideo */
export function sortVideos(videos, sort, byVideo) {
  const latest = new Map();
  for (const [id, list] of byVideo) latest.set(id, list.reduce((m, n) => Math.max(m, Number(n.createdAt) || 0), 0) || null);
  const lastNote = (v) => latest.get(v.id) ?? null;
  const added = (v) => v.createdTime ?? "";
  const cmp =
    {
      "name-desc": (a, b) => byName(b, a),
      "notes-new": by(lastNote, -1),
      "notes-old": by(lastNote, 1),
      "added-new": by(added, -1),
      "added-old": by(added, 1),
    }[sort] ?? byName;
  return [...videos].sort(cmp);
}

/** Splits note IDs so each request stays within both server limits. @param {any[]} notes */
export function batchIds(notes, maxIds = BULK_IDS, maxVideos = BULK_VIDEOS) {
  const out = [];
  let ids = [];
  let vids = new Set();
  for (const n of notes) {
    if (ids.length >= maxIds || (!vids.has(n.videoId) && vids.size >= maxVideos)) {
      out.push(ids);
      ids = [];
      vids = new Set();
    }
    ids.push(n.id);
    vids.add(n.videoId);
  }
  if (ids.length) out.push(ids);
  return out;
}

/** The saved list `{ ids, query, name }`, or null when missing or malformed. @param {string | null} raw */
export function parseNav(raw) {
  let v;
  try {
    v = JSON.parse(raw ?? "");
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || !Array.isArray(v.ids) || !v.ids.every(isDriveIdLike)) return null;
  return { ids: v.ids, query: typeof v.query === "string" ? v.query : "", name: typeof v.name === "string" ? v.name : "" };
}

/** Position (1-based) and neighbours of `id`, or null when it is not in the list. @param {string[]} ids @param {string} id */
export function neighbors(ids, id) {
  const i = ids.indexOf(id);
  if (i < 0) return null;
  return { index: i + 1, total: ids.length, prev: ids[i - 1] ?? null, next: ids[i + 1] ?? null };
}

/** One-line text of a note: the text, or an audio note's transcript, caption, or "(voice recording)" in the active language. */
export function noteText(n) {
  const what = n.kind === "audio" ? n.audio?.transcript || n.body || tr("note.voiceParen") : n.body ?? "";
  return String(what).replace(/\s+/g, " ").trim();
}

/** One line per reply of a note, oldest first: "↳ name: text" after `indent`. @param {any} n */
export function replyLines(n, indent = "  ") {
  const list = Array.isArray(n?.replies) ? n.replies : [];
  return list.map((r) => `${indent}↳ ${r.author?.name ?? ""}: ${String(r.body ?? "").replace(/\s+/g, " ").trim()}`);
}

/**
 * WhatsApp quote: per video, the name in bold, its link (with the folder),
 * then one "> mm:ss — name: text" line per note, its replies under it.
 * @param {[any, any[]][]} groups @param {string} origin @param {string} folderId
 */
export function quoteText(groups, origin, folderId) {
  return groups
    .map(([v, list]) =>
      [
        `*${v.name}*`,
        `${origin}/v/${encodeURIComponent(v.id)}?f=${encodeURIComponent(folderId)}`,
        ...list.flatMap((n) => [`> ${formatTime(n.at)} — ${n.author?.name ?? ""}: ${noteText(n)}`, ...replyLines(n)]),
      ].join("\n"),
    )
    .join("\n\n");
}

/** "Copy all": per video its name, then "  mm:ss — name: text" per note, its replies indented under it. @param {[any, any[]][]} groups */
export function allNotesText(groups) {
  return groups
    .map(([v, list]) => [v.name, ...list.flatMap((n) => [`  ${formatTime(n.at)} — ${n.author?.name ?? ""}: ${noteText(n)}`, ...replyLines(n, "    ")])].join("\n"))
    .join("\n\n");
}
