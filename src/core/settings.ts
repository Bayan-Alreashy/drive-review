import type { Env } from "./env";
import { decryptString, encryptString } from "./crypto";
import { now } from "./time";

/**
 * Setting names. ENCRYPTED ones are stored as AES-GCM ciphertext.
 * Values are always strings; booleans are "1" / "0".
 */
export const SETTING = {
  companyName: "company_name",
  serviceAccountKey: "service_account_key", // encrypted, full JSON key file
  serviceAccountEmail: "service_account_email",
  oauthClientId: "oauth_client_id", // encrypted
  oauthClientSecret: "oauth_client_secret", // encrypted
  transcriptionEnabled: "transcription_enabled",
  autoDeleteEnabled: "auto_delete_enabled",
  autoDeleteDays: "auto_delete_days",
  setupComplete: "setup_complete",
  /** SHA-256 of the setup code already used once a host exists. */
  setupTokenUsed: "setup_token_used",
  /** Who sees notes: "editors" | "folder" (see src/notes/visibility.ts; a stored "owner" reads as "editors"). */
  notesVisibility: "notes_visibility",
  /** "1" (default) shows the company name in the app header; "0" shows only the logo and the tool name. */
  showCompanyName: "show_company_name",
  /** "1": people writing without an account must give a name. */
  guestNameRequired: "guest_name_required",
  /** Gmail refresh token for notification emails (encrypted; the key name "gmail" is its AAD). */
  gmailToken: "gmail",
  /** Address the Gmail token sends as. */
  gmailSender: "gmail_sender",
  gmailConnectedAt: "gmail_connected_at",
  /** Set when Google refused the refresh token ("invalid_grant"): the host must connect again. */
  gmailError: "gmail_error",
  /** https origin of the tool (for links in emails and the VAPID subject); saved from requests. */
  siteOrigin: "site_origin",
  /** "ar" | "en": link previews, and emails/pushes for people who never chose a language (src/core/i18n.ts). */
  defaultLang: "default_lang",
} as const;
export type SettingKey = (typeof SETTING)[keyof typeof SETTING];

const ENCRYPTED = new Set<SettingKey>([SETTING.serviceAccountKey, SETTING.oauthClientId, SETTING.oauthClientSecret, SETTING.gmailToken]);

const DEFAULTS: Partial<Record<SettingKey, string>> = {
  [SETTING.transcriptionEnabled]: "1",
  [SETTING.autoDeleteEnabled]: "0",
  [SETTING.autoDeleteDays]: "30",
  [SETTING.setupComplete]: "0",
  [SETTING.notesVisibility]: "editors",
  [SETTING.guestNameRequired]: "1",
  [SETTING.showCompanyName]: "1",
  [SETTING.defaultLang]: "ar",
};

// Small per-isolate cache to keep D1 reads low. Writes in this isolate clear it;
// other isolates see changes within CACHE_MS.
const CACHE_MS = 30_000;
let cache: { at: number; values: Map<string, { value: string; encrypted: boolean }> } | null = null;

async function loadAll(env: Env) {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.values;
  const { results } = await env.DB.prepare("SELECT key, value, encrypted FROM settings").all<{
    key: string;
    value: string;
    encrypted: number;
  }>();
  const values = new Map(results.map((r) => [r.key, { value: r.value, encrypted: r.encrypted === 1 }]));
  cache = { at: Date.now(), values };
  return values;
}

export function invalidateSettingsCache(): void {
  cache = null;
}

export async function getSetting(env: Env, key: SettingKey): Promise<string | null> {
  const row = (await loadAll(env)).get(key);
  if (!row) return DEFAULTS[key] ?? null;
  // Whether a value is encrypted is decided by the code, never by the stored row.
  if (ENCRYPTED.has(key) !== row.encrypted) throw new Error(`Setting ${key} has the wrong encryption state`);
  return row.encrypted ? decryptString(env.ENCRYPTION_KEY, row.value, key) : row.value;
}

export async function getBool(env: Env, key: SettingKey): Promise<boolean> {
  return (await getSetting(env, key)) === "1";
}

export async function setSetting(env: Env, key: SettingKey, value: string): Promise<void> {
  const encrypted = ENCRYPTED.has(key);
  const stored = encrypted ? await encryptString(env.ENCRYPTION_KEY, value, key) : value;
  await env.DB.prepare(
    `INSERT INTO settings (key, value, encrypted, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (key) DO UPDATE SET value = ?2, encrypted = ?3, updated_at = ?4`,
  )
    .bind(key, stored, encrypted ? 1 : 0, now())
    .run();
  invalidateSettingsCache();
}

export async function deleteSetting(env: Env, key: SettingKey): Promise<void> {
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
  invalidateSettingsCache();
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
}

export async function getOAuthConfig(env: Env): Promise<OAuthConfig | null> {
  const [clientId, clientSecret] = await Promise.all([
    getSetting(env, SETTING.oauthClientId),
    getSetting(env, SETTING.oauthClientSecret),
  ]);
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri?: string;
}

/** The decrypted service-account JSON key, or null before setup. Used by the Drive module. */
export async function getServiceAccountKey(env: Env): Promise<ServiceAccountKey | null> {
  const raw = await getSetting(env, SETTING.serviceAccountKey);
  return raw ? (JSON.parse(raw) as ServiceAccountKey) : null;
}
