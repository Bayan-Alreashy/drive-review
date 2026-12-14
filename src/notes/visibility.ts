import type { Env, SessionUser } from "../core/env";
import { getSetting, SETTING } from "../core/settings";
import { getFileRaw, SHORTCUT_MIME, type DriveFile } from "../drive/api";

/**
 * Who sees a note. One place, used by every note read and write path.
 *
 * - The host sees and may do everything.
 * - The author sees, edits, sets status and deletes their own notes
 *   (from their Google account, or from their browser when a guest).
 * - "Staff" for the video see every note on it, set status and delete, but
 *   never edit someone else's text. Who is staff depends on the mode:
 *     editors: anyone on the editor list (the default);
 *     folder:  an editor assigned to the video's Drive folder.
 *   The former "owner" mode (the Drive file's owner) was removed: migration 0010 rewrites a stored
 *   "owner" to "editors", and getMode() reads any value it does not know as "editors".
 * - Everyone else sees nothing; hidden notes answer 404.
 */
export type VisibilityMode = "editors" | "folder";
export const MODES: readonly VisibilityMode[] = ["editors", "folder"];

export interface VideoCtx {
  parentIds: string[];
}
const EMPTY: VideoCtx = { parentIds: [] };

export async function getMode(env: Env): Promise<VisibilityMode> {
  const v = await getSetting(env, SETTING.notesVisibility);
  return (MODES as readonly string[]).includes(v ?? "") ? (v as VisibilityMode) : "editors";
}

// ---- Drive context (parents, for "folder" mode), cached per isolate ----

const CTX_TTL_MS = 10 * 60_000;
const CTX_MAX = 2000;
const cache = new Map<string, { ctx: VideoCtx; exp: number }>();

export function ctxOf(f: DriveFile): VideoCtx {
  return {
    parentIds: (f.parents ?? []).filter((p) => typeof p === "string"),
  };
}

export function rememberCtx(videoId: string, ctx: VideoCtx): void {
  if (cache.size >= CTX_MAX) cache.clear();
  cache.set(videoId, { ctx, exp: Date.now() + CTX_TTL_MS });
}

export function forgetVideoCtx(id?: string): void {
  if (id === undefined) cache.clear();
  else cache.delete(id);
}

/** Parents of a video. Empty (fail closed) when Drive cannot answer. */
export async function videoCtx(env: Env, mode: VisibilityMode, videoId: string): Promise<VideoCtx> {
  if (mode === "editors") return EMPTY;
  const hit = cache.get(videoId);
  if (hit && hit.exp > Date.now()) return hit.ctx;
  try {
    let f = await getFileRaw(env, videoId);
    if (f.mimeType === SHORTCUT_MIME && f.shortcutDetails?.targetId) f = await getFileRaw(env, f.shortcutDetails.targetId);
    const ctx = ctxOf(f);
    rememberCtx(videoId, ctx);
    return ctx;
  } catch {
    return EMPTY;
  }
}

// ---- The viewer ----

export interface Viewer {
  user: SessionUser | null;
  mode: VisibilityMode;
  /** Folder IDs this editor is assigned to (folder mode only). */
  folders: Set<string>;
}

export async function viewerFor(env: Env, user: SessionUser | null): Promise<Viewer> {
  const mode = await getMode(env);
  const folders = new Set<string>();
  if (mode === "folder" && user?.role === "editor" && user.email) {
    const { results } = await env.DB.prepare("SELECT folder_id FROM folder_editors WHERE email = ?")
      .bind(user.email.toLowerCase())
      .all<{ folder_id: string }>();
    for (const r of results) folders.add(r.folder_id);
  }
  return { user, mode, folders };
}

export function isStaffFor(v: Viewer, ctx: VideoCtx): boolean {
  const u = v.user;
  if (!u || u.guest) return false;
  if (u.role === "host") return true;
  switch (v.mode) {
    case "editors":
      return u.role === "editor";
    case "folder":
      return u.role === "editor" && ctx.parentIds.some((p) => v.folders.has(p));
  }
}

export interface NotePerms {
  see: boolean;
  status: boolean;
  del: boolean;
  edit: boolean;
}
const NONE: NotePerms = { see: false, status: false, del: false, edit: false };
const ALL: NotePerms = { see: true, status: true, del: true, edit: true };

export function perms(v: Viewer, authorId: string, ctx: VideoCtx): NotePerms {
  const u = v.user;
  if (!u) return NONE;
  if (u.role === "host" || u.id === authorId) return ALL;
  if (isStaffFor(v, ctx)) return { see: true, status: true, del: true, edit: false };
  return NONE;
}

export interface ReplyPerms {
  see: boolean;
  edit: boolean;
  del: boolean;
}

/**
 * A reply is seen by whoever sees its parent, and by its own author. Its author
 * and the host edit it; staff for the video may also delete it.
 */
export function replyPerms(v: Viewer, replyAuthorId: string, parentAuthorId: string, ctx: VideoCtx): ReplyPerms {
  const u = v.user;
  if (!u) return { see: false, edit: false, del: false };
  const mine = u.id === replyAuthorId;
  const see = mine || perms(v, parentAuthorId, ctx).see;
  if (!see) return { see: false, edit: false, del: false };
  const edit = mine || u.role === "host";
  return { see, edit, del: edit || isStaffFor(v, ctx) };
}

export const canSee = (v: Viewer, authorId: string, ctx: VideoCtx) => perms(v, authorId, ctx).see;

/**
 * Narrows note queries before reading anything: "none" = this viewer sees no
 * notes at all (not signed in); an author ID = only that person's notes can
 * be visible; null = anything may be visible, filter with perms().
 */
export function readScope(v: Viewer): "none" | string | null {
  const u = v.user;
  if (!u) return "none";
  if (u.role === "host") return null;
  if (u.guest) return u.id;
  return u.role === "editor" ? null : u.id;
}

/** True when a Drive listing entry carries real Drive context (not a stand-in for a shortcut). */
export const hasDriveCtx = (f: DriveFile) => Array.isArray(f.owners) || Array.isArray(f.parents);
