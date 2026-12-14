import type { Env } from "../core/env";
import { b64urlDecode, b64urlEncode } from "../core/crypto";
import { getServiceAccountKey, type ServiceAccountKey } from "../core/settings";

/**
 * Google access token for the service account (read-only Drive scope).
 * Shared by the Drive module (A) and the setup module (E, to test a new key).
 */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
export const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

export class DriveNotConfiguredError extends Error {}
export class ServiceAccountAuthError extends Error {}

const cache = new Map<string, { token: string; exp: number }>();

function pemToPkcs8(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return b64urlDecode(body.replace(/\+/g, "-").replace(/\//g, "_"));
}

async function signJwt(key: ServiceAccountKey, aud: string, scope: string): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const enc = (o: object) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
  const header = { alg: "RS256", typ: "JWT", ...(key.private_key_id ? { kid: key.private_key_id } : {}) };
  const claims = { iss: key.client_email, scope, aud, iat, exp: iat + 3600 };
  const input = `${enc(header)}.${enc(claims)}`;
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8(key.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(input));
  return `${input}.${b64urlEncode(sig)}`;
}

/**
 * Returns a cached access token, refreshed 5 minutes before expiry.
 * Pass `keyOverride` to test a key that is not saved yet (no caching then).
 * Throws DriveNotConfiguredError or ServiceAccountAuthError.
 */
export async function getGoogleAccessToken(env: Env, scope: string, keyOverride?: ServiceAccountKey): Promise<string> {
  const key = keyOverride ?? (await getServiceAccountKey(env));
  if (!key) throw new DriveNotConfiguredError("Service account key is not set");
  const cacheKey = `${key.client_email}:${key.private_key_id ?? ""}:${scope}`;
  const now = Math.floor(Date.now() / 1000);
  const hit = keyOverride ? undefined : cache.get(cacheKey);
  if (hit && hit.exp - 300 > now) return hit.token;

  const tokenUri = key.token_uri ?? DEFAULT_TOKEN_URI;
  if (tokenUri !== DEFAULT_TOKEN_URI) throw new ServiceAccountAuthError("Unexpected token_uri");
  let assertion: string;
  try {
    assertion = await signJwt(key, tokenUri, scope);
  } catch {
    throw new ServiceAccountAuthError("Private key could not be used");
  }
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!res.ok) throw new ServiceAccountAuthError(`Token endpoint returned ${res.status}`);
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new ServiceAccountAuthError("No access token in response");
  if (!keyOverride) cache.set(cacheKey, { token: data.access_token, exp: now + (data.expires_in ?? 3600) });
  return data.access_token;
}

export function getDriveAccessToken(env: Env, keyOverride?: ServiceAccountKey): Promise<string> {
  return getGoogleAccessToken(env, DRIVE_SCOPE, keyOverride);
}

/** Clears cached tokens (call after the saved key changes). */
export function clearDriveTokenCache(): void {
  cache.clear();
}
