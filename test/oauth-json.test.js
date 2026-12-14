// Setup wizard step 2: the OAuth client JSON from Google Cloud ("Download JSON") and the pasted values.
// Pure: parsed in the browser, never sent anywhere as a file.
import { describe, expect, it } from "vitest";
import { checkPastedCredentials, parseOAuthClientJson } from "../public/admin/setup/oauth-json.js";
import setupSource from "../public/admin/setup/setup.js?raw";

const ORIGIN = "https://review.example.test";
const CALLBACK = `${ORIGIN}/auth/callback`;
// Built from parts so secret scanners do not mistake these made-up values for real credentials.
const ID = ["123456789012-abcdefghij0123456789klmnopqrstuv", "apps", "googleusercontent", "com"].join(".");
const SECRET = ["GOCSPX", "AbCdEfGhIjKlMnOpQrStUvWxYz12"].join("-");

/** @param {Record<string, unknown>} [over] @param {string} [kind] */
function file(over = {}, kind = "web") {
  return JSON.stringify({
    [kind]: {
      client_id: ID,
      project_id: "drive-review",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      client_secret: SECRET,
      redirect_uris: [CALLBACK],
      javascript_origins: [ORIGIN],
      ...over,
    },
  });
}

describe("OAuth client JSON", () => {
  it("reads a Web application client", () => {
    expect(parseOAuthClientJson(file(), CALLBACK)).toEqual({ ok: true, clientId: ID, clientSecret: SECRET });
  });

  it("accepts the callback among other redirect URIs", () => {
    const r = parseOAuthClientJson(file({ redirect_uris: ["http://localhost:8787/auth/callback", CALLBACK] }), CALLBACK);
    expect(r.ok).toBe(true);
  });

  it("refuses a file without redirect_uris (the client has none), naming the callback to add", () => {
    const { redirect_uris: _, ...rest } = JSON.parse(file()).web;
    expect(parseOAuthClientJson(JSON.stringify({ web: rest }), CALLBACK)).toEqual({
      ok: false,
      error: "redirect_missing",
      redirectUri: CALLBACK,
    });
  });

  it("trims extra whitespace around the values, the file, and the redirect URIs", () => {
    const text = `\n\t ${file({ client_id: `  ${ID}\n`, client_secret: ` ${SECRET} `, redirect_uris: [` ${CALLBACK} `] })} \n`;
    expect(parseOAuthClientJson(text, CALLBACK)).toEqual({ ok: true, clientId: ID, clientSecret: SECRET });
    expect(parseOAuthClientJson(file(), ` ${CALLBACK}\n`).ok).toBe(true);
  });

  it("refuses a Desktop (installed) client: the type must be Web application", () => {
    expect(parseOAuthClientJson(file({}, "installed"), CALLBACK)).toEqual({ ok: false, error: "installed" });
  });

  it("refuses a service-account key, other JSON, and text that is not JSON", () => {
    const sa = JSON.stringify({ type: "service_account", client_email: "x@y.iam.gserviceaccount.com", private_key: "k" });
    expect(parseOAuthClientJson(sa, CALLBACK)).toEqual({ ok: false, error: "service_account" });
    for (const t of ["{}", "[]", "null", '{"web":null}', '{"web":[]}', '"web"']) {
      expect(parseOAuthClientJson(t, CALLBACK)).toEqual({ ok: false, error: "not_client" });
    }
    for (const t of ["", "not json", "{web:"]) expect(parseOAuthClientJson(t, CALLBACK)).toEqual({ ok: false, error: "not_json" });
  });

  it("refuses a missing or malformed Client ID", () => {
    expect(parseOAuthClientJson(file({ client_id: undefined }), CALLBACK)).toEqual({ ok: false, error: "bad_client_id" });
    expect(parseOAuthClientJson(file({ client_id: "123-abc.example.com" }), CALLBACK)).toEqual({ ok: false, error: "bad_client_id" });
    expect(parseOAuthClientJson(file({ client_id: 42 }), CALLBACK)).toEqual({ ok: false, error: "bad_client_id" });
  });

  it("refuses a missing or empty Client secret", () => {
    for (const s of [undefined, "", "   ", 7]) {
      expect(parseOAuthClientJson(file({ client_secret: s }), CALLBACK)).toEqual({ ok: false, error: "no_secret" });
    }
  });

  it("refuses a file whose redirect URIs lack this instance's exact callback, and names it", () => {
    const typos = [
      [],
      [`${ORIGIN}/auth/callback/`],
      [`${ORIGIN}/auth/calback`],
      [`http://review.example.test/auth/callback`],
      [`https://reveiw.example.test/auth/callback`],
      [`${ORIGIN}/`],
    ];
    for (const uris of typos) {
      expect(parseOAuthClientJson(file({ redirect_uris: uris }), CALLBACK)).toEqual({
        ok: false,
        error: "redirect_missing",
        redirectUri: CALLBACK,
      });
    }
  });

  it("never puts the secret in an error result", () => {
    for (const over of [{ redirect_uris: [] }, { client_id: "bad" }]) {
      expect(JSON.stringify(parseOAuthClientJson(file(over), CALLBACK))).not.toContain(SECRET);
    }
  });
});

describe("pasted values", () => {
  it("accepts a Client ID and a GOCSPX- secret without a warning", () => {
    expect(checkPastedCredentials(ID, SECRET)).toEqual({ error: null, warnSecret: false });
    expect(checkPastedCredentials(` ${ID} `, ` ${SECRET}\n`)).toEqual({ error: null, warnSecret: false });
  });

  it("blocks a Client ID without the .apps.googleusercontent.com ending", () => {
    expect(checkPastedCredentials("123-abc", SECRET).error).toBe("bad_client_id");
    expect(checkPastedCredentials(SECRET, ID).error).toBe("bad_client_id");
  });

  it("only warns when the secret does not start with GOCSPX-", () => {
    expect(checkPastedCredentials(ID, "older-format-secret-0123456789")).toEqual({ error: null, warnSecret: true });
    expect(checkPastedCredentials(ID, "").warnSecret).toBe(false);
  });
});

describe("wizard page", () => {
  it("never logs the secret and clears the file input after reading", () => {
    expect(setupSource).not.toMatch(/console\.\w+\([^)]*[Ss]ecret/);
    expect(setupSource).toMatch(/oauth-json-file[\s\S]*\.value = ""/);
  });
});
