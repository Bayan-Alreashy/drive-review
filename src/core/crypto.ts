const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64urlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const clean = s.trim().replace(/=+$/, "");
  const b64 = clean.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((clean.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Random, unguessable token: 16 bytes -> 22 base64url chars by default. */
export function randomId(bytes = 16): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** Shape of IDs produced by randomId() with the default size. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export async function sha256(input: string): Promise<string> {
  return b64urlEncode(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

/** Constant-time string comparison (compares SHA-256 digests). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(da, db);
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(rawB64: string): Promise<CryptoKey> {
  let p = keyCache.get(rawB64);
  if (!p) {
    const raw = b64urlDecode(rawB64);
    if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes (base64)");
    p = crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
    keyCache.set(rawB64, p);
  }
  return p;
}

/** AES-256-GCM. `aad` binds the ciphertext to its context (e.g. the setting name). */
export async function encryptString(keyB64: string, plaintext: string, aad: string): Promise<string> {
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
    key,
    enc.encode(plaintext),
  );
  return `v1:${b64urlEncode(iv)}:${b64urlEncode(ct)}`;
}

export async function decryptString(keyB64: string, payload: string, aad: string): Promise<string> {
  const [v, ivS, ctS] = payload.split(":");
  if (v !== "v1" || !ivS || !ctS) throw new Error("Unknown ciphertext format");
  const key = await importKey(keyB64);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64urlDecode(ivS), additionalData: enc.encode(aad) },
    key,
    b64urlDecode(ctS),
  );
  return dec.decode(pt);
}
