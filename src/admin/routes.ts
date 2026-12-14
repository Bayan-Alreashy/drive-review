import { Hono, type Context } from "hono";
import type { AppEnv } from "../core/env";
import { apiError, readJson } from "../core/http";
import { rateLimit } from "../core/ratelimit";
import { requireRole, requireStaff } from "../core/session";
import { getBool, getOAuthConfig, getSetting, setSetting, SETTING } from "../core/settings";
import { now } from "../core/time";
import { cleanCompanyName, cleanEmail } from "../setup/validate";
import { aiCheck } from "./ai-check";
import { FOLDER_MIME, getFile } from "../drive/api";
import { extractDriveId, isDriveId } from "../drive/links";
import { driveFailure } from "../drive/routes";
import { invalidateTrustCaches } from "../drive/trust";
import { getMode, MODES, type VisibilityMode } from "../notes/visibility";
import { instanceLang, normLang } from "../core/i18n";

/**
 * Host settings panel. Mounted under /api. `/api/admin/usage` lives in src/notes/routes.ts.
 */
export const routes = new Hono<AppEnv>();

const MAX_EDITORS = 100;
const AUTO_DELETE_DAYS = [30, 60, 90] as const;
const hostWrite = [requireRole("host"), rateLimit("admin", 60, 600)] as const;

async function listEditors(c: Context<AppEnv>): Promise<string[]> {
  const { results } = await c.env.DB.prepare(
    "SELECT email FROM hosts_editors WHERE role = 'editor' ORDER BY email",
  ).all<{ email: string }>();
  return results.map((r) => r.email);
}

async function settingsView(c: Context<AppEnv>) {
  const [companyName, saEmail, oauth, transcription, autoDelete, days, editors, visibility, guestName, defaultLang, showCompany] = await Promise.all([
    getSetting(c.env, SETTING.companyName),
    getSetting(c.env, SETTING.serviceAccountEmail),
    getOAuthConfig(c.env),
    getBool(c.env, SETTING.transcriptionEnabled),
    getBool(c.env, SETTING.autoDeleteEnabled),
    getSetting(c.env, SETTING.autoDeleteDays),
    listEditors(c),
    getMode(c.env),
    getBool(c.env, SETTING.guestNameRequired),
    instanceLang(c.env),
    getBool(c.env, SETTING.showCompanyName),
  ]);
  const d = Number(days);
  return {
    companyName: companyName ?? "",
    serviceAccountEmail: saEmail ?? "",
    oauthClientIdSet: !!oauth,
    transcriptionEnabled: transcription,
    autoDeleteEnabled: autoDelete,
    autoDeleteDays: (AUTO_DELETE_DAYS as readonly number[]).includes(d) ? d : 30,
    editors,
    notesVisibility: visibility,
    guestNameRequired: guestName,
    defaultLang,
    showCompanyName: showCompany,
  };
}

routes.get("/admin/settings", requireRole("host"), async (c) => c.json(await settingsView(c)));

routes.patch("/admin/settings", ...hostWrite, async (c) => {
  const body = await readJson(c);
  const allowed = new Set([
    "companyName",
    "transcriptionEnabled",
    "autoDeleteEnabled",
    "autoDeleteDays",
    "notesVisibility",
    "guestNameRequired",
    "defaultLang",
    "showCompanyName",
  ]);
  if (!body || Object.keys(body).length === 0 || Object.keys(body).some((k) => !allowed.has(k))) {
    return apiError(c, 422, "invalid_input", "Unknown or missing settings");
  }
  const writes: [Parameters<typeof setSetting>[1], string][] = [];
  if ("companyName" in body) {
    const name = cleanCompanyName(body.companyName);
    if (!name) return apiError(c, 422, "invalid_input", "Company name must be 1 to 80 characters");
    writes.push([SETTING.companyName, name]);
  }
  for (const [field, key] of [
    ["transcriptionEnabled", SETTING.transcriptionEnabled],
    ["autoDeleteEnabled", SETTING.autoDeleteEnabled],
    ["guestNameRequired", SETTING.guestNameRequired],
    ["showCompanyName", SETTING.showCompanyName],
  ] as const) {
    if (field in body) {
      if (typeof body[field] !== "boolean") return apiError(c, 422, "invalid_input", `${field} must be a boolean`);
      writes.push([key, body[field] ? "1" : "0"]);
    }
  }
  if ("autoDeleteDays" in body) {
    const d = body.autoDeleteDays;
    if (typeof d !== "number" || !(AUTO_DELETE_DAYS as readonly number[]).includes(d)) {
      return apiError(c, 422, "invalid_input", "autoDeleteDays must be 30, 60 or 90");
    }
    writes.push([SETTING.autoDeleteDays, String(d)]);
  }
  if ("notesVisibility" in body) {
    if (!(MODES as readonly unknown[]).includes(body.notesVisibility)) {
      return apiError(c, 422, "invalid_input", "notesVisibility must be editors or folder");
    }
    writes.push([SETTING.notesVisibility, body.notesVisibility as VisibilityMode]);
  }
  if ("defaultLang" in body) {
    const l = normLang(body.defaultLang);
    if (!l) return apiError(c, 422, "invalid_input", "defaultLang must be ar or en");
    writes.push([SETTING.defaultLang, l]);
  }
  for (const [key, value] of writes) await setSetting(c.env, key, value);
  return c.json(await settingsView(c));
});

routes.post("/admin/editors", ...hostWrite, async (c) => {
  const body = await readJson(c);
  const email = cleanEmail(body?.email);
  if (!email) return apiError(c, 422, "invalid_input", "Email is not valid");

  const host = await c.env.DB.prepare("SELECT email FROM hosts_editors WHERE role = 'host'").first<{ email: string }>();
  if (email === c.get("user")!.email.toLowerCase() || email === host?.email) {
    return apiError(c, 422, "invalid_input", "The host is already allowed everything");
  }
  const editors = await listEditors(c);
  if (!editors.includes(email)) {
    if (editors.length >= MAX_EDITORS) return apiError(c, 422, "invalid_input", "At most 100 editors");
    await c.env.DB.prepare(
      "INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES (?, 'editor', NULL, ?) ON CONFLICT DO NOTHING",
    )
      .bind(email, now())
      .run();
    invalidateTrustCaches(); // their files become trusted sources
  }
  return c.json({ editors: await listEditors(c) });
});

routes.delete("/admin/editors/:email", ...hostWrite, async (c) => {
  const email = cleanEmail(c.req.param("email"));
  if (!email) return apiError(c, 422, "invalid_input", "Email is not valid");
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM hosts_editors WHERE email = ? AND role = 'editor'").bind(email),
    c.env.DB.prepare("DELETE FROM folder_editors WHERE email = ?").bind(email),
  ]);
  invalidateTrustCaches(); // their files stop being trusted sources
  return c.json({ editors: await listEditors(c) });
});

// ---- "One editor per folder" assignments ----

const MAX_ASSIGNMENTS = 500;

async function listAssignments(c: Context<AppEnv>) {
  const { results } = await c.env.DB.prepare(
    "SELECT folder_id AS folderId, folder_name AS folderName, email FROM folder_editors ORDER BY folder_name, email",
  ).all<{ folderId: string; folderName: string; email: string }>();
  return results;
}

routes.get("/admin/folder-editors", requireRole("host"), async (c) => c.json({ assignments: await listAssignments(c) }));

routes.post("/admin/folder-editors", ...hostWrite, async (c) => {
  const body = await readJson(c);
  const email = cleanEmail(body?.email);
  if (!email) return apiError(c, 422, "invalid_input", "Email is not valid");
  const folderId = typeof body?.folderUrl === "string" ? extractDriveId(body.folderUrl) : null;
  if (!folderId) return apiError(c, 422, "bad_link", "No Drive folder link found");
  const listed = await c.env.DB.prepare("SELECT 1 FROM hosts_editors WHERE role = 'editor' AND email = ?").bind(email).first();
  if (!listed) return apiError(c, 422, "not_editor", "Add this email to the editors first");
  let name: string;
  let realId: string;
  try {
    const f = await getFile(c.env, folderId); // follows a shortcut to the folder
    if (f.mimeType !== FOLDER_MIME) return apiError(c, 422, "bad_link", "Not a folder");
    name = f.name.slice(0, 200);
    realId = f.id;
  } catch (err) {
    return driveFailure(c, err);
  }
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM folder_editors").first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_ASSIGNMENTS) return apiError(c, 422, "invalid_input", `At most ${MAX_ASSIGNMENTS} assignments`);
  // The editor reviews this folder, so it is a trusted source (src/drive/trust.ts). When the list is
  // full nothing is stored, and the host is told.
  if (!(await storeTrustedFolder(c, realId, name))) return trustedFull(c);
  await c.env.DB.prepare(
    `INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (folder_id, email) DO UPDATE SET folder_name = ?3`,
  )
    .bind(realId, email, name, now())
    .run();
  return c.json({ assignments: await listAssignments(c) });
});

routes.delete("/admin/folder-editors/:folderId/:email", ...hostWrite, async (c) => {
  const email = cleanEmail(c.req.param("email"));
  if (!email) return apiError(c, 422, "invalid_input", "Email is not valid");
  await c.env.DB.prepare("DELETE FROM folder_editors WHERE folder_id = ? AND email = ?")
    .bind(c.req.param("folderId"), email)
    .run();
  return c.json({ assignments: await listAssignments(c) });
});

// ---- Trusted folders (src/drive/trust.ts): what the tool serves besides the host's and editors' files ----

export const MAX_TRUSTED_FOLDERS = 200;
/** Folders one non-host staff member may add (they cannot remove any; the host can). */
export const MAX_TRUSTED_BY_STAFF = 20;

export async function listTrusted(c: Context<AppEnv>) {
  const { results } = await c.env.DB.prepare(
    "SELECT folder_id AS id, name, added_at AS addedAt FROM trusted_folders ORDER BY name, folder_id",
  ).all<{ id: string; name: string; addedAt: number }>();
  return results;
}

/**
 * Adds a trusted folder from a pasted Drive link or ID (admin page, the setup wizard and the rejection
 * screen all use this). It must be a folder the service account can read; a shortcut to a folder
 * stores the folder. added_by is the signed-in user. Returns an error response, or the stored folder.
 */
export async function addTrustedFolder(
  c: Context<AppEnv>,
  folderUrl: unknown,
  perUserCap?: number,
): Promise<Response | { id: string; name: string }> {
  const folderId = typeof folderUrl === "string" ? extractDriveId(folderUrl) : null;
  if (!folderId) return apiError(c, 422, "bad_link", "No Drive folder link found");
  let name: string;
  let realId: string;
  try {
    // No trust check here: this is how a folder becomes trusted.
    const f = await getFile(c.env, folderId); // follows a shortcut to the folder
    if (f.mimeType !== FOLDER_MIME) return apiError(c, 422, "bad_link", "Not a folder");
    name = f.name.slice(0, 200);
    realId = f.id;
  } catch (err) {
    return driveFailure(c, err);
  }
  if (!(await storeTrustedFolder(c, realId, name, perUserCap))) {
    if (perUserCap !== undefined) {
      const mine = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM trusted_folders WHERE added_by = ?").bind(c.get("user")!.id).first<{ n: number }>();
      if ((mine?.n ?? 0) >= perUserCap) {
        return apiError(c, 422, "trusted_folders_staff_full", `At most ${perUserCap} trusted folders per editor; ask the admin`);
      }
    }
    return trustedFull(c);
  }
  return { id: realId, name };
}

/** 422 when the trusted-folder list is full ("err.trusted_folders_full" in public/js/lang/*.js). */
const trustedFull = (c: Context<AppEnv>) =>
  apiError(c, 422, "trusted_folders_full", `At most ${MAX_TRUSTED_FOLDERS} trusted folders; remove one first`);

/**
 * Stores (or renames) a trusted folder in one statement, so parallel requests cannot pass the cap.
 * False when the cap is reached. Clears the trust caches.
 */
async function storeTrustedFolder(c: Context<AppEnv>, id: string, name: string, perUserCap?: number): Promise<boolean> {
  // ?6: the caller's own cap (non-host staff), or NULL. A folder already on the list is always renamed.
  const res = await c.env.DB.prepare(
    `INSERT INTO trusted_folders (folder_id, name, added_by, added_at)
     SELECT ?1, ?2, ?3, ?4
     WHERE EXISTS (SELECT 1 FROM trusted_folders WHERE folder_id = ?1)
        OR ((SELECT COUNT(*) FROM trusted_folders) < ?5
            AND (?6 IS NULL OR (SELECT COUNT(*) FROM trusted_folders WHERE added_by = ?3) < ?6))
     ON CONFLICT (folder_id) DO UPDATE SET name = ?2`,
  )
    .bind(id, name, c.get("user")!.id, now(), MAX_TRUSTED_FOLDERS, perUserCap ?? null)
    .run();
  invalidateTrustCaches();
  return res.meta.changes > 0;
}

routes.get("/admin/trusted-folders", requireRole("host"), async (c) => c.json({ folders: await listTrusted(c) }));

// Any registered staff member may add a folder (the rejection screen's "Trust this folder"); only the
// host reads the list back (the settings page stays host-only), others get the folder they added.
routes.post("/admin/trusted-folders", requireStaff, rateLimit("admin", 60, 600), async (c) => {
  const user = c.get("user")!;
  // Other staff cannot remove folders, so each may add at most MAX_TRUSTED_BY_STAFF (checked in the
  // same statement as the insert): the host's cap of 200 cannot be filled by them.
  const added = await addTrustedFolder(c, (await readJson(c))?.folderUrl, user.role === "host" ? undefined : MAX_TRUSTED_BY_STAFF);
  if (added instanceof Response) return added;
  if (c.get("user")!.role === "host") return c.json({ folders: await listTrusted(c) });
  return c.json({ folder: added });
});

routes.delete("/admin/trusted-folders/:folderId", ...hostWrite, async (c) => {
  const id = c.req.param("folderId");
  if (!isDriveId(id)) return apiError(c, 422, "bad_link", "Bad folder ID");
  await c.env.DB.prepare("DELETE FROM trusted_folders WHERE folder_id = ?").bind(id).run();
  invalidateTrustCaches();
  return c.json({ folders: await listTrusted(c) });
});

routes.post("/admin/ai-check", ...hostWrite, async (c) => c.json(await aiCheck.run(c.env)));
