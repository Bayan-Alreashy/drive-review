// Setup wizard step 2: reads the OAuth client file Google Cloud gives with "Download JSON"
// (client_secret_<…>.json) and checks pasted values. Pure, so it is unit-tested (test/oauth-json.test.js).
// The file is read in the browser only; the wizard sends the two values to the same endpoint as the paste path.
// Results never carry the secret except on success.

const ID_SUFFIX = ".apps.googleusercontent.com";

/** @param {unknown} v */
const str = (v) => (typeof v === "string" ? v.trim() : "");

/**
 * @param {string} text the file's contents
 * @param {string} redirectUri this instance's callback (`<origin>/auth/callback`, from /api/setup/status)
 * @returns {{ ok: true, clientId: string, clientSecret: string }
 *   | { ok: false, error: "not_json" | "not_client" | "service_account" | "installed" | "bad_client_id" | "no_secret" }
 *   | { ok: false, error: "redirect_missing", redirectUri: string }}
 */
export function parseOAuthClientJson(text, redirectUri) {
  let raw;
  try {
    raw = JSON.parse(String(text ?? ""));
  } catch {
    return { ok: false, error: "not_json" };
  }
  const isObj = (/** @type {unknown} */ o) => !!o && typeof o === "object" && !Array.isArray(o);
  if (!isObj(raw)) return { ok: false, error: "not_client" };
  if (raw.type === "service_account") return { ok: false, error: "service_account" };
  if (!isObj(raw.web)) return isObj(raw.installed) ? { ok: false, error: "installed" } : { ok: false, error: "not_client" };
  const web = raw.web;

  const clientId = str(web.client_id);
  if (!clientId.endsWith(ID_SUFFIX) || clientId.length === ID_SUFFIX.length) return { ok: false, error: "bad_client_id" };
  const clientSecret = str(web.client_secret);
  if (!clientSecret) return { ok: false, error: "no_secret" };

  // Must hold this instance's exact callback. Google leaves redirect_uris out when the client has none,
  // and then sign-in would fail with redirect_uri_mismatch, so a missing list is refused the same way.
  const want = str(redirectUri);
  const uris = Array.isArray(web.redirect_uris) ? web.redirect_uris.map(str) : [];
  if (!uris.includes(want)) return { ok: false, error: "redirect_missing", redirectUri: want };
  return { ok: true, clientId, clientSecret };
}

/**
 * Light checks on the pasted values. A Client ID without Google's ending is refused; a secret that does not
 * start with GOCSPX- only gets a warning (Google may change the format; the server checks the characters).
 * @param {string} clientId @param {string} clientSecret
 * @returns {{ error: "bad_client_id" | null, warnSecret: boolean }}
 */
export function checkPastedCredentials(clientId, clientSecret) {
  const id = str(clientId);
  const secret = str(clientSecret);
  const error = id.endsWith(ID_SUFFIX) && id.length > ID_SUFFIX.length ? null : "bad_client_id";
  return { error, warnSecret: secret !== "" && !secret.startsWith("GOCSPX-") };
}
