import type { Lang } from "../core/i18n";

/**
 * Copy for notifications, in Arabic or English (the recipient's users.lang, else the instance default) (in-app list, push via /api/notifications/latest, email).
 * Never takes note or reply text, except `snippet`: the first 40 characters of the
 * recipient's OWN note, shown on reply notifications.
 */

export type NotifKind = "notes_added" | "edits_done" | "reply";

export interface NotifView {
  kind: NotifKind;
  folderId: string | null;
  folderName: string | null;
  videoId: string | null;
  actors: string[];
  count: number;
  /** Reply rows only: start of the recipient's own note (null when it is gone). */
  snippet?: string | null;
}

/** Same strings as "push.title" / "push.fallback" in public/js/lang/*.js. */
export const DEFAULT_TITLES: Record<Lang, string> = { ar: "أداة المراجعة", en: "Review tool" };
export const FALLBACK_BODIES: Record<Lang, string> = { ar: "لديك إشعار جديد", en: "You have a new notification" };
export const DEFAULT_TITLE = DEFAULT_TITLES.ar;
export const FALLBACK_BODY = FALLBACK_BODIES.ar;
export const SNIPPET_CHARS = 40;

/**
 * One line, no control or direction-override characters, at most `max` characters.
 * `keepIsolates` keeps FSI/PDI (U+2068/U+2069): only for text this file built with iso().
 */
export function cleanText(v: unknown, max = 200, keepIsolates = false): string {
  if (typeof v !== "string") return "";
  const s = v
    .normalize("NFC")
    .replace(keepIsolates ? /[\u0000-\u001f\u007f‎‏‪-‮⁦⁧]/g : /[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...s];
  return chars.length > max ? chars.slice(0, max).join("") + "…" : s;
}

/**
 * Wraps text taken from people (a name, a folder name, a snippet) in Unicode isolates (FSI U+2068 …
 * PDI U+2069), so an Arabic name in an English sentence (or the reverse) keeps the sentence in order.
 * cleanText removes any isolates or overrides the value itself carried.
 */
export const iso = (s: string): string => `\u2068${s}\u2069`;

/** First SNIPPET_CHARS characters of a note, one line. */
export function snippetOf(body: string | null | undefined): string | null {
  const s = cleanText(body ?? "", SNIPPET_CHARS);
  return s || null;
}

/** «ملاحظة واحدة», «ملاحظتين», «3 ملاحظات», «11 ملاحظة» / "1 note", "3 notes". */
export function countNotes(n: number, lang: Lang = "ar"): string {
  if (lang === "en") return n <= 1 ? "1 note" : `${n} notes`;
  if (n <= 1) return "ملاحظة واحدة";
  if (n === 2) return "ملاحظتين";
  if (n <= 10) return `${n} ملاحظات`;
  return `${n} ملاحظة`;
}

/** «جلسة واحدة», «جلستين», «3 جلسات», «11 جلسة» / "1 session", "3 sessions". */
export function countSessions(n: number, lang: Lang = "ar"): string {
  if (lang === "en") return n <= 1 ? "1 session" : `${n} sessions`;
  if (n <= 1) return "جلسة واحدة";
  if (n === 2) return "جلستين";
  if (n <= 10) return `${n} جلسات`;
  return `${n} جلسة`;
}

/** «ليلى», «ليلى وسامي», «ليلى وسامي وآخرون» / "Layla", "Layla and Sami", "Layla, Sami and others". */
export function actorsText(names: string[], lang: Lang = "ar"): string {
  const list = [...new Set(names.map((n) => cleanText(n, 40)).filter(Boolean))];
  const en = lang === "en";
  if (!list.length) return en ? "Someone" : "أحدهم";
  const [a, b] = list.map(iso);
  if (list.length === 1) return a!;
  if (list.length === 2) return en ? `${a} and ${b}` : `${a} و${b}`;
  return en ? `${a}, ${b} and others` : `${a} و${b} وآخرون`;
}

const session = (name: string | null, lang: Lang) => {
  const n = cleanText(name ?? "", 120);
  const shown = n ? iso(n) : lang === "en" ? "untitled" : "بلا اسم";
  return lang === "en" ? `session "${shown}"` : `جلسة "${shown}"`;
};

/** The text of one notification. */
export function lineFor(r: NotifView, lang: Lang = "ar"): string {
  const en = lang === "en";
  switch (r.kind) {
    case "notes_added":
      return en
        ? `${actorsText(r.actors, lang)} added ${countNotes(r.count, lang)} to ${session(r.folderName, lang)}`
        : `أضاف ${actorsText(r.actors)} ${countNotes(r.count)} على ${session(r.folderName, lang)}`;
    case "edits_done":
      return en ? `Notes done on ${session(r.folderName, lang)}` : `أُنجزت التعديلات على ${session(r.folderName, lang)}`;
    case "reply": {
      const who = actorsText(r.actors, lang);
      const snip = r.snippet ? iso(r.snippet) : "";
      if (en) return snip ? `${who} replied to your note: "${snip}"` : `${who} replied to your note`;
      return snip ? `${who} ردّ على ملاحظتك: "${snip}"` : `${who} ردّ على ملاحظتك`;
    }
  }
}

/** Where a notification opens: the session's notes page, or the video for replies. */
export function urlFor(r: Pick<NotifView, "kind" | "folderId" | "videoId">): string {
  if (r.kind === "reply" && r.videoId) return `/v/${encodeURIComponent(r.videoId)}`;
  if (r.folderId) return `/f/${encodeURIComponent(r.folderId)}/notes`;
  if (r.videoId) return `/v/${encodeURIComponent(r.videoId)}`;
  return "/notifications";
}

/**
 * One sentence for several notifications at once (an email subject, a push body).
 * One row: its own line. Only notes_added on several sessions: «أُضيفت ملاحظات على 3 جلسات».
 * Only edits_done: «أُنجزت التعديلات على 3 جلسات». Anything else: «لديك N إشعارات جديدة».
 */
export function summaryOf(rows: NotifView[], lang: Lang = "ar"): { text: string; url: string } {
  const en = lang === "en";
  if (!rows.length) return { text: FALLBACK_BODIES[lang], url: "/notifications" };
  if (rows.length === 1) return { text: lineFor(rows[0]!, lang), url: urlFor(rows[0]!) };
  const kinds = new Set(rows.map((r) => r.kind));
  // Sessions without a folder ID (rows that link a video) are told apart by their video.
  const folders = new Set(rows.map((r) => r.folderId ?? `v:${r.videoId ?? ""}`));
  if (kinds.size === 1 && folders.size === 1 && rows[0]!.kind === "notes_added") {
    // Same session from several scans: add them up.
    const merged: NotifView = { ...rows[0]!, actors: rows.flatMap((r) => r.actors), count: rows.reduce((s, r) => s + r.count, 0) };
    return { text: lineFor(merged, lang), url: urlFor(merged) };
  }
  if (kinds.size === 1 && rows[0]!.kind === "notes_added") {
    const n = countSessions(folders.size, lang);
    return { text: en ? `Notes added to ${n}` : `أُضيفت ملاحظات على ${n}`, url: "/notifications" };
  }
  if (kinds.size === 1 && rows[0]!.kind === "edits_done") {
    const n = countSessions(folders.size, lang);
    return { text: en ? `Notes done on ${n}` : `أُنجزت التعديلات على ${n}`, url: "/notifications" };
  }
  return { text: en ? `You have ${rows.length} new notifications` : `لديك ${countNew(rows.length)}`, url: "/notifications" };
}

function countNew(n: number): string {
  if (n === 2) return "إشعارين جديدين";
  if (n <= 10) return `${n} إشعارات جديدة`;
  return `${n} إشعاراً جديداً`;
}
