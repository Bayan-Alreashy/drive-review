import type { Env } from "../core/env";
import { randomId } from "../core/crypto";
import { DAY, now } from "../core/time";
import { DriveNotSharedError, DriveUpstreamError, getFileRaw, SHORTCUT_MIME, type DriveFile } from "../drive/api";
import { getMode, type VisibilityMode } from "../notes/visibility";
import { deliver, emailWanted, pushWanted, RECIPIENT_COLS, type DeliverReport, type Recipient } from "./deliver";
import { gmailUsable } from "./gmail";
import { cleanText } from "./text";

/**
 * The hourly scan (cron SCAN_CRON). Notes are grouped by session (the Drive folder of the video);
 * a session is sent once its newest new note is SETTLE_SEC old. Then everything pending is delivered.
 *
 * Window: notes (not replies) created after `last_scan_at`. When something has to wait (a session not
 * settled yet, a video whose folder is not known yet), `last_scan_at` stays just before it; notes already
 * counted are skipped through `video_folders.notified_until`, so a held window never counts a note twice.
 *
 * The scan reads up to SCAN_LAG seconds ago, so a note written while the scan runs is not skipped.
 *
 * Subrequests per run: Drive token 1 + files.get ≤ MAX_DRIVE_LOOKUPS (8) [+2 if Google rejects the cached
 * token once] + deliver() (Gmail token 1 + ≤ 20 emails + ≤ 15 pushes) = 45, at most 47 < 50.
 * D1: about nine queries, grouped in batches. Hourly that is 24 runs a day: still 2 of the free plan's 5
 * cron triggers, each run within the 50-subrequest limit, and D1 use far under the free daily limits.
 */
export const SCAN_CRON = "0 * * * *";
export const SETTLE_SEC = 30 * 60;
/** Drive files.get calls per run (videos, shortcut targets and folder names together). */
export const MAX_DRIVE_LOOKUPS = 8;
/** A video Drive keeps failing on (transient errors) stops holding the window after this long. */
export const GIVE_UP_SEC = DAY;
/** Errors that would hit every lookup this run: no status (network, token, config), 401, 403 (rate limit), 408, 429, 5xx. */
function isTransient(err: unknown): boolean {
  if (!(err instanceof DriveUpstreamError)) return true;
  const st = err.status;
  if (st === undefined) return err.message.startsWith("Drive request failed");
  return st === 401 || st === 403 || st === 408 || st === 429 || st >= 500;
}
/** Notes newer than this are left for the next run (they may still be committing while we read). */
export const SCAN_LAG = 120;
/** First run ever looks back this far, not at the whole history. */
export const FIRST_WINDOW_SEC = 6 * 3600;
/** A window held back longer than this is cut (notes older than that are not announced). */
export const MAX_WINDOW_SEC = 7 * DAY;
/** Cached folders are looked up again after this (a moved video, a renamed folder), when budget is left. */
export const FOLDER_STALE_SEC = 30 * DAY;
const MAX_GROUPS = 3000;
/** Known folder names, from every table that records one (first match wins). */
const FOLDER_NAME_SQL = [
  "SELECT folder_id, MAX(folder_name) AS name FROM video_folders WHERE folder_name IS NOT NULL GROUP BY folder_id",
  "SELECT folder_id, folder_name FROM folder_editors",
].join(" UNION ALL ");
const ROWS_PER_INSERT = 400;

interface NoteGroup {
  video_id: string;
  author_id: string;
  author_name: string;
  cnt: number;
  first_at: number;
  last_at: number;
}
interface DoneGroup {
  author_id: string;
  video_id: string;
  first_done: number;
}
type Kind = "notes_added" | "edits_done";
interface VideoFolder {
  video_id: string;
  folder_id: string | null;
  folder_name: string | null;
  owner_emails: string;
  resolved_at: number;
}
interface StaffRow extends Recipient {
  role: "host" | "editor";
  he_email: string;
}
interface EditsCheck {
  author_id: string;
  folder_id: string;
  open_n: number;
  newest: number;
  last_done_notif: number | null;
  /** Who closed the author's most recently closed note in the session (NULL: legacy, someone else). */
  last_closer: string | null;
  last_closed_video: string;
}

export interface ScanReport {
  windowStart: number;
  nextScanAt: number;
  driveLookups: number;
  notesAdded: number;
  editsDone: number;
  heldFolders: number;
  delivery: DeliverReport;
}

/** WHERE start of the window, computed in SQL from notify_runs so the first batch needs no prior read. */
const WINDOW_CTE = `WITH w AS (SELECT MAX(COALESCE((SELECT CAST(value AS INTEGER) FROM notify_runs WHERE key = 'last_scan_at'), ?1), ?2) AS w)`;

export async function runScan(env: Env, t = now()): Promise<ScanReport> {
  const firstW = t - FIRST_WINDOW_SEC;
  const minW = t - MAX_WINDOW_SEC;
  const cut = t - SCAN_LAG; // upper end of the window
  const mode = await getMode(env); // settings: one query, cached for the rest of the run

  // ---- 1. Window, new notes, notes set to done (one batch) ----
  const [lastRes, groupsRes, doneRes, openRes] = await env.DB.batch([
    env.DB.prepare("SELECT value FROM notify_runs WHERE key = 'last_scan_at'"),
    env.DB.prepare(
      `${WINDOW_CTE}
       SELECT n.video_id, n.author_id, MAX(n.author_name) AS author_name, COUNT(*) AS cnt,
              MIN(n.created_at) AS first_at, MAX(n.created_at) AS last_at
       FROM notes n LEFT JOIN video_folders vf ON vf.video_id = n.video_id
       WHERE n.parent_id IS NULL AND n.created_at > (SELECT w FROM w) AND n.created_at <= ?3
         AND n.created_at > COALESCE(vf.notified_until, 0)
       GROUP BY n.video_id, n.author_id ORDER BY first_at LIMIT ${MAX_GROUPS}`,
    ).bind(firstW, minW, cut),
    // Notes whose status was set to done in the window (status_at moves only on a real status change).
    env.DB.prepare(
      `${WINDOW_CTE}
       SELECT author_id, video_id, MIN(status_at) AS first_done FROM notes
       WHERE parent_id IS NULL AND status = 'done' AND status_at > (SELECT w FROM w) AND status_at <= ?3
       GROUP BY author_id, video_id ORDER BY first_done LIMIT ${MAX_GROUPS}`,
    ).bind(firstW, minW, cut),
    // Open notes of those authors on videos whose folder is not known yet: edits_done must not miss them.
    env.DB.prepare(
      `${WINDOW_CTE}
       SELECT DISTINCT n.author_id, n.video_id FROM notes n LEFT JOIN video_folders vf ON vf.video_id = n.video_id
       WHERE n.parent_id IS NULL AND n.status = 'open' AND vf.video_id IS NULL
         AND n.author_id IN (SELECT author_id FROM notes WHERE parent_id IS NULL AND status = 'done'
                             AND status_at > (SELECT w FROM w) AND status_at <= ?3)
       LIMIT ${MAX_GROUPS}`,
    ).bind(firstW, minW, cut),
  ]);
  const last = Number((lastRes?.results?.[0] as { value?: string } | undefined)?.value);
  const windowStart = Math.max(Number.isFinite(last) && last > 0 ? last : firstW, minW);
  // A window held back for more than MAX_WINDOW_SEC is cut: notes in the cut part are never announced.
  const windowCut = Number.isFinite(last) && last > 0 && last < minW ? { at: t, from: last, to: minW } : null;
  if (windowCut) console.warn("notify scan: window older than 7 days cut; notes in it are not announced", windowCut);
  const groups = (groupsRes?.results ?? []) as NoteGroup[];
  const dones = (doneRes?.results ?? []) as DoneGroup[];
  const openUnknown = (openRes?.results ?? []) as { author_id: string; video_id: string }[];
  /** Times that must stay inside the next window. */
  const held: number[] = [];
  if (groups.length >= MAX_GROUPS) held.push(groups[groups.length - 1]!.first_at);
  if (dones.length >= MAX_GROUPS) held.push(dones[dones.length - 1]!.first_done);

  // ---- 2. Folders of those videos ----
  const videoIds = [...new Set([...groups.map((g) => g.video_id), ...dones.map((d) => d.video_id), ...openUnknown.map((o) => o.video_id)])];
  const folders = new Map<string, VideoFolder>();
  if (videoIds.length) {
    const { results } = await env.DB.prepare(
      "SELECT video_id, folder_id, folder_name, owner_emails, resolved_at FROM video_folders WHERE video_id IN (SELECT value FROM json_each(?))",
    )
      .bind(JSON.stringify(videoIds))
      .all<VideoFolder>();
    for (const r of results) folders.set(r.video_id, r);
  }
  // How long each video has kept something waiting (a video Drive never answers for is given up after a day).
  const since = new Map<string, number>();
  const note = (v: string, at: number) => since.set(v, Math.min(since.get(v) ?? at, at));
  for (const g of groups) note(g.video_id, g.first_at);
  for (const d of dones) note(d.video_id, d.first_done);
  const firstDone = new Map<string, number>();
  for (const d of dones) firstDone.set(d.author_id, Math.min(firstDone.get(d.author_id) ?? d.first_done, d.first_done));
  for (const o of openUnknown) note(o.video_id, firstDone.get(o.author_id) ?? t);
  const fresh = await resolveFolders(env, t, videoIds, folders, since);

  // ---- 3. Who is staff, switches, open notes per (author, session) — one batch ----
  // Authors with an open note whose folder is still unknown wait (their edits may not be done there).
  const waiting = new Set(openUnknown.filter((o) => !folders.has(o.video_id)).map((o) => o.author_id));
  const usable = (v: string) => folders.get(v)?.folder_id ?? null;
  const doneAuthors = [...new Set(dones.filter((d) => usable(d.video_id)).map((d) => d.author_id))];
  const doneFolders = [...new Set(dones.map((d) => usable(d.video_id)).filter((f): f is string => !!f))];
  const groupFolders = [...new Set(groups.map((g) => usable(g.video_id)).filter((f): f is string => !!f))];
  const stmts: D1PreparedStatement[] = [];
  if (fresh.length) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO video_folders (video_id, folder_id, folder_name, owner_emails, resolved_at)
         SELECT json_extract(value, '$.v'), json_extract(value, '$.f'), json_extract(value, '$.n'), json_extract(value, '$.o'), json_extract(value, '$.r') FROM json_each(?1) WHERE true
         ON CONFLICT (video_id) DO UPDATE SET folder_id = excluded.folder_id, folder_name = excluded.folder_name,
           owner_emails = excluded.owner_emails, resolved_at = excluded.resolved_at`,
      ).bind(JSON.stringify(fresh.map((f) => ({ v: f.video_id, f: f.folder_id, n: f.folder_name, o: f.owner_emails, r: f.resolved_at })))),
    );
  }
  const base = stmts.length;
  stmts.push(
    env.DB.prepare(
      `SELECT he.role, he.email AS he_email, ${RECIPIENT_COLS}
       FROM hosts_editors he JOIN users u ON u.is_guest = 0 AND (u.id = he.google_sub OR (he.google_sub IS NULL AND u.email = he.email))
       LEFT JOIN notify_prefs p ON p.user_id = u.id`,
    ),
    env.DB.prepare("SELECT folder_id, email FROM folder_editors WHERE folder_id IN (SELECT value FROM json_each(?))").bind(
      JSON.stringify(mode === "folder" ? [...new Set([...groupFolders, ...doneFolders])] : []),
    ),
    env.DB.prepare(`SELECT ${RECIPIENT_COLS} FROM users u LEFT JOIN notify_prefs p ON p.user_id = u.id WHERE u.id IN (SELECT value FROM json_each(?))`).bind(
      JSON.stringify(doneAuthors),
    ),
    env.DB.prepare(
      `SELECT n.author_id, vf.folder_id, SUM(n.status = 'open') AS open_n, MAX(n.created_at) AS newest,
         (SELECT MAX(x.created_at) FROM notifications x
          WHERE x.kind = 'edits_done' AND x.user_id = n.author_id AND x.folder_id = vf.folder_id) AS last_done_notif,
         (SELECT z.status_by FROM notes z JOIN video_folders zf ON zf.video_id = z.video_id
          WHERE z.author_id = n.author_id AND zf.folder_id = vf.folder_id AND z.parent_id IS NULL AND z.status = 'done'
          ORDER BY COALESCE(z.status_at, z.updated_at) DESC, z.id LIMIT 1) AS last_closer,
         (SELECT z.video_id FROM notes z JOIN video_folders zf ON zf.video_id = z.video_id
          WHERE z.author_id = n.author_id AND zf.folder_id = vf.folder_id AND z.parent_id IS NULL AND z.status = 'done'
          ORDER BY COALESCE(z.status_at, z.updated_at) DESC, z.id LIMIT 1) AS last_closed_video
       FROM notes n JOIN video_folders vf ON vf.video_id = n.video_id
       WHERE n.parent_id IS NULL AND vf.folder_id IN (SELECT value FROM json_each(?1)) AND n.author_id IN (SELECT value FROM json_each(?2))
       GROUP BY n.author_id, vf.folder_id`,
    ).bind(JSON.stringify(doneFolders), JSON.stringify(doneAuthors)),
  );
  const res = await env.DB.batch(stmts);
  const staff = (res[base]?.results ?? []) as StaffRow[];
  const folderEditors = (res[base + 1]?.results ?? []) as { folder_id: string; email: string }[];
  const authors = new Map(((res[base + 2]?.results ?? []) as Recipient[]).map((u) => [u.id, u]));
  const checks = (res[base + 3]?.results ?? []) as EditsCheck[];

  // ---- 4. notes_added rows, per (recipient, session) ----
  const gmailConnected = await gmailUsable(env);
  const staffOf = staffResolver(mode, staff, folderEditors);
  const linksFolder = folderStaff(mode, staff, folderEditors);
  const byFolder = new Map<string, NoteGroup[]>();
  let heldFolders = 0;
  for (const g of groups) {
    const vf = folders.get(g.video_id);
    if (!vf) {
      held.push(g.first_at); // folder not known yet: next run
      continue;
    }
    if (!vf.folder_id) continue; // Drive cannot tell: nobody to notify
    byFolder.set(vf.folder_id, [...(byFolder.get(vf.folder_id) ?? []), g]);
  }
  interface Acc {
    user: Recipient;
    folderId: string;
    folderName: string | null;
    actors: string[];
    count: number;
    /** Newest video with notes for this person (their link when they are not staff for the folder). */
    video: string;
    videoAt: number;
  }
  const acc = new Map<string, Acc>();
  const notifiedUntil = new Map<string, number>();
  for (const [folderId, list] of byFolder) {
    const newest = Math.max(...list.map((g) => g.last_at));
    if (t - newest < SETTLE_SEC) {
      heldFolders++;
      held.push(Math.min(...list.map((g) => g.first_at)));
      continue;
    }
    for (const g of list) {
      const vf = folders.get(g.video_id)!;
      notifiedUntil.set(g.video_id, Math.max(notifiedUntil.get(g.video_id) ?? 0, g.last_at));
      for (const r of staffOf(vf)) {
        if (r.id === g.author_id) continue;
        const key = `${r.id}\u0000${folderId}`;
        const a = acc.get(key) ?? { user: r, folderId, folderName: vf.folder_name, actors: [], count: 0, video: g.video_id, videoAt: 0 };
        a.count += g.cnt;
        if (g.last_at > a.videoAt) {
          a.video = g.video_id;
          a.videoAt = g.last_at;
        }
        if (!a.actors.includes(g.author_name)) a.actors.push(g.author_name);
        acc.set(key, a);
      }
    }
  }

  // ---- 5. edits_done rows ----
  const doneRows: { user: Recipient; folderId: string; folderName: string | null; video: string }[] = [];
  const seenPairs = new Set<string>();
  for (const d of dones) {
    const vf = folders.get(d.video_id);
    if (!vf || waiting.has(d.author_id)) {
      held.push(d.first_done);
      continue;
    }
    if (!vf.folder_id) continue;
    const key = `${d.author_id}\u0000${vf.folder_id}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    const user = authors.get(d.author_id);
    const c = checks.find((x) => x.author_id === d.author_id && x.folder_id === vf.folder_id);
    if (!user || !c || c.open_n > 0) continue;
    if (c.last_done_notif !== null && c.last_done_notif >= c.newest) continue; // already told after their newest note
    if (c.last_closer === d.author_id) continue; // they closed it themselves: nobody did their edits
    doneRows.push({ user, folderId: vf.folder_id, folderName: vf.folder_name, video: c.last_closed_video });
  }

  // ---- 6. Write rows, marks and the new window start (one batch: all or nothing) ----
  const rows = [
    ...[...acc.values()].map((a) =>
      row(env, a.user, "notes_added", a.folderId, a.folderName, a.video, linksFolder(a.user.id, a.folderId), a.actors, a.count, gmailConnected),
    ),
    ...doneRows.map((d) =>
      row(env, d.user, "edits_done", d.folderId, d.folderName, d.video, linksFolder(d.user.id, d.folderId), [], 1, gmailConnected),
    ),
  ];
  const nextScanAt = Math.min(cut, held.length ? Math.max(windowStart, Math.min(...held) - 1) : cut);
  const writes: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    writes.push(
      env.DB.prepare(
        `INSERT INTO notifications (id, user_id, kind, folder_id, folder_name, video_id, folder_link, actors, count, created_at, email_state, push_state)
         SELECT json_extract(value, '$.id'), json_extract(value, '$.u'), json_extract(value, '$.k'), json_extract(value, '$.f'),
                json_extract(value, '$.fn'), json_extract(value, '$.v'), json_extract(value, '$.l'), json_extract(value, '$.a'),
                json_extract(value, '$.c'), ?2, json_extract(value, '$.e'), json_extract(value, '$.p')
         FROM json_each(?1)`,
      ).bind(JSON.stringify(rows.slice(i, i + ROWS_PER_INSERT)), cut),
    );
  }
  if (notifiedUntil.size) {
    writes.push(
      env.DB.prepare(
        `UPDATE video_folders SET notified_until = MAX(notified_until,
           (SELECT json_extract(value, '$.t') FROM json_each(?1) WHERE json_extract(value, '$.v') = video_folders.video_id))
         WHERE video_id IN (SELECT json_extract(value, '$.v') FROM json_each(?1))`,
      ).bind(JSON.stringify([...notifiedUntil].map(([v, until]) => ({ v, t: until })))),
    );
  }
  writes.push(
    env.DB.prepare("INSERT INTO notify_runs (key, value) VALUES ('last_scan_at', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(
      String(nextScanAt),
    ),
  );
  if (windowCut) {
    writes.push(
      env.DB.prepare("INSERT INTO notify_runs (key, value) VALUES ('window_cut', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1").bind(
        JSON.stringify(windowCut),
      ),
    );
  }
  await env.DB.batch(writes);

  const delivery = await deliver(env, t);
  return {
    windowStart,
    nextScanAt,
    driveLookups: fresh.lookups,
    notesAdded: acc.size,
    editsDone: doneRows.length,
    heldFolders,
    delivery,
  };
}

function row(
  env: Env,
  user: Recipient,
  kind: Kind,
  folderId: string,
  folderName: string | null,
  videoId: string,
  folderLink: boolean,
  actors: string[],
  count: number,
  gmailConnected: boolean,
) {
  return {
    id: randomId(),
    u: user.id,
    k: kind,
    f: folderId,
    fn: folderName,
    v: videoId,
    l: folderLink ? 1 : 0,
    a: JSON.stringify(actors.map((a) => cleanText(a, 40)).filter(Boolean).slice(0, 20)),
    c: count,
    e: emailWanted(user, kind, gmailConnected) ? "pending" : "none",
    p: pushWanted(env, user) ? "pending" : "none",
  };
}

/**
 * Staff for a video under the current mode (same rule as isStaffFor in src/notes/visibility.ts):
 * the host always; editors: every editor; folder: editors assigned to the video's folder. Only people
 * who signed in at least once (have a users row).
 */
export function staffResolver(
  mode: VisibilityMode,
  staff: StaffRow[],
  folderEditors: { folder_id: string; email: string }[],
): (vf: VideoFolder) => Recipient[] {
  const host = staff.filter((s) => s.role === "host");
  const editors = staff.filter((s) => s.role === "editor");
  return (vf) => {
    const out = new Map<string, Recipient>(host.map((h) => [h.id, h]));
    if (mode === "editors") for (const e of editors) out.set(e.id, e);
    if (mode === "folder") {
      const assigned = new Set(folderEditors.filter((f) => f.folder_id === vf.folder_id).map((f) => f.email.toLowerCase()));
      for (const e of editors) if (assigned.has(e.he_email.toLowerCase())) out.set(e.id, e);
    }
    return [...out.values()];
  };
}

/**
 * Whether a person may get the session link (/f/<folder>/notes, which opens every video in the folder):
 * the host; editors in "editors" mode; editors assigned to the folder in "folder" mode. Everyone else
 * gets a video link and never sees the folder ID.
 */
export function folderStaff(
  mode: VisibilityMode,
  staff: StaffRow[],
  folderEditors: { folder_id: string; email: string }[],
): (userId: string, folderId: string) => boolean {
  const host = new Set(staff.filter((s) => s.role === "host").map((s) => s.id));
  const editors = new Map(staff.filter((s) => s.role === "editor").map((s) => [s.id, s.he_email.toLowerCase()]));
  return (userId, folderId) => {
    if (host.has(userId)) return true;
    const email = editors.get(userId);
    if (email === undefined) return false;
    if (mode === "editors") return true;
    if (mode === "folder") return folderEditors.some((f) => f.folder_id === folderId && f.email.toLowerCase() === email);
    return false;
  };
}

/**
 * Looks up the folder of videos not in video_folders (then stale ones) with at most MAX_DRIVE_LOOKUPS
 * files.get calls: the video (and a shortcut's target), then the folder's name unless a table already
 * knows it (one D1 query for all known names, only when there is something to look up). A video is only
 * started when its lookups can finish. Updates `folders` in place and returns the rows to write.
 *
 * Errors: not found / no access (DriveNotSharedError) saves "no folder". A per-file failure (400, a
 * malformed answer) saves "no folder" too, retried after a day. Anything transient (5xx, 429, rate-limit
 * 403, 401 after the token retry, network, token or config) stops the loop and saves nothing, so the notes
 * wait; a video that has kept the window waiting for GIVE_UP_SEC is given up ("no folder"). A stale entry
 * with a known folder is never cleared by an error other than DriveNotSharedError.
 */
async function resolveFolders(
  env: Env,
  t: number,
  videoIds: string[],
  folders: Map<string, VideoFolder>,
  since: Map<string, number>,
): Promise<VideoFolder[] & { lookups: number }> {
  const out = [] as unknown as VideoFolder[] & { lookups: number };
  out.lookups = 0;
  const missing = videoIds.filter((v) => !folders.has(v));
  const stale = videoIds.filter((v) => folders.has(v) && folders.get(v)!.resolved_at < t - FOLDER_STALE_SEC);
  const queue = [...missing, ...stale];
  if (!queue.length) return out;

  const names = new Map<string, string | null>();
  const { results } = await env.DB.prepare(FOLDER_NAME_SQL).all<{ folder_id: string; name: string }>();
  for (const r of results) if (r.name && !names.has(r.folder_id)) names.set(r.folder_id, r.name);

  const get = async (id: string): Promise<DriveFile> => {
    out.lookups++;
    return getFileRaw(env, id);
  };
  for (const videoId of queue) {
    // Room for this video and its folder's name.
    if (out.lookups + 2 > MAX_DRIVE_LOOKUPS) break;
    const known = folders.get(videoId); // a stale entry being refreshed
    let entry: VideoFolder;
    try {
      let f = await get(videoId);
      if (f.mimeType === SHORTCUT_MIME && f.shortcutDetails?.targetId) {
        if (out.lookups + 2 > MAX_DRIVE_LOOKUPS) break;
        f = await get(f.shortcutDetails.targetId);
      }
      const folderId = (f.parents ?? []).find((p) => typeof p === "string") ?? null;
      if (folderId && !names.has(folderId)) {
        let name: string | null = null;
        try {
          name = (await get(folderId)).name || null;
        } catch (err) {
          // Folder not shared with the service account: the session has no name.
          if (!(err instanceof DriveNotSharedError)) throw err;
        }
        names.set(folderId, name);
      }
      const owners = (f.owners ?? []).map((o) => (o.emailAddress ?? "").toLowerCase()).filter(Boolean);
      const name = folderId ? names.get(folderId) : null;
      entry = {
        video_id: videoId,
        folder_id: folderId,
        folder_name: name ? cleanText(name, 200) : null,
        owner_emails: JSON.stringify(owners),
        resolved_at: t,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof DriveNotSharedError) {
        // Definitely not found / no access: no folder (this also clears a stale known folder).
        entry = { video_id: videoId, folder_id: null, folder_name: null, owner_emails: "[]", resolved_at: t };
      } else if (known) {
        // Any other error on a video whose folder we know: keep what we have (resolved_at unchanged).
        console.error("notify scan: Drive refresh failed; keeping the known folder", videoId, msg);
        if (isTransient(err)) break;
        continue;
      } else if (err instanceof DriveUpstreamError && !isTransient(err)) {
        // This file only (400, a malformed answer): no folder, tried again after a day.
        console.error("notify scan: Drive lookup failed for one video; saved without a folder", videoId, msg);
        entry = { video_id: videoId, folder_id: null, folder_name: null, owner_emails: "[]", resolved_at: t - FOLDER_STALE_SEC + DAY };
      } else {
        // Transient for every lookup (5xx, 429, rate-limit 403, 401 after the retry, network, token, config):
        // stop and save nothing, so the notes wait for the next run. Unless this video has kept the window
        // waiting for GIVE_UP_SEC already: then give it up like a per-file failure.
        console.error("notify scan: Drive lookups stopped", msg);
        if (t - (since.get(videoId) ?? t) > GIVE_UP_SEC) {
          entry = { video_id: videoId, folder_id: null, folder_name: null, owner_emails: "[]", resolved_at: t - FOLDER_STALE_SEC + DAY };
          folders.set(videoId, entry);
          out.push(entry);
        }
        break;
      }
    }
    folders.set(videoId, entry);
    out.push(entry);
  }
  return out;
}
