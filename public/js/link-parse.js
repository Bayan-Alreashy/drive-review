// Finds Drive links in pasted text for the home page's link field. Pure functions (unit-tested in test/link-parse.test.js).
// extractDriveId is the browser copy of src/drive/links.ts: keep the two in step.

export const MAX_ITEMS = 20;

const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;
const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);
const TOOL_PATH = /^\/(f|v)\/([A-Za-z0-9_-]{10,100})(?:\/notes)?\/?$/;

/** @param {unknown} v */
const isDriveId = (v) => typeof v === "string" && DRIVE_ID_RE.test(v);

/**
 * Drive ID in a pasted link (or a bare ID), or null. Same rules as the server.
 * @param {string} input
 * @returns {string | null}
 */
export function extractDriveId(input) {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text || text.length > 2048) return null;
  if (isDriveId(text)) return text;
  const url = toUrl(text);
  if (!url || !DRIVE_HOSTS.has(url.hostname.toLowerCase())) return null;
  return driveIdIn(url)?.id ?? null;
}

/** @param {string} text */
function toUrl(text) {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * @param {URL} url  a drive.google.com / docs.google.com URL
 * @returns {{ id: string, kind: "video" | "folder" | null } | null}
 */
function driveIdIn(url) {
  const path = url.pathname;
  const patterns = /** @type {const} */ ([
    [/^\/(?:a\/[^/]+\/)?file\/(?:u\/\d+\/)?d\/([^/]+)/, "video"],
    [/^\/(?:a\/[^/]+\/)?drive\/(?:u\/\d+\/)?(?:mobile\/)?folders\/([^/]+)/, "folder"],
  ]);
  for (const [re, kind] of patterns) {
    const m = re.exec(path);
    if (m) return isDriveId(m[1]) ? { id: m[1], kind } : null;
  }
  if (/^\/(?:a\/[^/]+\/)?(?:u\/\d+\/)?(?:open|uc)$/.test(path)) {
    const id = url.searchParams.get("id");
    return isDriveId(id) ? { id: /** @type {string} */ (id), kind: null } : null;
  }
  return null;
}

/** Leading and trailing punctuation people put around links in messages. */
const EDGES = /^[("'<«“‘[]+|[)"'>»”’\].,!؟?:;]+$/g;

/**
 * One link (a token without spaces), or null. Accepts Drive links, this tool's own /f/ and /v/ links, and
 * Drive links on this tool's domain.
 * @param {string} token @param {string} origin
 * @returns {{ id: string, kind: "video" | "folder" | null } | null}
 */
function linkIn(token, origin) {
  const t = token.replace(EDGES, "");
  // Only things that look like links: a word on its own is not an ID inside a sentence.
  if (!/[/.]/.test(t)) return null;
  const url = toUrl(t);
  if (!url) return null;
  if (DRIVE_HOSTS.has(url.hostname.toLowerCase())) return driveIdIn(url);
  if (url.origin === origin) {
    const m = TOOL_PATH.exec(url.pathname);
    if (m) return { id: m[2], kind: m[1] === "f" ? "folder" : "video" };
    // A Drive link with the domain swapped for this tool's (the server redirects those too).
    return driveIdIn(url);
  }
  return null;
}

/**
 * Drive links in pasted text: one or more per line, any separators.
 * Lines with no Drive link come back in `bad`. Repeated IDs are kept once.
 * @param {string} text  @param {string} origin  this tool's origin (location.origin)
 * @returns {{ items: { id: string, kind: "video" | "folder" | null }[], bad: string[] }}
 */
export function parseLinks(text, origin) {
  /** @type {{ id: string, kind: "video" | "folder" | null }[]} */
  const items = [];
  /** @type {string[]} */
  const bad = [];
  const seen = new Set();
  const add = (/** @type {{ id: string, kind: "video" | "folder" | null }} */ it) => {
    if (seen.has(it.id)) return;
    seen.add(it.id);
    items.push({ id: it.id, kind: it.kind });
  };
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (isDriveId(line)) {
      add({ id: line, kind: null });
      continue;
    }
    let found = false;
    for (const token of line.split(/[\s,،;؛]+/)) {
      const it = token ? linkIn(token, origin) : null;
      if (it) {
        add(it);
        found = true;
      }
    }
    if (!found) bad.push(line);
  }
  return { items, bad };
}
