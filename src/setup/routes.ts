import { Hono } from "hono";
import type { AppEnv } from "../core/env";
import { apiError, readJson } from "../core/http";
import { rateLimit } from "../core/ratelimit";
import { requireRole } from "../core/session";
import { getBool, getOAuthConfig, getSetting, setSetting, SETTING } from "../core/settings";
import { hostExists } from "../core/setup-grant";
import { clearDriveTokenCache, getDriveAccessToken, ServiceAccountAuthError } from "../drive/token";
import { normLang } from "../core/i18n";
import { addTrustedFolder, listTrusted } from "../admin/routes";
import { cleanCompanyName, KEY_JSON_MAX_BYTES, parseServiceAccountKey } from "./validate";

/**
 * Setup wizard: the steps after the host signs in. Mounted under /api. The steps before a host exists (verify, oauth) live in src/core/api.ts.
 */
export const routes = new Hono<AppEnv>();

const hostWrite = [requireRole("host"), rateLimit("admin", 60, 600)] as const;

/** Upload the service-account JSON key: validated, tested live against Google, then stored encrypted. */
routes.post("/setup/service-account", ...hostWrite, async (c) => {
  const len = Number(c.req.header("Content-Length") ?? "0");
  if (len > KEY_JSON_MAX_BYTES * 2) return apiError(c, 413, "too_large", "Key file is too large");
  const body = await readJson(c);
  const keyJson = body?.keyJson;
  if (typeof keyJson !== "string" || !keyJson.trim()) return apiError(c, 422, "invalid_input", "keyJson is required");
  if (new TextEncoder().encode(keyJson).length > KEY_JSON_MAX_BYTES) {
    return apiError(c, 413, "too_large", "Key file is too large");
  }
  const key = parseServiceAccountKey(keyJson);
  if (!key) return apiError(c, 422, "bad_key", "Not a valid service-account key file");

  try {
    await getDriveAccessToken(c.env, key);
  } catch (err) {
    if (err instanceof ServiceAccountAuthError) {
      return apiError(c, 422, "bad_key", "Google did not accept this key");
    }
    console.error("service account test failed", err);
    return apiError(c, 502, "drive_error", "Could not reach Google");
  }

  await setSetting(c.env, SETTING.serviceAccountKey, JSON.stringify(key));
  await setSetting(c.env, SETTING.serviceAccountEmail, key.client_email);
  clearDriveTokenCache();
  return c.json({ email: key.client_email });
});

/**
 * Optional step: the main videos folder. Stored as the first trusted folder (src/drive/trust.ts), with
 * the same checks as the admin page; it is listed and removable there. Skipping it stores nothing.
 */
routes.post("/setup/trusted-folder", ...hostWrite, async (c) => {
  const added = await addTrustedFolder(c, (await readJson(c))?.folderUrl);
  return added instanceof Response ? added : c.json({ folders: await listTrusted(c) });
});

routes.post("/setup/company", ...hostWrite, async (c) => {
  const body = await readJson(c);
  const name = cleanCompanyName(body?.name);
  if (!name) return apiError(c, 422, "invalid_input", "Company name must be 1 to 80 characters");
  await setSetting(c.env, SETTING.companyName, name);
  return c.json({ ok: true });
});

/**
 * Marks setup complete once every required step is done (OAuth, host, service account; the company
 * name is optional). The first time, the language the host used in the
 * wizard (`lang`, optional) becomes the instance language; after that only the admin page changes it.
 */
routes.post("/setup/finish", ...hostWrite, async (c) => {
  const lang = normLang((await readJson(c))?.lang);
  const [oauth, host, saKey, saEmail] = await Promise.all([
    getOAuthConfig(c.env),
    hostExists(c.env),
    getSetting(c.env, SETTING.serviceAccountKey),
    getSetting(c.env, SETTING.serviceAccountEmail),
  ]);
  const missing: string[] = [];
  if (!oauth) missing.push("oauth");
  if (!host) missing.push("host");
  if (!saKey || !saEmail) missing.push("serviceAccount");
  // The company name is optional (the header then shows the tool's name); the admin page can set it later.
  if (missing.length) {
    return c.json({ error: { code: "invalid_input", message: "Setup is not finished", missing } }, 422);
  }
  if (!(await getBool(c.env, SETTING.setupComplete))) {
    if (lang) await setSetting(c.env, SETTING.defaultLang, lang);
    await setSetting(c.env, SETTING.setupComplete, "1");
  }
  return c.json({ ok: true });
});
