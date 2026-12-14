import type { Context } from "hono";
import type { AppEnv } from "../core/env";
import { FOLDER_MIME } from "./api";
import { getTrustedFile } from "./trust";
import { isDriveId } from "./links";

/**
 * "Swap the domain": a Drive link whose host is replaced by the tool's own domain opens in the tool.
 * Only the path is read (the same shapes extractDriveId() accepts on drive.google.com); the ID is
 * validated with DRIVE_ID_RE and the redirect is always the relative path /f/<id> or /v/<id>, so it can
 * never leave this origin. Query noise (usp, resourcekey, …) is dropped.
 */
export type DriveLinkTarget = { kind: "folder" | "video" | "either"; id: string };

const DOMAIN = String.raw`(?:/a/[^/]+)?`;
const FOLDER_RE = new RegExp(String.raw`^${DOMAIN}/drive/(?:u/\d+/)?(?:mobile/)?folders/([^/]+)/?$`);
const FILE_RE = new RegExp(String.raw`^${DOMAIN}/file/(?:u/\d+/)?d/([^/]+)(?:/(?:view|edit|preview))?/?$`);
// No "/u/<n>/open" form: /u/* belongs to the email unsubscribe routes (src/notify/unsub.ts).
const OPEN_RE = new RegExp(String.raw`^${DOMAIN}/(?:open|uc)$`);

export function driveLinkTarget(pathname: string, query: URLSearchParams): DriveLinkTarget | null {
  let m = FOLDER_RE.exec(pathname);
  if (m) return isDriveId(m[1]) ? { kind: "folder", id: m[1] } : null;
  m = FILE_RE.exec(pathname);
  if (m) return isDriveId(m[1]) ? { kind: "video", id: m[1] } : null;
  if (OPEN_RE.test(pathname)) {
    const id = query.get("id");
    return isDriveId(id) ? { kind: "either", id } : null;
  }
  return null;
}

/**
 * The tool path for a target. "either" (open?id=, the kind is not in the URL) asks Drive through the
 * trusted-sources check; a folder goes to /f, anything else (a video, or any failure) to /v, whose page
 * shows the matching error.
 */
export async function toolPath(c: Context<AppEnv>, t: DriveLinkTarget): Promise<string> {
  if (t.kind === "folder") return `/f/${t.id}`;
  if (t.kind === "video") return `/v/${t.id}`;
  try {
    const f = await getTrustedFile(c.env, t.id);
    if (f.mimeType === FOLDER_MIME) return `/f/${t.id}`;
  } catch {
    /* the watch page explains it */
  }
  return `/v/${t.id}`;
}

/** Middleware-style handler: redirects a Drive-shaped path, or passes on. */
export async function driveLinkRedirect(c: Context<AppEnv>, next: () => Promise<void>) {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
  const url = new URL(c.req.url);
  const t = driveLinkTarget(url.pathname, url.searchParams);
  if (!t) return next();
  return c.redirect(await toolPath(c, t), 302);
}

const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);
const TOOL_PATH = /^\/(f|v)\/([A-Za-z0-9_-]{10,100})(?:\/notes)?\/?$/;
/** Punctuation people put around links in messages (same as public/js/link-parse.js). */
const EDGES = /^[("'<«“‘[]+|[)"'>»”’\].,!؟?:;]+$/g;

/** The first Drive link, or link to this tool, in shared text. */
export function sharedTarget(fields: (string | undefined)[], origin: string): DriveLinkTarget | null {
  for (const field of fields) {
    if (!field || field.length > 4096) continue;
    for (const raw of field.split(/\s+/)) {
      const token = raw.replace(EDGES, "");
      if (!/^https?:\/\//i.test(token)) continue;
      let u: URL;
      try {
        u = new URL(token);
      } catch {
        continue;
      }
      if (DRIVE_HOSTS.has(u.hostname.toLowerCase()) || u.origin === origin) {
        const t = driveLinkTarget(u.pathname, u.searchParams);
        if (t) return t;
      }
      if (u.origin === origin) {
        const m = TOOL_PATH.exec(u.pathname);
        if (m) return { kind: m[1] === "f" ? "folder" : "video", id: m[2]! };
      }
    }
  }
  return null;
}

/**
 * GET /share: the installed app's Web Share Target (manifest.webmanifest). "Share" in the Drive app sends
 * the item's link as url or text; it opens like a pasted link. Nothing is stored; without a link the
 * app's not-found page is shown.
 */
export async function shareTarget(c: Context<AppEnv>, next: () => Promise<void>) {
  const url = new URL(c.req.url);
  const q = url.searchParams;
  const t = sharedTarget([q.get("url") ?? undefined, q.get("text") ?? undefined, q.get("title") ?? undefined], url.origin);
  if (!t) return next();
  return c.redirect(await toolPath(c, t), 302);
}
