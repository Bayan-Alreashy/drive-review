/**
 * Pasted Drive links are parsed locally: only the ID is extracted and validated.
 * The pasted URL itself is never fetched.
 */
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;

const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);

export function isDriveId(v: string | undefined | null): v is string {
  return typeof v === "string" && DRIVE_ID_RE.test(v);
}

/**
 * Returns the Drive file/folder ID in a pasted link, or null.
 * Accepted: /file/d/<id>, /drive/folders/<id>, /drive/u/N/folders/<id>, /drive/mobile/folders/<id>,
 * open?id=<id>, uc?id=<id>, or a bare ID.
 */
export function extractDriveId(input: string | undefined | null): string | null {
  if (typeof input !== "string") return null;
  const text = input.trim();
  if (!text || text.length > 2048) return null;
  if (isDriveId(text)) return text;

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!DRIVE_HOSTS.has(url.hostname.toLowerCase())) return null;

  const path = url.pathname;
  const patterns = [
    // /file/d/<id>/view, /file/u/0/d/<id>, Workspace-domain form /a/<domain>/file/d/<id>
    /^\/(?:a\/[^/]+\/)?file\/(?:u\/\d+\/)?d\/([^/]+)/,
    // /drive/folders/<id>, /drive/u/0/folders/<id>, /drive/mobile/folders/<id>, /a/<domain>/drive/…
    /^\/(?:a\/[^/]+\/)?drive\/(?:u\/\d+\/)?(?:mobile\/)?folders\/([^/]+)/,
  ];
  for (const re of patterns) {
    const m = re.exec(path);
    if (m) return isDriveId(m[1]) ? m[1]! : null;
  }
  if (/^\/(?:a\/[^/]+\/)?(?:u\/\d+\/)?(?:open|uc)$/.test(path)) {
    const id = url.searchParams.get("id");
    return isDriveId(id) ? id : null;
  }
  return null;
}

export const fileUrl = (id: string) => `https://drive.google.com/file/d/${id}/view`;
export const folderUrl = (id: string) => `https://drive.google.com/drive/folders/${id}`;
