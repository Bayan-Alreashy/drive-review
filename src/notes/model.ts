import type { Env } from "../core/env";
import { chunk, placeholders } from "./validate";
import { perms, readScope, replyPerms, videoCtx, type VideoCtx, type Viewer } from "./visibility";

/** Most notes one list request returns (equals the per-video cap). */
export const MAX_NOTES_PER_LIST = 2000;
/** Most replies one list request returns (oldest first). */
export const MAX_REPLIES_PER_LIST = 10000;

export interface Tag {
  id: string;
  name: string;
  color: string;
}

export interface Audio {
  url: string;
  mime: string;
  duration: number;
  size: number;
  transcriptStatus: "pending" | "done" | "failed" | "disabled";
  transcript: string | null;
}

/** A reply under a note. Only ever read through a parent the viewer may see. */
export interface Reply {
  id: string;
  noteId: string;
  body: string;
  author: { id: string; name: string };
  createdAt: number;
  updatedAt: number;
  canEdit: boolean;
  canDelete: boolean;
}

export interface ReplyRow {
  id: string;
  parent_id: string;
  body: string;
  author_id: string;
  author_name: string;
  created_at: number;
  updated_at: number;
}

export const SELECT_REPLY = "SELECT id, parent_id, body, author_id, author_name, created_at, updated_at FROM notes";

export interface Note {
  id: string;
  videoId: string;
  at: number;
  kind: "text" | "audio";
  body: string | null;
  status: "open" | "done";
  author: { id: string; name: string; guest: boolean };
  createdAt: number;
  updatedAt: number;
  tags: Tag[];
  audio: Audio | null;
  canDelete: boolean;
  canEdit: boolean;
  /** May mark it open/done. */
  canSetStatus: boolean;
  /** Replies, oldest first. */
  replies: Reply[];
}

export interface NoteRow {
  id: string;
  video_id: string;
  at_seconds: number;
  kind: "text" | "audio";
  body: string | null;
  audio_key: string | null;
  status: "open" | "done";
  author_id: string;
  author_name: string;
  author_guest: number | null;
  created_at: number;
  updated_at: number;
  a_mime: string | null;
  a_size: number | null;
  a_duration: number | null;
  a_transcript: string | null;
  a_status: Audio["transcriptStatus"] | null;
}

export const SELECT_NOTE = `SELECT n.id, n.video_id, n.at_seconds, n.kind, n.body, n.audio_key, n.status,
  n.author_id, n.author_name, n.created_at, n.updated_at,
  a.mime AS a_mime, a.size AS a_size, a.duration AS a_duration,
  a.transcript AS a_transcript, a.transcript_status AS a_status, u.is_guest AS author_guest
FROM notes n LEFT JOIN audio_uploads a ON a.key = n.audio_key LEFT JOIN users u ON u.id = n.author_id`;

export function toReply(r: ReplyRow, parentAuthorId: string, viewer: Viewer, ctx: VideoCtx): Reply {
  const p = replyPerms(viewer, r.author_id, parentAuthorId, ctx);
  return {
    id: r.id,
    noteId: r.parent_id,
    body: r.body,
    author: { id: r.author_id, name: r.author_name },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    canEdit: p.edit,
    canDelete: p.del,
  };
}

function groupReplies(rows: ReplyRow[]): Map<string, ReplyRow[]> {
  const m = new Map<string, ReplyRow[]>();
  for (const r of rows) {
    const list = m.get(r.parent_id) ?? [];
    list.push(r);
    m.set(r.parent_id, list);
  }
  return m;
}

/**
 * Replies of the given notes, oldest first, in one statement (IDs as one JSON
 * parameter). Callers pass only notes the viewer may see: every reply of a
 * visible note is visible, so no per-reply filtering is needed.
 */
export function repliesStmt(env: Env, noteIds: string[]): D1PreparedStatement {
  return env.DB.prepare(
    `${SELECT_REPLY} WHERE parent_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid LIMIT ${MAX_REPLIES_PER_LIST}`,
  ).bind(JSON.stringify(noteIds));
}

function toNote(r: NoteRow, tags: Tag[], replies: ReplyRow[], viewer: Viewer, ctx: VideoCtx): Note {
  const p = perms(viewer, r.author_id, ctx);
  return {
    id: r.id,
    videoId: r.video_id,
    at: r.at_seconds,
    kind: r.kind,
    body: r.body,
    status: r.status,
    author: { id: r.author_id, name: r.author_name, guest: !!r.author_guest },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    tags,
    audio:
      r.kind === "audio" && r.a_mime
        ? {
            url: `/api/audio/${r.id}`,
            mime: r.a_mime,
            duration: r.a_duration ?? 0,
            size: r.a_size ?? 0,
            transcriptStatus: r.a_status ?? "pending",
            transcript: r.a_transcript,
          }
        : null,
    canDelete: p.del,
    canEdit: p.edit,
    canSetStatus: p.status,
    replies: replies.map((x) => toReply(x, r.author_id, viewer, ctx)),
  };
}

function groupTags(rows: (Tag & { note_id: string })[]): Map<string, Tag[]> {
  const m = new Map<string, Tag[]>();
  for (const r of rows) {
    const list = m.get(r.note_id) ?? [];
    list.push({ id: r.id, name: r.name, color: r.color });
    m.set(r.note_id, list);
  }
  return m;
}

/** One note (never a reply), or null when missing or hidden from this viewer. */
export async function getNote(env: Env, id: string, viewer: Viewer): Promise<Note | null> {
  const [rowRes, tagRes, replyRes] = await env.DB.batch([
    env.DB.prepare(`${SELECT_NOTE} WHERE n.id = ? AND n.parent_id IS NULL`).bind(id),
    env.DB.prepare(
      `SELECT nt.note_id, t.id, t.name, t.color FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
       WHERE nt.note_id = ? ORDER BY t.name`,
    ).bind(id),
    repliesStmt(env, [id]),
  ]);
  const row = (rowRes!.results as NoteRow[])[0];
  if (!row) return null;
  const ctx = await videoCtx(env, viewer.mode, row.video_id);
  if (!perms(viewer, row.author_id, ctx).see) return null;
  const tags = groupTags(tagRes!.results as (Tag & { note_id: string })[]).get(id) ?? [];
  return toNote(row, tags, replyRes!.results as ReplyRow[], viewer, ctx);
}

/** Notes of one video this viewer may see, ordered by position, optionally filtered by tag and status. */
export async function listNotes(
  env: Env,
  videoId: string,
  filter: { tag?: string; status?: "open" | "done" },
  viewer: Viewer,
): Promise<Note[]> {
  const scope = readScope(viewer);
  if (scope === "none") return [];
  // Replies are never listed as notes; they come with their parent below.
  const where = ["n.video_id = ?", "n.parent_id IS NULL"];
  const params: string[] = [videoId];
  if (scope) {
    where.push("n.author_id = ?");
    params.push(scope);
  }
  if (filter.status) {
    where.push("n.status = ?");
    params.push(filter.status);
  }
  if (filter.tag) {
    where.push("EXISTS (SELECT 1 FROM note_tags f WHERE f.note_id = n.id AND f.tag_id = ?)");
    params.push(filter.tag);
  }
  const { results: all } = await env.DB.prepare(
    `${SELECT_NOTE} WHERE ${where.join(" AND ")} ORDER BY n.at_seconds, n.created_at, n.id LIMIT ${MAX_NOTES_PER_LIST}`,
  )
    .bind(...params)
    .all<NoteRow>();
  if (!all.length) return [];
  // Own notes only: no Drive lookup needed.
  const ctx = scope ? { parentIds: [] } : await videoCtx(env, viewer.mode, videoId);
  const rows = all.filter((r) => perms(viewer, r.author_id, ctx).see);
  return withTags(env, rows, () => ctx, viewer);
}

/**
 * Attaches tags (in chunks of 90 IDs) and replies (one statement), all in one
 * batch, and builds Notes. `rows` must be top-level notes the viewer may see.
 */
export async function withTags(env: Env, rows: NoteRow[], ctxFor: (videoId: string) => VideoCtx, viewer: Viewer): Promise<Note[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const res = await env.DB.batch([
    repliesStmt(env, ids),
    // Tags of the returned notes only, in chunks of at most 90 IDs.
    ...chunk(ids, 90).map((part) =>
      env.DB.prepare(
        `SELECT nt.note_id, t.id, t.name, t.color FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
         WHERE nt.note_id IN (${placeholders(part.length)}) ORDER BY t.name`,
      ).bind(...part),
    ),
  ]);
  const replies = groupReplies(res[0]!.results as ReplyRow[]);
  const tags = groupTags(res.slice(1).flatMap((r) => r.results as (Tag & { note_id: string })[]));
  return rows.map((r) => toNote(r, tags.get(r.id) ?? [], replies.get(r.id) ?? [], viewer, ctxFor(r.video_id)));
}
