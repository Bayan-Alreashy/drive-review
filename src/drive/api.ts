import type { Env } from "../core/env";
import { clearDriveTokenCache, getDriveAccessToken } from "./token";
import { fileUrl, isDriveId } from "./links";

/** Drive v3 REST client used by the routes. Every call runs as the service account. */
export const DRIVE_API = "https://www.googleapis.com/drive/v3";
export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";
export const MAX_FOLDER_ITEMS = 1000;

const FILE_FIELDS =
  "id,name,mimeType,size,modifiedTime,createdTime,videoMediaMetadata(durationMillis),hasThumbnail,thumbnailLink,shortcutDetails(targetId,targetMimeType),owners(emailAddress),parents,driveId";

/** The file is missing or the service account cannot see it (Drive 403/404). */
export class DriveNotSharedError extends Error {}
/** Any other Drive failure (5xx, quota, unexpected response). `status`: the HTTP status, when there was one. */
export class DriveUpstreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  /** When the file (or the shortcut, for a folder listing) was created in Drive. */
  createdTime?: string;
  videoMediaMetadata?: { durationMillis?: string };
  hasThumbnail?: boolean;
  thumbnailLink?: string;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
  /** Owners, for the trusted-sources check (files the host or an editor own). Never sent to the browser. Empty on shared drives. */
  owners?: { emailAddress?: string }[];
  /** Who sees notes in "folder" mode, and the walk to a trusted folder. Never sent to the browser. */
  parents?: string[];
  /** Shared Drive the item lives in (absent in My Drive). Never sent to the browser. */
  driveId?: string;
  /** In a folder listing, a shortcut replaced by its target: the shortcut's own owners and parents (trust check). */
  via?: Pick<DriveFile, "owners" | "parents" | "driveId">;
}

export interface Video {
  id: string;
  name: string;
  mimeType: string;
  durationSec: number | null;
  size: number | null;
  modifiedTime: string;
  /** ISO time the item was added to Drive ("" if unknown); a shortcut's own time in folder listings. */
  createdTime: string;
  hasThumbnail: boolean;
  driveUrl: string;
}

export const isVideoMime = (m: string | undefined) => typeof m === "string" && m.startsWith("video/");

export function toVideo(f: DriveFile): Video {
  const ms = Number(f.videoMediaMetadata?.durationMillis);
  const size = Number(f.size);
  return {
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    durationSec: f.videoMediaMetadata?.durationMillis && Number.isFinite(ms) ? ms / 1000 : null,
    size: f.size && Number.isFinite(size) ? size : null,
    modifiedTime: f.modifiedTime ?? "",
    createdTime: f.createdTime ?? "",
    hasThumbnail: !!f.hasThumbnail && !!f.thumbnailLink,
    driveUrl: fileUrl(f.id),
  };
}

/** Host of the Drive REST API: the only host whose 401 means "token rejected". */
export const DRIVE_API_HOST = "www.googleapis.com";
/**
 * Shortcuts resolved with an extra files.get per folder listing. The free plan allows 50 subrequests
 * per request, shared with the token, the folder's own files.get, the subfolder listing and the trust
 * checks (MAX_TRUST_LOOKUPS in ./trust.ts): 1 + 2 + 1 + 1 + 12 + 27 = 44, or 46 with one token-refresh retry
 * (test/trust.test.ts counts that worst case).
 */
export const MAX_SHORTCUT_LOOKUPS = 27;
/** Direct subfolders a folder page lists (one files.list page, by name). */
export const MAX_SUBFOLDERS = 100;

/**
 * fetch with the service-account token. On a 401 from the Drive API host the
 * cached token is dropped and the request is retried once with a fresh one;
 * a 401 from any other host (e.g. a thumbnail host) is returned as is.
 */
export async function driveFetch(env: Env, url: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const token = await getDriveAccessToken(env);
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers });
    } catch (err) {
      throw new DriveUpstreamError(`Drive request failed: ${String(err)}`);
    }
    if (res.status === 401 && attempt === 0 && isDriveApiUrl(url)) {
      await res.body?.cancel();
      clearDriveTokenCache();
      continue;
    }
    return res;
  }
}

function isDriveApiUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === DRIVE_API_HOST;
  } catch {
    return false;
  }
}

/** 403 is "not shared" unless Drive says it is a quota/rate limit. */
async function isRateLimit403(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { error?: { errors?: { reason?: string }[] } };
    const reasons = (body.error?.errors ?? []).map((e) => e.reason ?? "");
    return reasons.some((r) => /rateLimit|quota/i.test(r));
  } catch {
    return false;
  }
}

/** Throws the right error for a failed Drive response. */
export async function throwForStatus(res: Response, what: string): Promise<never> {
  if (res.status === 404 || (res.status === 403 && !(await isRateLimit403(res)))) {
    await res.body?.cancel();
    throw new DriveNotSharedError(`${what}: Drive returned ${res.status}`);
  }
  await res.body?.cancel();
  throw new DriveUpstreamError(`${what}: Drive returned ${res.status}`, res.status);
}

export async function driveJson<T>(env: Env, url: string, what: string): Promise<T> {
  const res = await driveFetch(env, url);
  if (!res.ok) await throwForStatus(res, what);
  try {
    return (await res.json()) as T;
  } catch {
    throw new DriveUpstreamError(`${what}: invalid JSON from Drive`);
  }
}

/** files.get, metadata only. */
export async function getFileRaw(env: Env, id: string): Promise<DriveFile> {
  const u = new URL(`${DRIVE_API}/files/${encodeURIComponent(id)}`);
  u.searchParams.set("fields", FILE_FIELDS);
  u.searchParams.set("supportsAllDrives", "true");
  const f = await driveJson<DriveFile>(env, u.toString(), "files.get");
  if (!f || typeof f.id !== "string" || typeof f.mimeType !== "string") {
    throw new DriveUpstreamError("files.get: unexpected response");
  }
  return f;
}

/**
 * files.get that follows a shortcut (one level) to its target. No trust check: anything served to
 * people goes through getTrustedFile() in ./trust.ts instead.
 */
export async function getFile(env: Env, id: string): Promise<DriveFile> {
  const f = await getFileRaw(env, id);
  if (f.mimeType !== SHORTCUT_MIME) return f;
  const target = f.shortcutDetails?.targetId;
  if (!target) throw new DriveNotSharedError("Shortcut has no target");
  const t = await getFileRaw(env, target);
  if (t.mimeType === SHORTCUT_MIME) throw new DriveNotSharedError("Shortcut points to a shortcut");
  return t;
}

/**
 * Videos in a folder (not recursive), newest first, at most MAX_FOLDER_ITEMS.
 * Shortcuts to videos are included and replaced by their targets.
 */
export async function listFolderVideos(env: Env, folderId: string): Promise<Video[]> {
  return (await listFolderFiles(env, folderId)).map(toVideo);
}

/** A listing; `complete`: Drive returned everything (not cut at a cap or a page limit). */
export type Listing<T> = T[] & { complete?: boolean };

/**
 * Same as listFolderVideos, as raw Drive files (with owners and parents, for the server only).
 * `complete` is set when the listing was not cut at MAX_FOLDER_ITEMS or at a page limit.
 */
export async function listFolderFiles(
  env: Env,
  folderId: string,
  maxShortcutLookups = MAX_SHORTCUT_LOOKUPS,
  singlePage = false,
): Promise<Listing<DriveFile>> {
  if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new DriveNotSharedError("Bad folder id");
  const q =
    `'${folderId}' in parents and trashed=false and ` +
    `(mimeType contains 'video/' or mimeType = '${SHORTCUT_MIME}')`;
  const files: DriveFile[] = [];
  let pageToken: string | undefined;
  do {
    const u = new URL(`${DRIVE_API}/files`);
    u.searchParams.set("q", q);
    u.searchParams.set("fields", `nextPageToken,files(${FILE_FIELDS})`);
    u.searchParams.set("orderBy", "modifiedTime desc");
    u.searchParams.set("pageSize", String(Math.min(1000, MAX_FOLDER_ITEMS - files.length)));
    u.searchParams.set("supportsAllDrives", "true");
    u.searchParams.set("includeItemsFromAllDrives", "true");
    if (pageToken) u.searchParams.set("pageToken", pageToken);
    const page = await driveJson<{ nextPageToken?: string; files?: DriveFile[] }>(env, u.toString(), "files.list");
    for (const f of page.files ?? []) {
      if (files.length >= MAX_FOLDER_ITEMS) break;
      if (isVideoMime(f.mimeType) || (f.mimeType === SHORTCUT_MIME && isVideoMime(f.shortcutDetails?.targetMimeType))) {
        files.push(f);
      }
    }
    pageToken = page.nextPageToken;
  } while (pageToken && !singlePage && files.length < MAX_FOLDER_ITEMS);
  const complete = !pageToken && files.length < MAX_FOLDER_ITEMS;

  // Replace shortcuts by their targets: the first MAX_SHORTCUT_LOOKUPS are
  // fetched (10 at a time; unreadable targets dropped). The rest are listed
  // from shortcutDetails alone (target ID and MIME type, the shortcut's name,
  // modifiedTime and createdTime; size, duration and thumbnail unknown), without a fetch.
  const out: (DriveFile | null)[] = files.map((f) => (f.mimeType === SHORTCUT_MIME ? null : f));
  const shortcuts = files.map((f, i) => [f, i] as const).filter(([f]) => f.mimeType === SHORTCUT_MIME);
  const lookups = shortcuts.slice(0, maxShortcutLookups);
  for (let i = 0; i < lookups.length; i += 10) {
    await Promise.all(
      lookups.slice(i, i + 10).map(async ([f, idx]) => {
        try {
          const t = await getFileRaw(env, f.shortcutDetails!.targetId!);
          // The listing is about this folder: keep when the shortcut was added here.
          if (isVideoMime(t.mimeType)) out[idx] = { ...t, createdTime: f.createdTime, via: viaOf(f) };
        } catch (err) {
          if (!(err instanceof DriveNotSharedError)) throw err;
        }
      }),
    );
  }
  for (const [f, idx] of shortcuts.slice(maxShortcutLookups)) {
    const targetId = f.shortcutDetails?.targetId;
    const mimeType = f.shortcutDetails?.targetMimeType;
    if (!targetId || !isDriveId(targetId) || !isVideoMime(mimeType)) continue;
    out[idx] = { id: targetId, name: f.name, mimeType: mimeType!, modifiedTime: f.modifiedTime, createdTime: f.createdTime, via: viaOf(f) };
  }
  const seen = new Set<string>();
  const result = out
    .filter((v): v is DriveFile => !!v && !seen.has(v.id) && !!seen.add(v.id))
    .sort((a, b) => {
      const x = a.modifiedTime ?? "";
      const y = b.modifiedTime ?? "";
      return x < y ? 1 : x > y ? -1 : 0;
    });
  return Object.assign(result, { complete });
}

const viaOf = (f: DriveFile) => ({ owners: f.owners ?? [], parents: f.parents ?? [], ...(f.driveId ? { driveId: f.driveId } : {}) });

/**
 * Direct subfolders of a folder with owners, parents and driveId (for the trust check), by name, at most
 * MAX_SUBFOLDERS (one files.list call). Raw: filter with trustedSubfolders() in ./trust.ts before use.
 */
export async function listSubfolderFiles(env: Env, folderId: string): Promise<Listing<DriveFile>> {
  if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new DriveNotSharedError("Bad folder id");
  const u = new URL(`${DRIVE_API}/files`);
  u.searchParams.set("q", `'${folderId}' in parents and trashed=false and mimeType = '${FOLDER_MIME}'`);
  u.searchParams.set("fields", "nextPageToken,files(id,name,mimeType,owners(emailAddress),parents,driveId)");
  u.searchParams.set("orderBy", "name");
  u.searchParams.set("pageSize", String(MAX_SUBFOLDERS));
  u.searchParams.set("supportsAllDrives", "true");
  u.searchParams.set("includeItemsFromAllDrives", "true");
  const page = await driveJson<{ files?: DriveFile[]; nextPageToken?: string }>(env, u.toString(), "files.list");
  const all = page.files ?? [];
  // Complete only when Drive returned fewer than a full page and no next page.
  const complete = all.length < MAX_SUBFOLDERS && !page.nextPageToken;
  return Object.assign(all.filter((f) => isDriveId(f.id) && f.mimeType === FOLDER_MIME).slice(0, MAX_SUBFOLDERS), { complete });
}

/** Direct subfolders of a folder (names only), at most 20. */
export async function listSubfolders(env: Env, folderId: string): Promise<{ id: string; name: string }[]> {
  if (!/^[A-Za-z0-9_-]+$/.test(folderId)) throw new DriveNotSharedError("Bad folder id");
  const u = new URL(`${DRIVE_API}/files`);
  u.searchParams.set("q", `'${folderId}' in parents and trashed=false and mimeType = '${FOLDER_MIME}'`);
  u.searchParams.set("fields", "files(id,name)");
  u.searchParams.set("pageSize", "20");
  u.searchParams.set("supportsAllDrives", "true");
  u.searchParams.set("includeItemsFromAllDrives", "true");
  const page = await driveJson<{ files?: { id: string; name: string }[] }>(env, u.toString(), "files.list");
  return (page.files ?? []).filter((f) => typeof f.id === "string").map((f) => ({ id: f.id, name: f.name ?? "" }));
}
