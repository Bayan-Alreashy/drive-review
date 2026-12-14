import type { Env, SessionUser } from "../core/env";
import { isRegisteredStaff } from "../core/session";
import { now } from "../core/time";
import { DRIVE_API, DriveNotSharedError, DriveUpstreamError, FOLDER_MIME, SHORTCUT_MIME, driveJson, getFileRaw, isVideoMime, listSubfolderFiles, type DriveFile, type Listing } from "./api";
import { isDriveId } from "./links";

/**
 * Trusted sources. The service account can read anything shared with its email, and that email is
 * visible to anyone the owner shares with. So the tool only serves (resolves, lists, describes,
 * streams, shows thumbnails or link previews for) an item when at least one of these holds:
 *
 *   1. Drive lists the host or a current editor among the item's owners (case-insensitive).
 *   2. The item is a trusted folder, lies in a trusted Shared Drive, or lies inside a trusted
 *      folder: its `parents` are walked upward, at most MAX_TRUST_DEPTH levels and
 *      MAX_TRUST_LOOKUPS Drive calls per check. Hitting either limit, or a cycle, denies.
 *   3. Membership (folders shared only as "Anyone with the link", where Drive hides `parents`): the
 *      item was returned by the listing (`'<folder>' in parents`) of a folder that was trusted at that
 *      moment, recorded in D1 (folder_members, at most MEMBER_TTL_S old), and its chain of rows reaches,
 *      within MAX_TRUST_DEPTH levels, a folder that is trusted now (the trusted list is joined in the
 *      same query, so removing a folder ends its rows at once, in every isolate). A request that carries
 *      its folder (`?f=<folder>`) may confirm membership with one listing of that folder when the folder
 *      is trusted (confirmIn()). Rows are written only from those listings, never from client input.
 *
 * A shortcut is served only when the shortcut and its target both pass.
 * Anything else answers 403 `not_trusted` (see docs/API.md, "Trusted sources").
 *
 * Caches (per isolate, in memory): the trusted-folder list and the host/editor emails (LISTS_TTL_MS),
 * per-folder walk results, "too deep" walks, per-item decisions and the stream metadata. Every decision
 * expires TRUST_TTL_MS after the lists it was made from were read, so another isolate's change shows
 * within 60 s. A decision that used membership (rule 3) is checked again against D1 each time it is
 * reused (one query, no Drive call), so it never outlives the folder's trust anywhere. Changing the trusted folders or the editors clears all of them in the isolate that made
 * the change, and a check already running then stores nothing (generation counter).
 */

/**
 * Thrown when an item is readable by the service account but not from a trusted source.
 * `item`: the first item that failed (a shortcut, or the target); used for the host's trust action.
 */
export class UntrustedSourceError extends Error {
  constructor(
    message: string,
    readonly item?: DriveFile,
  ) {
    super(message);
  }
}

export const MAX_TRUST_DEPTH = 10;
/**
 * Drive look-ups one request may spend on trust checks (each is one subrequest), shared by the item's
 * own check and, for a folder, the check of its listing. With MAX_SHORTCUT_LOOKUPS (api.ts) a folder
 * request stays within: 1 token + 2 files.get + 12 trust + 1 files.list + 28 shortcuts = 44 of the
 * free plan's 50 subrequests.
 */
export const MAX_TRUST_LOOKUPS = 12;
/** How long a decision lasts, counted from when the lists it used were read. */
export const TRUST_TTL_MS = 60_000;
const LISTS_TTL_MS = 30_000;
/** How long a membership row counts after the listing that last saw it (rule 3). */
export const MEMBER_TTL_S = 30 * 86_400;
/** A listing rewrites a row's seen_at only when it is older than this (fewer D1 writes). */
const MEMBER_REFRESH_S = 86_400;
/** files.list pages one ?f confirmation may read (each is one Drive call from the trust budget). */
export const MAX_CONFIRM_PAGES = 5;
const CACHE_MAX = 2000;

// ---- Lists: trusted folders and the people whose files are trusted ----

interface TrustLists {
  folders: Set<string>;
  emails: Set<string>;
  /** When they were read (ms). */
  at: number;
}
let lists: { at: number; value: Promise<TrustLists> } | null = null;

async function readLists(env: Env, at: number): Promise<TrustLists> {
  const stmts = [env.DB.prepare("SELECT folder_id FROM trusted_folders"), env.DB.prepare("SELECT email FROM hosts_editors")];
  const [f, e, ...extra] = await env.DB.batch(stmts);
  const folderRows = [f!, ...extra].flatMap((r) => r.results as { folder_id: string }[]);
  return {
    folders: new Set(folderRows.map((r) => r.folder_id)),
    emails: new Set((e!.results as { email: string }[]).map((r) => r.email.toLowerCase())),
    at,
  };
}

function loadLists(env: Env): Promise<TrustLists> {
  if (lists && Date.now() - lists.at < LISTS_TTL_MS) return lists.value;
  const at = Date.now();
  const value = readLists(env, at);
  lists = { at, value };
  value.catch(() => {
    if (lists?.value === value) lists = null;
  });
  return value;
}

// ---- Membership (rule 3), in D1 ----

/** Folders whose own membership rows end a chain: the trusted list (read fresh, in the same query). */
const ROOTS: string[] = ["SELECT folder_id FROM trusted_folders"];

interface Reach {
  /** A chain of fresh rows from the item reaches a folder that is trusted now. */
  trusted: boolean;
  /** Folders the item itself was listed in (fresh rows). */
  direct: string[];
}

/** Follows the item's fresh membership rows upward, at most `maxDepth` levels (cycles end there too). */
async function memberReach(env: Env, id: string, maxDepth: number): Promise<Reach> {
  if (maxDepth < 1) return { trusted: false, direct: [] };
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE up(id, depth) AS (
       SELECT ?1, 0
       UNION
       SELECT m.folder_id, up.depth + 1 FROM folder_members m JOIN up ON m.item_id = up.id
       WHERE up.depth < ?2 AND m.seen_at >= ?3
     )
     SELECT id, MIN(depth) AS depth, MAX(id IN (${ROOTS.join(" UNION ")})) AS t
     FROM up WHERE depth > 0 GROUP BY id ORDER BY t DESC, depth LIMIT 50`,
  )
    .bind(id, maxDepth, now() - MEMBER_TTL_S)
    .all<{ id: string; depth: number; t: number }>();
  return { trusted: results.some((r) => r.t === 1), direct: results.filter((r) => r.depth === 1).map((r) => r.id) };
}

/** True when the item is a member of a trusted folder now (rule 3 alone; one D1 query). */
export async function memberTrusted(env: Env, id: string): Promise<boolean> {
  return (await memberReach(env, id, MAX_TRUST_DEPTH)).trusted;
}

export type MemberKind = "video" | "folder";

/**
 * Records what a listing of `folderId` returned. Call it only for a folder that passed the location
 * check (rule 2 or 3) in this request: the listing is Drive's own answer to `'<folderId>' in parents`.
 * - `record`: items to write (a row is rewritten only when older than MEMBER_REFRESH_S);
 * - `present`: when the listing was complete, every item it returned: the folder's rows of this `kind`
 *   for any other item (moved out, deleted) are removed. A cut listing passes no `present`.
 * In this isolate, cached denials of recorded items and every cached decision of removed items are
 * dropped (other isolates: within TRUST_TTL_MS, and rule-3 allows are re-checked on each reuse anyway).
 */
export async function syncMembers(
  env: Env,
  folderId: string,
  kind: MemberKind,
  record: string[],
  present?: string[],
): Promise<void> {
  if (!isDriveId(folderId)) return;
  const ids = [...new Set(record.filter((id) => isDriveId(id) && id !== folderId))];
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  // D1 binds at most 100 parameters per statement: 3 shared + 1 per row.
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO folder_members (item_id, folder_id, seen_at, kind) VALUES ${chunk.map((_, j) => `(?${j + 4}, ?1, ?2, ?3)`).join(", ")}
         ON CONFLICT (item_id, folder_id) DO UPDATE SET seen_at = excluded.seen_at, kind = excluded.kind
         WHERE folder_members.seen_at < excluded.seen_at - ${MEMBER_REFRESH_S} OR folder_members.kind <> excluded.kind`,
      ).bind(folderId, t, kind, ...chunk),
    );
  }
  try {
    if (stmts.length) await env.DB.batch(stmts);
    for (const id of ids) dropDenials(id);
    if (present) {
      const keep = new Set(present);
      const { results } = await env.DB.prepare("SELECT item_id FROM folder_members WHERE folder_id = ? AND kind = ?")
        .bind(folderId, kind)
        .all<{ item_id: string }>();
      const stale = results.map((r) => r.item_id).filter((id) => !keep.has(id));
      const del: D1PreparedStatement[] = [];
      for (let i = 0; i < stale.length; i += 90) {
        const chunk = stale.slice(i, i + 90);
        del.push(
          env.DB.prepare(`DELETE FROM folder_members WHERE folder_id = ?1 AND kind = ?2 AND item_id IN (${chunk.map((_, j) => `?${j + 3}`).join(", ")})`).bind(
            folderId,
            kind,
            ...chunk,
          ),
        );
      }
      if (del.length) await env.DB.batch(del);
      for (const id of stale) dropDecisions(id);
    }
  } catch (err) {
    // The listing still answers; new items stay unplayable by link until the next listing records them.
    console.error("folder_members write failed", String(err));
  }
}

/** Daily: drops rows no listing has refreshed within MEMBER_TTL_S. */
export async function purgeOldMembers(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM folder_members WHERE seen_at < ?").bind(now() - MEMBER_TTL_S).run();
}

// ---- Decision caches ----

const folderCache = new Map<string, { trusted: boolean; exp: number }>();
/** Folders whose walk ran past MAX_TRUST_DEPTH when started at `depth` or deeper: denied without a walk. */
const deepCache = new Map<string, { depth: number; exp: number }>();
/** `member`: the decision used membership (rule 3): checked against D1 again before each reuse. */
const itemCache = new Map<string, { allow: boolean; exp: number; failed?: DriveFile; member?: MemberBasis }>();
/** ?f confirmations that failed, by "item|folder" (expiry, ms): repeats cost no Drive call. */
const confirmMiss = new Map<string, number>();
/** Bumped by invalidateTrustCaches(): a check that started before never stores its results. */
let generation = 0;

function put<V extends { exp: number }>(m: Map<string, V>, k: string, v: V): void {
  if (m.size >= CACHE_MAX) {
    const now = Date.now();
    for (const [key, val] of m) if (val.exp <= now) m.delete(key);
    if (m.size >= CACHE_MAX) m.delete(m.keys().next().value!);
  }
  m.set(k, v);
}

/** Drops every cached list and decision in this isolate. Call after changing trusted folders or editors. */
export function invalidateTrustCaches(): void {
  generation++;
  lists = null;
  folderCache.clear();
  deepCache.clear();
  itemCache.clear();
  streamMeta.clear();
  confirmMiss.clear();
}

/** A new row may make these trusted: forget cached "no" answers for the item (this isolate). */
function dropDenials(id: string): void {
  if (itemCache.get(id)?.allow === false) itemCache.delete(id);
  if (folderCache.get(id)?.trusted === false) folderCache.delete(id);
  deepCache.delete(id);
  // The item, or (when it is a folder) anything confirmed against it, may pass now.
  for (const k of confirmMiss.keys()) if (k.startsWith(`${id}|`) || k.endsWith(`|${id}`)) confirmMiss.delete(k);
}

/** A row was removed: forget every cached decision about the item (this isolate). */
function dropDecisions(id: string): void {
  itemCache.delete(id);
  folderCache.delete(id);
  deepCache.delete(id);
  streamMeta.delete(id);
}

/** What a rule-3 decision relied on: a chain to a trusted root, or rows into folders trusted by the walk. */
export interface MemberBasis {
  direct: string[];
}

/**
 * Re-checks a cached rule-3 decision (one D1 query): a fresh chain to a folder trusted now, or a fresh
 * row into a folder the decision used whose rule-2 result is still cached as trusted (that walk result
 * lasts TRUST_TTL_MS like any other, so removing its root elsewhere shows within 60 s).
 */
async function stillMember(env: Env, id: string, basis: MemberBasis): Promise<boolean> {
  const r = await memberReach(env, id, MAX_TRUST_DEPTH);
  if (r.trusted) return true;
  const t = Date.now();
  return basis.direct.some((f) => {
    const hit = folderCache.get(f);
    return r.direct.includes(f) && !!hit && hit.trusted && hit.exp > t;
  });
}

// ---- The check ----

const ownerEmails = (f: DriveFile) => (f.owners ?? []).map((o) => (o.emailAddress ?? "").toLowerCase()).filter(Boolean);

/**
 * The trust checks of one request: one Drive-call budget, a per-request memo, and the age of the lists
 * it used (its results expire TRUST_TTL_MS after that, never later).
 */
export class TrustChecker {
  private calls = 0;
  /** Look-ups refused because the budget was spent. */
  private refused = 0;
  /** Since the last reset: the walk stopped at the depth limit / for any other reason (budget, cycle). */
  private cut = { depth: false, other: false, member: false };
  private visiting = new Set<string>();
  private memo = new Map<string, boolean>();
  /** Names of the folders this check fetched (for the folder page's parent link). */
  private names = new Map<string, string>();
  private readonly gen = generation;
  private listsAt = Infinity;
  /** Some result of this check used membership (rule 3). */
  memberUsed = false;
  /** Folders trusted by the walk that a rule-3 result went through (see stillMember()). */
  private memberDirect = new Set<string>();

  /** What this check's rule-3 results relied on, or undefined when none used rule 3. */
  get memberBasis(): MemberBasis | undefined {
    return this.memberUsed ? { direct: [...this.memberDirect] } : undefined;
  }

  constructor(
    private env: Env,
    private budget = MAX_TRUST_LOOKUPS,
  ) {}

  private async lists(): Promise<TrustLists> {
    const l = await loadLists(this.env);
    this.listsAt = Math.min(this.listsAt, l.at);
    return l;
  }

  /** When results of this check stop being valid. */
  expiry(): number {
    return Math.min(this.listsAt, Date.now()) + TRUST_TTL_MS;
  }

  /** Look-ups refused so far (the budget ran out). */
  get refusals(): number {
    return this.refused;
  }

  private store<V extends { exp: number }>(m: Map<string, V>, k: string, v: Omit<V, "exp">): void {
    if (this.gen !== generation) return; // the lists changed while this check ran
    put(m, k, { ...v, exp: this.expiry() } as V);
  }

  storeItem(id: string, allow: boolean, failed?: DriveFile): void {
    const member = this.memberBasis;
    this.store(itemCache, id, { allow, ...(failed ? { failed } : {}), ...(member ? { member } : {}) });
  }

  async ownedByStaff(f: Pick<DriveFile, "owners">): Promise<boolean> {
    const { emails } = await this.lists();
    return ownerEmails(f as DriveFile).some((e) => emails.has(e));
  }

  /** Runs `fn` with fresh cut flags, merges them back, and returns the flags of `fn` alone. */
  private async scoped(fn: () => Promise<boolean>): Promise<{ trusted: boolean; depth: boolean; other: boolean; member: boolean }> {
    const outer = this.cut;
    this.cut = { depth: false, other: false, member: false };
    try {
      const trusted = await fn();
      return { trusted, ...this.cut };
    } finally {
      this.cut = { depth: outer.depth || this.cut.depth, other: outer.other || this.cut.other, member: outer.member || this.cut.member };
    }
  }

  /**
   * Rule 3 for `id` at `depth`: its fresh rows reach a folder trusted now (D1, fresh), or a folder it
   * was listed in is trusted by the walk (rule 2, from the same budget). Folders the cached lists call
   * trusted are not taken from the cache here: the query just said they are not trusted now.
   */
  private async viaMembers(id: string, depth: number): Promise<boolean> {
    const r = await memberReach(this.env, id, MAX_TRUST_DEPTH - depth);
    if (r.trusted) {
      this.cut.member = true;
      this.memberUsed = true;
      return true;
    }
    if (!r.direct.length) return false;
    const { folders } = await this.lists();
    for (const p of r.direct) {
      if (folders.has(p) || this.visiting.has(p)) continue;
      if (await this.folderTrusted(p, depth + 1)) {
        this.cut.member = true;
        this.memberUsed = true;
        this.memberDirect.add(p);
        return true;
      }
    }
    return false;
  }

  /** Caches a folder's result: true, a complete false, or "too deep from this depth on". */
  private remember(id: string, depth: number, r: { trusted: boolean; depth: boolean; other: boolean; member: boolean }): void {
    if (r.member) {
      // Rule 3 depends on rows and the trusted list read now: kept for this request only.
      this.memo.set(id, r.trusted);
      return;
    }
    if (r.trusted || (!r.depth && !r.other)) {
      this.memo.set(id, r.trusted);
      this.store(folderCache, id, { trusted: r.trusted });
    } else if (!r.other) {
      this.store(deepCache, id, { depth });
    }
  }

  /** The folder is trusted, or lies (within the limits) inside a trusted folder or Shared Drive. */
  async folderTrusted(id: string, depth = 0): Promise<boolean> {
    const { folders } = await this.lists();
    if (folders.has(id)) return true;
    const hit = folderCache.get(id);
    if (hit && hit.exp > Date.now()) return hit.trusted;
    const m = this.memo.get(id);
    if (m !== undefined) return m;
    const deep = deepCache.get(id);
    if (deep && deep.exp > Date.now() && depth >= deep.depth) {
      this.cut.depth = true;
      return false;
    }
    if (this.visiting.has(id) || !isDriveId(id)) {
      this.cut.other = true; // a cycle is never trusted through itself
      return false;
    }
    if (depth >= MAX_TRUST_DEPTH) {
      this.cut.depth = true;
      return false;
    }
    if (this.calls >= this.budget) {
      this.refused++;
      this.cut.other = true;
      return false;
    }
    this.visiting.add(id);
    const r = await this.scoped(async () => {
      try {
        this.calls++;
        let f: DriveFile | null = null;
        try {
          f = await getFileRaw(this.env, id);
        } catch (err) {
          if (!(err instanceof DriveNotSharedError)) throw err;
        }
        if (f) {
          this.names.set(id, f.name);
          if (f.driveId && folders.has(f.driveId)) return true;
          for (const p of f.parents ?? []) if (await this.folderTrusted(p, depth + 1)) return true;
        }
        return await this.viaMembers(id, depth);
      } finally {
        this.visiting.delete(id);
      }
    });
    this.remember(id, depth, r);
    return r.trusted;
  }

  /** Rule 2 for an item whose metadata is at hand (the item itself is not fetched again). */
  async locationTrusted(f: DriveFile): Promise<boolean> {
    const { folders } = await this.lists();
    if (folders.has(f.id) || (!!f.driveId && folders.has(f.driveId))) return true;
    const isFolder = f.mimeType === FOLDER_MIME && !!f.id;
    if (isFolder) {
      const m = this.memo.get(f.id);
      if (m !== undefined) return m;
      const hit = folderCache.get(f.id);
      if (hit && hit.exp > Date.now()) return hit.trusted;
    }
    const r = await this.scoped(async () => {
      for (const p of f.parents ?? []) if (await this.folderTrusted(p, 1)) return true;
      if (!f.id || !isDriveId(f.id)) return false;
      this.visiting.add(f.id);
      try {
        return await this.viaMembers(f.id, 0);
      } finally {
        this.visiting.delete(f.id);
      }
    });
    // A folder's own result is kept, so listing it next needs no look-up of the folder again.
    if (isFolder) this.remember(f.id, 0, r);
    return r.trusted;
  }

  async fileTrusted(f: DriveFile): Promise<boolean> {
    return (await this.ownedByStaff(f)) || (await this.locationTrusted(f));
  }

  /** The ID is on the trusted-folder list itself (no Drive call). */
  async listed(id: string): Promise<boolean> {
    return (await this.lists()).folders.has(id);
  }

  /** A folder's name: from this check's walk, else one files.get from the same budget; null past it. */
  async nameOf(id: string): Promise<string | null> {
    const n = this.names.get(id);
    if (n !== undefined) return n;
    if (this.calls >= this.budget) {
      this.refused++;
      return null;
    }
    this.calls++;
    try {
      const f = await getFileRaw(this.env, id);
      this.names.set(id, f.name);
      return f.name;
    } catch (err) {
      if (!(err instanceof DriveNotSharedError)) throw err;
      return null;
    }
  }

  /**
   * The ?f=<folder> confirmation (rule 3 for an item opened by link before its folder was listed):
   * when `folderId` is trusted by location now (rule 2 or 3; a folder merely owned by staff does not
   * count), lists it (`'<folder>' in parents`, IDs only, at most MAX_CONFIRM_PAGES pages, each from the
   * request's trust budget) and, when the item is there, records the row. True when it was found.
   */
  async confirmIn(itemId: string, folderId: string): Promise<boolean> {
    if (!isDriveId(itemId) || !isDriveId(folderId) || itemId === folderId) return false;
    const key = `${itemId}|${folderId}`;
    if ((confirmMiss.get(key) ?? 0) > Date.now()) return false;
    const miss = () => {
      if (this.gen !== generation) return false;
      if (confirmMiss.size >= CACHE_MAX) confirmMiss.clear();
      confirmMiss.set(key, Date.now() + TRUST_TTL_MS);
      return false;
    };
    if (!(await this.folderTrusted(folderId))) return miss();
    const found = await folderHolds(this.env, folderId, itemId, () => {
      if (this.calls >= this.budget) {
        this.refused++;
        return false;
      }
      this.calls++;
      return true;
    });
    if (found === null) return false; // the budget ran out: not a final answer
    if (!found) return miss();
    await syncMembers(this.env, folderId, "video", [itemId]);
    this.memberUsed = true;
    this.memberDirect.add(folderId);
    return true;
  }
}

/**
 * Whether `folderId`'s listing (`'<folder>' in parents`, IDs only, at most MAX_CONFIRM_PAGES pages of 1000)
 * holds `itemId`. `spend()` is asked before each page; null when it refused before an answer.
 */
async function folderHolds(env: Env, folderId: string, itemId: string, spend: () => boolean): Promise<boolean | null> {
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_CONFIRM_PAGES; page++) {
    if (!spend()) return null;
    const u = new URL(`${DRIVE_API}/files`);
    u.searchParams.set("q", `'${folderId}' in parents and trashed=false`);
    u.searchParams.set("fields", "nextPageToken,files(id)");
    u.searchParams.set("pageSize", "1000");
    u.searchParams.set("supportsAllDrives", "true");
    u.searchParams.set("includeItemsFromAllDrives", "true");
    if (pageToken) u.searchParams.set("pageToken", pageToken);
    let res: { nextPageToken?: string; files?: { id?: unknown }[] };
    try {
      res = await driveJson<{ nextPageToken?: string; files?: { id?: unknown }[] }>(env, u.toString(), "files.list");
    } catch (err) {
      if (err instanceof DriveNotSharedError) return false;
      throw err;
    }
    if ((res.files ?? []).some((f) => f.id === itemId)) return true;
    pageToken = res.nextPageToken;
    if (!pageToken) return false;
  }
  return false;
}

/** getTrustedFile() and when its decision expires; `member`: what a rule-3 decision relied on. */
async function resolveTrusted(
  env: Env,
  id: string,
  check: TrustChecker,
  ctx?: FolderCtx,
): Promise<{ file: DriveFile; exp: number; member?: MemberBasis }> {
  const folder = ctx?.folder && isDriveId(ctx.folder) ? ctx.folder : null;
  const hit = itemCache.get(id);
  let cached = hit && hit.exp > Date.now() ? hit : undefined;
  if (cached?.member && cached.allow && !(await stillMember(env, id, cached.member))) {
    // The rows (or the folders they lead to) are gone: decide again from scratch.
    itemCache.delete(id);
    cached = undefined;
  }
  if (cached && !cached.allow) {
    // A denial is reused unless a listing has since recorded the item, or a signed-in caller brings a
    // folder not already tried for this item (anonymous repeats cost no Drive call).
    const retry = !!folder && !!ctx?.signedIn && !((confirmMiss.get(`${id}|${folder}`) ?? 0) > Date.now());
    if (retry || (await memberTrusted(env, id))) cached = undefined;
    else throw new UntrustedSourceError("Not from a trusted source", cached.failed);
  }

  const raw = await getFileRaw(env, id);
  let target = raw;
  if (raw.mimeType === SHORTCUT_MIME) {
    const tid = raw.shortcutDetails?.targetId;
    if (!tid) throw new DriveNotSharedError("Shortcut has no target");
    target = await getFileRaw(env, tid);
    if (target.mimeType === SHORTCUT_MIME) throw new DriveNotSharedError("Shortcut points to a shortcut");
  }
  if (cached) return { file: target, exp: cached.exp, ...(cached.member ? { member: cached.member } : {}) };

  const passes = async (f: DriveFile) => (await check.fileTrusted(f)) || (!!folder && (await check.confirmIn(f.id, folder)));
  let failed: DriveFile | undefined;
  if (!(await passes(raw))) failed = raw;
  else if (target !== raw && !(await passes(target))) failed = target;
  check.storeItem(id, !failed, failed);
  if (failed) throw new UntrustedSourceError("Not from a trusted source", failed);
  const member = check.memberBasis;
  return { file: target, exp: check.expiry(), ...(member ? { member } : {}) };
}

/** The folder a request says the item is in (`?f=`), and whether the caller is signed in (not a guest). */
export interface FolderCtx {
  folder?: string | null;
  signedIn?: boolean;
}

/**
 * files.get for a pasted or requested ID, following a shortcut one level (like getFile()), and only
 * when the item comes from a trusted source. Throws UntrustedSourceError otherwise, and the usual
 * DriveNotSharedError / DriveUpstreamError for Drive failures. Pass the request's TrustChecker when the
 * request makes more trust checks (a folder listing), so they share one Drive-call budget. `ctx`: the
 * `?f=` folder, used only through TrustChecker.confirmIn().
 */
export async function getTrustedFile(env: Env, id: string, check = new TrustChecker(env), ctx?: FolderCtx): Promise<DriveFile> {
  return (await resolveTrusted(env, id, check, ctx)).file;
}

/**
 * Keeps the entries of a folder listing that come from trusted sources. `folder` already passed
 * getTrustedFile() with the same `check` (its own result is reused). Its own files (listed by
 * `'<folder>' in parents`) pass when the folder is, or lies inside, a trusted folder, or when the host
 * or an editor owns them. A shortcut's target passes when the shortcut does (same rule) and the target
 * passes the full check, within what is left of the request's budget; a target over the budget is left
 * out. A shortcut listed past the look-up budget (no metadata) is kept when the shortcut passes: its
 * name and ID come from the shortcut, and every route that serves bytes checks the target again.
 */
export async function keepTrusted<T extends DriveFile>(env: Env, folder: DriveFile, files: T[], check = new TrustChecker(env)): Promise<T[]> {
  const folderOk = await check.locationTrusted(folder);
  // Rule 3: the folder is a trusted location now, and these are Drive's own answer to
  // `'<folder>' in parents`. Every non-shortcut item is recorded: files.list shows the parents of a
  // link-shared item, but files.get (what the item's own check reads) omits them.
  // A complete listing also removes the rows of items no longer in it (moved out or deleted).
  if (folderOk) {
    const complete = (files as Listing<T>).complete === true;
    await syncMembers(
      env,
      folder.id,
      "video",
      files.filter((f) => !f.via).map((f) => f.id),
      complete ? files.map((f) => f.id) : undefined,
    );
  }
  const out: T[] = [];
  for (const f of files) {
    if (!folderOk && !(await check.ownedByStaff(f.via ?? f))) continue;
    const standIn = !Array.isArray(f.owners) && !Array.isArray(f.parents);
    if (!f.via || standIn || (await check.fileTrusted(f))) out.push(f);
  }
  return out;
}

// ---- The folder page: subfolders and the parent ----

export interface FolderTree {
  /** Direct subfolders from trusted sources, by name. Others are left out (not even their names are sent). */
  subfolders: { id: string; name: string }[];
  /** The parent folder when it is a trusted source too (else null); `name` is "" past the budget. */
  parent: { id: string; name: string } | null;
}

/**
 * Subfolders and parent of a folder that passed getTrustedFile() with the same `check`. Call it after
 * keepTrusted(): the videos get the trust budget first. One files.list for the subfolders; a subfolder
 * of a trusted location is trusted (and recorded as a member, rule 3, for when Drive hides its
 * parents), else it passes on its owners or its own location; the
 * parent's look-ups and name come from what is left of the request's budget.
 */
export async function folderTree(env: Env, folder: DriveFile, check: TrustChecker): Promise<FolderTree> {
  const subfolders: FolderTree["subfolders"] = [];
  // The subfolders are extra: if Drive cannot list them now, the page still shows the videos.
  let subs: Listing<DriveFile> = [];
  try {
    subs = await listSubfolderFiles(env, folder.id);
  } catch (err) {
    if (!(err instanceof DriveUpstreamError) && !(err instanceof DriveNotSharedError)) throw err;
    console.error("subfolder listing failed", err.message);
  }
  const folderOk = (subs.length > 0 || subs.complete === true) && (await check.locationTrusted(folder));
  if (folderOk) {
    await syncMembers(
      env,
      folder.id,
      "folder",
      subs.map((s) => s.id), // all of them, for the same reason as the videos
      subs.complete ? subs.map((s) => s.id) : undefined,
    );
  }
  for (const s of subs) {
    if (folderOk || (await check.fileTrusted(s))) subfolders.push({ id: s.id, name: s.name ?? "" });
  }
  subfolders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  let parent: FolderTree["parent"] = null;
  const pid = folder.parents?.[0];
  try {
    // A folder on the trusted list shows a parent only when the parent is listed too: walking up from a
    // trusted root would spend look-ups on ancestors that are almost never trusted. Otherwise the walk is
    // usually already known (the folder's own check went through its parent) and is capped by the budget.
    const walk = pid && isDriveId(pid) && pid !== folder.id
      ? (await check.listed(folder.id)) ? await check.listed(pid) : await check.folderTrusted(pid)
      : false;
    if (pid && walk) {
      parent = { id: pid, name: (await check.nameOf(pid)) ?? "" };
    }
  } catch (err) {
    if (!(err instanceof DriveUpstreamError)) throw err;
    parent = null; // the back link goes home this time
  }
  return { subfolders, parent };
}

// ---- What a rejection tells the viewer ----

/**
 * An email with the local part masked: its first and last character kept ("a•••8@example.com"); local
 * parts of one or two characters keep only the first ("a•••@example.org"). The domain is shown in full.
 */
export function maskEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return null;
  const local = email.slice(0, at);
  const chars = Array.from(local);
  const masked = chars.length <= 2 ? `${chars[0]}•••` : `${chars[0]}•••${chars[chars.length - 1]}`;
  return `${masked}${email.slice(at)}`;
}

export type RejectionDetails =
  | { canTrust: true; trustFolder: { id: string; name: string; owner: string | null } | null }
  | { canTrust: false; ownerContact: string | null };

/**
 * Extra fields of a not_trusted answer, decided from the signed-in session only. Registered staff (the
 * host or an editor: isRegisteredStaff()) get the folder that would make the item pass, with its Drive
 * owner (in full for the host, masked like ownerContact for editors), when the service account can read it: a rejected folder itself, else the item's first parent,
 * else, when Drive hides the parents (link sharing), the folder the request names (`?f=`) but only when
 * that folder's listing holds the item. Trusting it goes through POST /api/admin/trusted-folders, after
 * a confirmation on the page. Everyone else gets the host's email, masked here so the address never
 * leaves the server.
 */
export async function rejectionDetails(
  env: Env,
  user: SessionUser | null | undefined,
  item: DriveFile | undefined,
  folderCtx?: string | null,
): Promise<RejectionDetails> {
  if (await isRegisteredStaff(env, user)) {
    let trustFolder: { id: string; name: string; owner: string | null } | null = null;
    const ctx = folderCtx && isDriveId(folderCtx) ? folderCtx : undefined;
    const own = item ? (item.mimeType === FOLDER_MIME ? item.id : item.parents?.[0]) : undefined;
    const candidate = own ?? ctx;
    if (candidate && isDriveId(candidate)) {
      try {
        const f = item && candidate === item.id ? item : await getFileRaw(env, candidate);
        // A ?f folder is offered only when it really holds the item (it may come from a crafted link).
        const holds = own ? true : item ? (await folderHolds(env, candidate, item.id, () => true)) === true : false;
        if (f.mimeType === FOLDER_MIME && holds) {
          // The owner may be the host or another editor: only the host sees the address in full.
          const email = f.owners?.[0]?.emailAddress ?? null;
          trustFolder = { id: f.id, name: f.name, owner: email && (user!.role === "host" ? email : maskEmail(email)) };
        }
      } catch (err) {
        if (!(err instanceof DriveNotSharedError)) throw err;
      }
    }
    return { canTrust: true, trustFolder };
  }
  const row = await env.DB.prepare("SELECT email FROM hosts_editors WHERE role = 'host'").first<{ email: string }>();
  return { canTrust: false, ownerContact: row ? maskEmail(row.email) : null };
}

// ---- Short-lived metadata cache for streaming ----

/** How long a "this ID is a trusted video the service account can read" check is reused. */
export const STREAM_META_TTL_MS = 60_000;
const STREAM_META_MAX = 500;
const streamMeta = new Map<string, { targetId: string; mimeType: string; exp: number; member?: MemberBasis }>();

/**
 * Resolves an ID to a readable video from a trusted source (target ID + MIME type), cached briefly
 * per isolate so range requests do not repeat the Drive lookups. Throws UntrustedSourceError.
 */
export async function getStreamMeta(env: Env, id: string, ctx?: FolderCtx): Promise<{ targetId: string; mimeType: string } | null> {
  const hit = streamMeta.get(id);
  if (hit && hit.exp > Date.now()) {
    // Rule 3: one D1 query per reuse, so a removed root stops the stream on the next range request.
    if (!hit.member || (await stillMember(env, id, hit.member))) return hit;
    streamMeta.delete(id);
  }
  const gen = generation;
  const { file: f, exp, member } = await resolveTrusted(env, id, new TrustChecker(env), ctx);
  if (!isVideoMime(f.mimeType)) return null;
  if (streamMeta.size >= STREAM_META_MAX) {
    const now = Date.now();
    for (const [k, v] of streamMeta) if (v.exp <= now) streamMeta.delete(k);
    if (streamMeta.size >= STREAM_META_MAX) streamMeta.delete(streamMeta.keys().next().value!);
  }
  const entry = { targetId: f.id, mimeType: f.mimeType, exp: Math.min(Date.now() + STREAM_META_TTL_MS, exp), ...(member ? { member } : {}) };
  if (gen === generation) streamMeta.set(id, entry);
  return entry;
}

export function forgetStreamMeta(id?: string): void {
  if (id === undefined) streamMeta.clear();
  else streamMeta.delete(id);
}
