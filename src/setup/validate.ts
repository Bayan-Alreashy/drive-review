import type { ServiceAccountKey } from "../core/settings";

/** Shared validation for the setup wizard (E) and the settings panel (E). */

export const COMPANY_NAME_MAX = 80;
export const KEY_JSON_MAX_BYTES = 10 * 1024;
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

// Control characters (C0, DEL, C1) and bidi overrides are not allowed in a display name.
const BAD_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

/** Trimmed company name, or null when it is empty, too long or has control characters. */
export function cleanCompanyName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.trim();
  if (name.length < 1 || name.length > COMPANY_NAME_MAX || BAD_NAME_CHARS.test(name)) return null;
  return name;
}

const PEM_RE = /^-----BEGIN PRIVATE KEY-----\r?\n?[A-Za-z0-9+/=\s]{100,8000}-----END PRIVATE KEY-----\s*$/;
const SA_EMAIL_RE = /^[a-z0-9][a-z0-9-]{4,29}@[a-z0-9][a-z0-9.-]{2,62}\.iam\.gserviceaccount\.com$/;
const KEY_ID_RE = /^[A-Za-z0-9]{1,100}$/;

/**
 * Parses a service-account JSON key file and keeps only the fields the Drive
 * module needs. Returns null (never throws) when anything is off.
 */
export function parseServiceAccountKey(keyJson: string): ServiceAccountKey | null {
  let raw: unknown;
  try {
    raw = JSON.parse(keyJson);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.type !== "service_account") return null;
  if (typeof o.client_email !== "string" || !SA_EMAIL_RE.test(o.client_email.toLowerCase())) return null;
  if (typeof o.private_key !== "string" || !PEM_RE.test(o.private_key)) return null;
  if (o.private_key_id !== undefined && (typeof o.private_key_id !== "string" || !KEY_ID_RE.test(o.private_key_id))) {
    return null;
  }
  if (o.token_uri !== undefined && o.token_uri !== DEFAULT_TOKEN_URI) return null;
  const key: ServiceAccountKey & { type: "service_account" } = {
    type: "service_account",
    client_email: o.client_email.toLowerCase(),
    private_key: o.private_key,
    token_uri: DEFAULT_TOKEN_URI,
  };
  if (typeof o.private_key_id === "string") key.private_key_id = o.private_key_id;
  return key;
}

const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Lower-cased email, or null when it does not look like an address. */
export function cleanEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const email = v.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}
