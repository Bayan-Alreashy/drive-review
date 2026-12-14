// Setup wizard (/admin/setup/), driven by GET /api/setup/status.
import { api } from "/js/api.js";
import { $, busy, clear, copyBox, el, readFileText, say, sayError, shareHelp } from "/admin/common.js";
import { getLang, t } from "/js/i18n.js";
import { applyI18n } from "/js/i18n-dom.js";
import { languageItem } from "/js/lang-switch.js";
import { codeFromHash } from "/admin/setup/hash-code.js";
import { checkPastedCredentials, parseOAuthClientJson } from "/admin/setup/oauth-json.js";

applyI18n();
$("lang-switch").replaceChildren(languageItem("btn"));

// The link the deploy prints carries the setup code in the fragment: take it, and clear the address so
// the code does not stay in the history or get copied with the link. Typing the code still works.
let linkCode = codeFromHash(location.hash);
if (location.hash) history.replaceState(null, "", location.pathname + location.search);

const SECTIONS = ["code", "oauth", "host", "sa", "company", "done", "not-host"];
const ORDER = ["code", "oauth", "host", "sa", "company"];

/** @param {string} name */
function show(name) {
  for (const s of SECTIONS) $(`step-${s}`).hidden = s !== name;
  const idx = ORDER.indexOf(name);
  for (const li of $("steps").querySelectorAll("li")) {
    const i = ORDER.indexOf(li.getAttribute("data-step") ?? "");
    li.classList.toggle("done", name === "done" || (idx >= 0 && i < idx));
    li.classList.toggle("current", i === idx);
    if (i === idx) li.setAttribute("aria-current", "step");
    else li.removeAttribute("aria-current");
  }
  const first = $(`step-${name}`).querySelector("input, a.btn, button");
  if (first instanceof HTMLElement && name !== "done") first.focus({ preventScroll: true });
}

/** Picks the step to show from the server state. */
function pickStep(status, user) {
  if (status.complete) return "done";
  const isHost = user?.role === "host";
  const { oauth, host, serviceAccount, companyName } = status.steps;
  if (!oauth) return status.hasSetupGrant || isHost ? "oauth" : "code";
  if (!host) return status.hasSetupGrant ? "host" : "code";
  if (!isHost) return "not-host";
  if (!serviceAccount) return "sa";
  if (!companyName) return "company";
  return "company";
}

let state = { status: null, user: null, config: null };

async function refresh() {
  $("loading").hidden = false;
  $("load-error").hidden = true;
  try {
    const [status, me, config] = await Promise.all([api("/api/setup/status"), api("/api/me"), api("/api/config")]);
    state = { status, user: me.user, config };
  } catch (err) {
    $("loading").hidden = true;
    const box = $("load-error");
    box.hidden = false;
    sayError(box, err);
    for (const s of SECTIONS) $(`step-${s}`).hidden = true;
    return;
  }
  $("loading").hidden = true;
  render();
}

function render() {
  const { status, user, config } = state;
  const step = pickStep(status, user);

  if (step === "oauth") {
    const box = $("redirect-uri");
    box.replaceChildren(copyBox(status.redirectUri));
  }
  if (step === "host") {
    $("host-note").textContent = user
      ? t("setup.signedInAs", { email: user.email })
      : "";
  }
  if (step === "not-host") {
    $("not-host-text").textContent = user
      ? t("setup.notHostAs", { email: user.email })
      : t("setup.notHostText");
  }
  if (step === "sa") {
    $("form-sa").hidden = false;
    $("sa-done").hidden = true;
  }
  if (step === "company" && config.companyName) {
    /** @type {HTMLInputElement} */ ($("company")).value = config.companyName;
  }
  if (step === "done") {
    const box = $("done-email");
    box.replaceChildren();
    if (config.serviceAccountEmail) box.append(copyBox(config.serviceAccountEmail), shareHelp());
  }
  show(step);
  if (step === "code" && linkCode) {
    /** @type {HTMLInputElement} */ ($("code")).value = linkCode;
    linkCode = null; // once: a wrong code is shown like a typed one
    /** @type {HTMLFormElement} */ ($("form-code")).requestSubmit();
  }
}

/** @param {SubmitEvent} e */
function submitter(e) {
  return /** @type {HTMLButtonElement} */ (/** @type {HTMLFormElement} */ (e.target).querySelector("button[type=submit]"));
}

$("form-code").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-code");
  clear(msg);
  const token = /** @type {HTMLInputElement} */ ($("code")).value.trim();
  busy(submitter(e), async () => {
    try {
      await api("/api/setup/verify", { method: "POST", body: { token } });
      /** @type {HTMLInputElement} */ ($("code")).value = "";
      await refresh();
    } catch (err) {
      sayError(msg, err);
    }
  }, t("setup.verifying"));
});

/** Saves the Google sign-in credentials (both ways end here). @param {string} clientId @param {string} clientSecret */
async function saveOAuth(clientId, clientSecret) {
  await api("/api/setup/oauth", { method: "POST", body: { clientId, clientSecret } });
  /** @type {HTMLInputElement} */ ($("client-secret")).value = "";
  await refresh();
}

// What the OAuth client file was refused for (oauth-json.js) → the text to show.
const JSON_ERRORS = {
  not_json: "setup.jsonNotClient",
  not_client: "setup.jsonNotClient",
  service_account: "setup.jsonServiceAccount",
  installed: "setup.jsonInstalled",
  bad_client_id: "setup.jsonBadId",
  no_secret: "setup.jsonNoSecret",
};

/**
 * An error message with a link inside it, kept left-to-right in Arabic text.
 * @param {HTMLElement} box @param {string} text with "{uri}" @param {string} uri
 */
function sayWithUri(box, text, uri) {
  box.className = "msg error";
  box.setAttribute("role", "alert");
  const parts = text.split("{uri}");
  box.replaceChildren(...parts.flatMap((p, i) => (i ? [el("bdi", { dir: "ltr", text: uri }), p] : [p])));
}

// Either: the file from "Download JSON". Read here; only the two values go to the same endpoint as pasting.
$("oauth-json-btn").addEventListener("click", () => $("oauth-json-file").click());

$("oauth-json-file").addEventListener("change", () => {
  const input = /** @type {HTMLInputElement} */ ($("oauth-json-file"));
  const file = input.files?.[0];
  const msg = $("msg-json");
  clear(msg);
  if (!file) return;
  busy(/** @type {HTMLButtonElement} */ ($("oauth-json-btn")), async () => {
    let text = "";
    try {
      text = await readFileText(file);
    } catch (err) {
      sayError(msg, err);
      return;
    } finally {
      input.value = ""; // the file is read once and not kept; picking it again re-reads it
    }
    const r = parseOAuthClientJson(text, state.status?.redirectUri ?? "");
    text = "";
    if (!r.ok) {
      if (r.error === "redirect_missing") sayWithUri(msg, t("setup.jsonRedirect"), r.redirectUri);
      else say(msg, t(JSON_ERRORS[r.error]), "error");
      return;
    }
    try {
      await saveOAuth(r.clientId, r.clientSecret);
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.saving"));
});

// Or: paste the two values. A secret without the usual GOCSPX- start only gets a hint.
function secretHint() {
  const { warnSecret } = checkPastedCredentials("", /** @type {HTMLInputElement} */ ($("client-secret")).value);
  $("secret-warn").hidden = !warnSecret;
}
$("client-secret").addEventListener("input", secretHint);

$("form-oauth").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-oauth");
  clear(msg);
  const clientId = /** @type {HTMLInputElement} */ ($("client-id")).value.trim();
  const clientSecret = /** @type {HTMLInputElement} */ ($("client-secret")).value.trim();
  secretHint();
  if (checkPastedCredentials(clientId, clientSecret).error) {
    say(msg, t("setup.pasteBadId"), "error");
    $("client-id").focus();
    return;
  }
  busy(submitter(e), async () => {
    try {
      await saveOAuth(clientId, clientSecret);
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.saving"));
});

$("form-sa").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-sa");
  clear(msg);
  const input = /** @type {HTMLInputElement} */ ($("sa-file"));
  const file = input.files?.[0];
  if (!file) {
    say(msg, t("admin.saPick"), "error");
    return;
  }
  busy(submitter(e), async () => {
    try {
      const keyJson = await readFileText(file);
      const { email } = await api("/api/setup/service-account", { method: "POST", body: { keyJson } });
      input.value = "";
      $("form-sa").hidden = true;
      $("sa-email").replaceChildren(copyBox(email));
      $("sa-help").replaceChildren(shareHelp());
      $("sa-done").hidden = false;
      $("main-folder").focus();
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.saTesting"));
});

// Optional: the main videos folder becomes the first trusted folder (admin page: Trusted folders).
$("sa-next").addEventListener("click", () => refresh());

$("form-folder").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-folder");
  clear(msg);
  const folderUrl = /** @type {HTMLInputElement} */ ($("main-folder")).value.trim();
  busy(submitter(e), async () => {
    try {
      await api("/api/setup/trusted-folder", { method: "POST", body: { folderUrl } });
      /** @type {HTMLInputElement} */ ($("main-folder")).value = "";
      await refresh();
    } catch (err) {
      if (err?.code === "bad_link") say(msg, t("admin.notFolderLink"), "error");
      else sayError(msg, err);
    }
  }, t("admin.saving"));
});

$("form-company").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-company");
  clear(msg);
  const name = /** @type {HTMLInputElement} */ ($("company")).value.trim();
  if (name.length > 80) {
    say(msg, t("admin.companyBad"), "error");
    return;
  }
  busy(submitter(e), async () => {
    try {
      // Optional: left empty, the header shows the tool's name until one is set on the admin page.
      if (name) await api("/api/setup/company", { method: "POST", body: { name } });
      // The language used here becomes the tool's default language (admin page: Language).
      await api("/api/setup/finish", { method: "POST", body: { lang: getLang() } });
      await refresh();
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.saving"));
});

refresh();
