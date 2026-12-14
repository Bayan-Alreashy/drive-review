// Formatting helpers in the active language (js/i18n.js). Western digits in Arabic too, so times
// read like the player.
import { getLocale, t } from "./i18n.js";

/** 75.4 -> "01:15", 3725 -> "1:02:05" */
export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return hh ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

const dateFmt = new Intl.DateTimeFormat(getLocale(), { day: "numeric", month: "short", year: "numeric", numberingSystem: "latn" });
const dateTimeFmt = new Intl.DateTimeFormat(getLocale(), { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", numberingSystem: "latn" });
const rel = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto", style: "short", numberingSystem: "latn" });

/** Unix seconds, ms, or ISO string -> Date */
export function toDate(v) {
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v);
  return new Date(v);
}

export function formatDate(v) {
  const d = toDate(v);
  return Number.isNaN(d.getTime()) ? "" : dateFmt.format(d);
}

/** Relative for the last week, a date otherwise. */
export function formatRelative(v) {
  const d = toDate(v);
  if (Number.isNaN(d.getTime())) return "";
  const diff = (d.getTime() - Date.now()) / 1000;
  const a = Math.abs(diff);
  if (a < 60) return t("time.now");
  if (a < 3600) return rel.format(Math.round(diff / 60), "minute");
  if (a < 86400) return rel.format(Math.round(diff / 3600), "hour");
  if (a < 7 * 86400) return rel.format(Math.round(diff / 86400), "day");
  return dateTimeFmt.format(d);
}

/** Counted nouns: plural forms per language (js/lang/*.js "count.*"). */
export const countNotes = (n) => t("count.notes", { n });
export const countOpen = (n) => t("count.open", { n });
export const countVideos = (n) => t("count.videos", { n });
export const countReplies = (n) => t("count.replies", { n });
export const countDevices = (n) => t("count.devices", { n });
export const countLinks = (n) => t("count.links", { n });

/** Tag palette keys (docs/API.md, "Notes"). */
export const TAG_COLORS = ["red", "orange", "amber", "green", "teal", "blue", "indigo", "purple", "pink", "gray"];
export function tagColor(c) {
  return TAG_COLORS.includes(c) ? c : "gray";
}

/** The tag the API uses for the "urgent" count. */
export const URGENT_TAG_ID = "tag_urgent_000000000000";

/** Player-style clock for the UI: 8 -> "0:08", 754 -> "12:34", 3725 -> "1:02:05". */
export function clock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}
