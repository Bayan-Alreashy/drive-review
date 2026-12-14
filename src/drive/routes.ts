import { Hono, type Context } from "hono";
import type { AppEnv } from "../core/env";
import { apiError } from "../core/http";
import { rateLimit } from "../core/ratelimit";
import { getSetting, SETTING } from "../core/settings";
import { DriveNotConfiguredError, ServiceAccountAuthError } from "./token";
import {
  DRIVE_API,
  DriveNotSharedError,
  DriveUpstreamError,
  FOLDER_MIME,
  driveFetch,
  isVideoMime,
  listFolderFiles,
  throwForStatus,
  toVideo,
} from "./api";
import { folderTree, forgetStreamMeta, getStreamMeta, getTrustedFile, keepTrusted, rejectionDetails, TrustChecker, UntrustedSourceError } from "./trust";
import { extractDriveId, folderUrl, fileUrl, isDriveId } from "./links";

/**
 * Drive integration. Mounted under /api.
 * All reads are public (no login); see docs/API.md, "Drive". Every route serves only items from
 * trusted sources (./trust.ts); others answer 403 not_trusted.
 */
export const routes = new Hono<AppEnv>();

type C = Context<AppEnv>;

/** The signed-in host (never a guest). */
export const isHost = (c: C) => {
  const u = c.get("user");
  return !!u && !u.guest && u.role === "host";
};

/** The `?f=` folder of a video request, and whether the caller is signed in (TrustChecker.confirmIn()). */
const folderCtx = (c: C) => {
  const u = c.get("user");
  return { folder: c.req.query("f"), signedIn: !!u && !u.guest };
};

/** Maps Drive/token failures to the error codes in the contract (also used by the notes module). */
export async function driveFailure(c: C, err: unknown) {
  if (err instanceof DriveNotConfiguredError) {
    return apiError(c, 503, "drive_not_configured", "Drive service account is not set up");
  }
  if (err instanceof DriveNotSharedError) {
    // Only the host can share the folder with the tool: only the host gets its email (decided from the
    // session). Everyone else is told to ask whoever sent the link.
    if (!isHost(c)) return apiError(c, 404, "not_shared", "This item can't be opened. Ask whoever sent you the link.");
    const email = (await getSetting(c.env, SETTING.serviceAccountEmail).catch(() => null)) ?? "";
    return c.json(
      {
        error: { code: "not_shared", message: "The service account cannot see this item", serviceAccountEmail: email },
        serviceAccountEmail: email,
      },
      404,
    );
  }
  if (err instanceof UntrustedSourceError) {
    // No service-account email here: sharing more with it would not help. Registered staff get the folder
    // to trust; anyone else the host's masked email (decided from the session, never from the request).
    const details = await rejectionDetails(c.env, c.get("user"), err.item, c.req.query("f"));
    return c.json(
      {
        error: {
          code: "not_trusted",
          message: "This file isn't from a trusted source for this tool. Ask the admin to add its folder.",
          ...details,
        },
      },
      403,
    );
  }
  if (err instanceof ServiceAccountAuthError || err instanceof DriveUpstreamError) {
    console.error("drive error", err.message);
    return apiError(c, 502, "drive_error", "Google Drive request failed");
  }
  throw err;
}

const badLink = (c: C, msg = "No Drive ID found") => apiError(c, 422, "bad_link", msg);
const notVideo = (c: C) => apiError(c, 415, "not_video", "This file is not a video");

routes.get("/resolve", rateLimit("resolve", 60, 60), async (c) => {
  const id = extractDriveId(c.req.query("url"));
  if (!id) return badLink(c);
  try {
    const f = await getTrustedFile(c.env, id);
    if (f.mimeType === FOLDER_MIME) return c.json({ kind: "folder", id: f.id, name: f.name, driveUrl: folderUrl(f.id) });
    if (isVideoMime(f.mimeType)) return c.json({ kind: "video", id: f.id, name: f.name, driveUrl: fileUrl(f.id) });
    return notVideo(c);
  } catch (err) {
    return driveFailure(c, err);
  }
});

routes.get("/folders/:folderId", async (c) => {
  const id = c.req.param("folderId");
  if (!isDriveId(id)) return badLink(c);
  try {
    const check = new TrustChecker(c.env); // one trust budget for the folder and its listing
    const f = await getTrustedFile(c.env, id, check);
    if (f.mimeType !== FOLDER_MIME) return badLink(c, "Not a folder");
    const videos = (await keepTrusted(c.env, f, await listFolderFiles(c.env, f.id), check)).map(toVideo);
    const { subfolders, parent } = await folderTree(c.env, f, check);
    return c.json({ id: f.id, name: f.name, driveUrl: folderUrl(f.id), videos, subfolders, parent });
  } catch (err) {
    return driveFailure(c, err);
  }
});

routes.get("/videos/:videoId", async (c) => {
  const id = c.req.param("videoId");
  if (!isDriveId(id)) return badLink(c);
  try {
    // ?f=<folder>: the folder the watch page was opened from (TrustChecker.confirmIn()).
    const f = await getTrustedFile(c.env, id, undefined, folderCtx(c));
    if (!isVideoMime(f.mimeType)) return notVideo(c);
    return c.json(toVideo(f));
  } catch (err) {
    return driveFailure(c, err);
  }
});

/** A single byte range ("bytes=a-b", "bytes=a-", "bytes=-n"); anything else is ignored (full 200). */
const RANGE_RE = /^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/;
const PASS_HEADERS = ["Content-Length", "Content-Range", "ETag", "Last-Modified"];

routes.get("/videos/:videoId/stream", async (c) => {
  const id = c.req.param("videoId");
  if (!isDriveId(id)) return badLink(c);
  try {
    const meta = await getStreamMeta(c.env, id, folderCtx(c));
    if (!meta) return notVideo(c);

    const upstreamHeaders = new Headers({ "Accept-Encoding": "identity" });
    const range = c.req.header("Range")?.trim();
    if (range && RANGE_RE.test(range)) upstreamHeaders.set("Range", range);

    const url = `${DRIVE_API}/files/${encodeURIComponent(meta.targetId)}?alt=media&supportsAllDrives=true`;
    // Never follow a redirect: the token must not travel with it, and the
    // bytes must come from Drive itself.
    const up = await driveFetch(c.env, url, { headers: upstreamHeaders, redirect: "manual" });
    if (up.status >= 300 && up.status < 400) {
      await up.body?.cancel();
      throw new DriveUpstreamError(`files.get alt=media: unexpected redirect ${up.status}`);
    }

    if (up.status === 416) {
      await up.body?.cancel();
      const h = new Headers({ "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=0" });
      const cr = up.headers.get("Content-Range");
      if (cr) h.set("Content-Range", cr);
      return new Response(null, { status: 416, headers: h });
    }
    if (up.status !== 200 && up.status !== 206) {
      if (up.status === 403 || up.status === 404) forgetStreamMeta(id);
      await throwForStatus(up, "files.get alt=media");
    }

    const h = new Headers();
    for (const name of PASS_HEADERS) {
      const v = up.headers.get(name);
      if (v) h.set(name, v);
    }
    const upType = up.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
    h.set("Content-Type", upType && isVideoMime(upType) ? upType : meta.mimeType);
    h.set("Accept-Ranges", "bytes");
    h.set("Cache-Control", "private, max-age=0");
    return new Response(up.body, { status: up.status, headers: h });
  } catch (err) {
    return driveFailure(c, err);
  }
});

/**
 * Hosts a thumbnail request may go to: Google's image hosts (lh3..., one
 * digit) and drive.google.com. HTTPS on the default port only.
 */
export function isThumbnailHost(u: URL): boolean {
  const h = u.hostname.toLowerCase();
  return u.protocol === "https:" && u.port === "" && (/^lh\d\.googleusercontent\.com$/.test(h) || h === "drive.google.com");
}

routes.get("/videos/:videoId/thumbnail", async (c) => {
  const id = c.req.param("videoId");
  if (!isDriveId(id)) return badLink(c);
  try {
    const f = await getTrustedFile(c.env, id, undefined, folderCtx(c));
    if (!isVideoMime(f.mimeType)) return notVideo(c);
    if (!f.hasThumbnail || !f.thumbnailLink) return apiError(c, 404, "not_found", "No thumbnail");

    let url: URL;
    try {
      // Link previews ask for a bigger frame (Drive's links end in "=s<size>").
      const link = c.req.query("large") === "1" ? f.thumbnailLink.replace(/=s\d+$/, "=s800") : f.thumbnailLink;
      url = new URL(link);
    } catch {
      return apiError(c, 404, "not_found", "No thumbnail");
    }
    // Follow redirects by hand: every hop must be an allowed host, and only the
    // first request (the link Drive gave us) carries the token.
    let res: Response | null = null;
    for (let hop = 0; hop < 4; hop++) {
      if (!isThumbnailHost(url)) throw new DriveUpstreamError("Thumbnail outside allowed hosts");
      if (hop === 0) {
        res = await driveFetch(c.env, url.toString(), { redirect: "manual" });
      } else {
        try {
          res = await fetch(url.toString(), { redirect: "manual" });
        } catch (err) {
          throw new DriveUpstreamError(`Thumbnail request failed: ${String(err)}`);
        }
      }
      const loc = res.headers.get("Location");
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        res = null;
        if (!loc) throw new DriveUpstreamError("Thumbnail redirect without Location");
        url = new URL(loc, url);
        continue;
      }
      break;
    }
    if (!res) throw new DriveUpstreamError("Too many thumbnail redirects");
    if (res.status === 404) {
      await res.body?.cancel();
      return apiError(c, 404, "not_found", "No thumbnail");
    }
    if (!res.ok) await throwForStatus(res, "thumbnail");
    const type = res.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!/^image\/(jpeg|png|webp|gif)$/.test(type)) {
      await res.body?.cancel();
      throw new DriveUpstreamError(`Thumbnail has unexpected type ${type}`);
    }
    const h = new Headers({ "Content-Type": type, "Cache-Control": "private, max-age=3600" });
    const len = res.headers.get("Content-Length");
    if (len) h.set("Content-Length", len);
    return new Response(res.body, { status: 200, headers: h });
  } catch (err) {
    return driveFailure(c, err);
  }
});
