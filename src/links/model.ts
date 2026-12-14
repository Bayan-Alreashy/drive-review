import type { Env } from "../core/env";

/** Code of a shared link (`?m=<code>`): 10 base64url chars (7 random bytes). */
export const LINK_CODE_RE = /^[A-Za-z0-9_-]{10}$/;
export const LINK_CODE_BYTES = 7;
/** Longest message shown in a link preview, in characters (code points). */
export const MAX_LINK_NOTE = 120;
/** Links one request may make. */
export const MAX_LINK_ITEMS = 20;
/** Links shown in a person's history. */
export const LINK_HISTORY = 50;

export type LinkKind = "video" | "folder";

export interface LinkRow {
  code: string;
  kind: LinkKind;
  target_id: string;
  title: string;
  note: string | null;
  created_by: string;
  created_at: number;
}

/** Path of the tool link: `/v/<id>?m=<code>` or `/f/<id>?m=<code>`. */
export const linkPath = (kind: LinkKind, id: string, code: string) =>
  `/${kind === "folder" ? "f" : "v"}/${encodeURIComponent(id)}?m=${code}`;

/**
 * One line of plain text: control characters and line breaks become spaces,
 * runs of spaces collapse, ends trimmed. Returns "" when nothing is left.
 */
export function cleanNote(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
}

/** Cut to MAX_LINK_NOTE characters without splitting a surrogate pair. */
export const cutNote = (s: string) => Array.from(s).slice(0, MAX_LINK_NOTE).join("");

/** The preview message for `?m=<code>` on the page of `targetId`, or null. */
export async function previewNote(env: Env, code: string | undefined, targetId: string): Promise<string | null> {
  if (!code || !LINK_CODE_RE.test(code)) return null;
  const row = await env.DB.prepare("SELECT target_id, note FROM shared_links WHERE code = ?")
    .bind(code)
    .first<{ target_id: string; note: string | null }>();
  if (!row || row.target_id !== targetId || !row.note) return null;
  const note = cutNote(cleanNote(row.note));
  return note || null;
}
