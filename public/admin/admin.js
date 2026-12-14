// Host settings panel (/admin/).
// Requests go through call() so the page also works in dev mock mode (?mock=1, js/mock/server.js).
import { loginUrl } from "/js/api.js";
import { call as api, mockMode } from "/js/net.js";
import { errorText, t } from "/js/i18n.js";
import { applyI18n } from "/js/i18n-dom.js";
import { languageItem } from "/js/lang-switch.js";
import { bookmarkletHref } from "/admin/bookmarklet.js";
import { $, busy, clear, copyBox, el, formatBytes, readFileText, say, sayError, shareHelp } from "/admin/common.js";

applyI18n();
$("lang-switch").replaceChildren(languageItem("btn"));

const COLORS = ["red", "orange", "amber", "green", "teal", "blue", "indigo", "purple", "pink", "gray"].map((c) => [c, t(`color.${c}`)]);
const PERIOD_TEXT = { 30: t("admin.period30"), 60: t("admin.period60"), 90: t("admin.period90") };

/** @type {any} */
let settings = null;

const input = (id) => /** @type {HTMLInputElement} */ ($(id));
const submitter = (e) => /** @type {HTMLButtonElement} */ (e.target.querySelector("button[type=submit]"));

function colorSelect(value, label) {
  const s = /** @type {HTMLSelectElement} */ (el("select", { "aria-label": label }));
  for (const [key, name] of COLORS) s.append(el("option", { value: key, text: name }));
  s.value = COLORS.some(([k]) => k === value) ? value : "gray";
  return s;
}

// ---------- load ----------

async function init() {
  let me;
  try {
    me = await api("/api/me");
  } catch (err) {
    return loadFailed(err);
  }
  if (!me.user) {
    location.replace(loginUrl("/admin/"));
    return;
  }
  if (me.user.role !== "host") {
    location.replace("/");
    return;
  }
  try {
    const [s, status] = await Promise.all([api("/api/admin/settings"), api("/api/setup/status")]);
    settings = s;
    $("redirect-uri").replaceChildren(copyBox(status.redirectUri));
    $("setup-banner").hidden = status.complete;
  } catch (err) {
    return loadFailed(err);
  }
  $("loading").hidden = true;
  $("panel").hidden = false;
  renderSettings();
  loadTrusted();
  loadTags();
  loadUsage();
  loadGmail();
}

input("show-company").addEventListener("change", () =>
  patch(
    { showCompanyName: input("show-company").checked },
    "msg-show-company",
    input("show-company").checked ? t("admin.companyShown") : t("admin.companyHidden"),
  ),
);

// ---------- open from Drive ----------

// A bookmark to drag to the bookmarks bar; clicking it here does nothing (it is for Drive pages).
const bookmarklet = $("bookmarklet");
try {
  bookmarklet.setAttribute("href", bookmarkletHref(location.origin));
} catch {
  bookmarklet.hidden = true;
}
bookmarklet.addEventListener("click", (e) => e.preventDefault());

function loadFailed(err) {
  $("loading").hidden = true;
  const box = $("load-error");
  box.hidden = false;
  sayError(box, err);
}

function renderSettings() {
  input("company").value = settings.companyName;
  input("show-company").checked = settings.showCompanyName !== false;
  const sa = $("sa-email");
  if (settings.serviceAccountEmail) {
    sa.replaceChildren(copyBox(settings.serviceAccountEmail));
    $("sa-help").replaceChildren(shareHelp());
  } else {
    sa.replaceChildren(el("p", { class: "msg error", text: t("admin.saMissing") }));
    $("sa-help").replaceChildren();
  }
  $("oauth-state").textContent = settings.oauthClientIdSet
    ? t("admin.oauthSaved")
    : t("admin.oauthMissing");
  /** @type {HTMLSelectElement} */ ($("default-lang")).value = settings.defaultLang === "en" ? "en" : "ar";
  input("transcription").checked = settings.transcriptionEnabled;
  renderVisibility();
  input("auto-delete").checked = settings.autoDeleteEnabled;
  /** @type {HTMLSelectElement} */ ($("auto-days")).value = String(settings.autoDeleteDays);
  /** @type {HTMLSelectElement} */ ($("auto-days")).disabled = !settings.autoDeleteEnabled;
  renderEditors();
}

async function patch(body, msgId, okText) {
  const msg = $(msgId);
  clear(msg);
  try {
    settings = await api("/api/admin/settings", { method: "PATCH", body });
    renderSettings();
    say(msg, okText);
  } catch (err) {
    sayError(msg, err);
    renderSettings();
  }
}

// ---------- company ----------

$("form-company").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = input("company").value.trim();
  if (!name || name.length > 80) return say($("msg-company"), t("admin.companyBad"), "error");
  busy(submitter(e), () => patch({ companyName: name }, "msg-company", t("admin.companySaved")));
});

// ---------- service account ----------

$("form-sa").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-sa");
  clear(msg);
  const file = input("sa-file").files?.[0];
  if (!file) return say(msg, t("admin.saPick"), "error");
  busy(submitter(e), async () => {
    try {
      const keyJson = await readFileText(file);
      const { email } = await api("/api/setup/service-account", { method: "POST", body: { keyJson } });
      input("sa-file").value = "";
      settings.serviceAccountEmail = email;
      renderSettings();
      say(msg, t("admin.saSaved"));
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.saTesting"));
});

// ---------- OAuth ----------

$("form-oauth").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-oauth");
  clear(msg);
  const clientId = input("client-id").value.trim();
  const clientSecret = input("client-secret").value.trim();
  busy(submitter(e), async () => {
    try {
      await api("/api/setup/oauth", { method: "POST", body: { clientId, clientSecret } });
      input("client-id").value = "";
      input("client-secret").value = "";
      settings.oauthClientIdSet = true;
      renderSettings();
      say(msg, t("admin.oauthDone"));
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.saving"));
});

// ---------- editors ----------

function renderEditors() {
  const list = $("editors");
  list.replaceChildren();
  if (!settings.editors.length) {
    list.append(el("li", { class: "muted", text: t("admin.noEditors") }));
    return;
  }
  for (const email of settings.editors) {
    const btn = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "danger", text: t("admin.remove"), "aria-label": t("admin.removeNamed", { name: email }) }));
    btn.addEventListener("click", () =>
      busy(btn, async () => {
        const msg = $("msg-editors");
        clear(msg);
        try {
          const r = await api(`/api/admin/editors/${encodeURIComponent(email)}`, { method: "DELETE" });
          settings.editors = r.editors;
          renderEditors();
          if (settings.notesVisibility === "folder") loadAssignments();
          say(msg, t("admin.editorRemoved"));
        } catch (err) {
          sayError(msg, err);
        }
      }),
    );
    list.append(el("li", {}, [el("span", { class: "grow ltr", text: email }), btn]));
  }
}

$("form-editor").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-editors");
  clear(msg);
  const email = input("editor-email").value.trim().toLowerCase();
  busy(submitter(e), async () => {
    try {
      const r = await api("/api/admin/editors", { method: "POST", body: { email } });
      settings.editors = r.editors;
      input("editor-email").value = "";
      renderEditors();
      if (settings.notesVisibility === "folder") loadAssignments();
      say(msg, t("admin.editorAdded"));
    } catch (err) {
      if (err?.code === "invalid_input") say(msg, t("admin.editorBad"), "error");
      else sayError(msg, err);
    }
  });
});

// ---------- trusted folders ----------

/** Folder names are shown as they are on Drive (never translated); the ID when Drive gave none. */
function renderTrusted(folders) {
  const list = $("trusted");
  list.replaceChildren();
  if (!folders.length) list.append(el("li", { class: "muted", text: t("admin.noTrusted") }));
  for (const f of folders) {
    const label = f.name || f.id;
    const btn = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "danger", text: t("admin.remove"), "aria-label": t("admin.removeNamed", { name: label }) }));
    btn.addEventListener("click", () =>
      busy(btn, async () => {
        const msg = $("msg-trusted");
        clear(msg);
        try {
          const r = await api(`/api/admin/trusted-folders/${encodeURIComponent(f.id)}`, { method: "DELETE" });
          renderTrusted(r.folders);
          say(msg, t("admin.trustedRemoved"));
        } catch (err) {
          sayError(msg, err);
        }
      }),
    );
    list.append(el("li", {}, [el("span", { class: "grow" }, [el("strong", { dir: "auto", text: label }), el("br"), el("span", { class: "muted ltr", text: f.id })]), btn]));
  }
}

async function loadTrusted() {
  try {
    renderTrusted((await api("/api/admin/trusted-folders")).folders);
  } catch (err) {
    sayError($("msg-trusted"), err);
  }
}

$("form-trusted").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-trusted");
  clear(msg);
  const folderUrl = input("trusted-folder").value.trim();
  busy(submitter(e), async () => {
    try {
      const r = await api("/api/admin/trusted-folders", { method: "POST", body: { folderUrl } });
      input("trusted-folder").value = "";
      renderTrusted(r.folders);
      say(msg, t("admin.trustedAdded"));
    } catch (err) {
      if (err?.code === "bad_link") say(msg, t("admin.notFolderLink"), "error");
      else sayError(msg, err);
    }
  });
});

// ---------- who sees notes ----------

function renderVisibility() {
  for (const r of document.querySelectorAll('input[name="visibility"]')) {
    /** @type {HTMLInputElement} */ (r).checked = /** @type {HTMLInputElement} */ (r).value === settings.notesVisibility;
  }
  input("guest-name").checked = settings.guestNameRequired;
  $("folder-assign").hidden = settings.notesVisibility !== "folder";
  // "Only the folder's editor" sits under Advanced; open it when that is the setting.
  if (settings.notesVisibility === "folder") /** @type {HTMLDetailsElement} */ ($("vis-advanced")).open = true;
  if (settings.notesVisibility === "folder") loadAssignments();
}

$("default-lang").addEventListener("change", () =>
  patch({ defaultLang: /** @type {HTMLSelectElement} */ ($("default-lang")).value }, "msg-lang", t("admin.langSaved")),
);

for (const r of document.querySelectorAll('input[name="visibility"]')) {
  r.addEventListener("change", async () => {
    const value = /** @type {HTMLInputElement} */ (r).value;
    await patch({ notesVisibility: value }, "msg-visibility", t("admin.visSaved"));
  });
}

input("guest-name").addEventListener("change", () =>
  patch(
    { guestNameRequired: input("guest-name").checked },
    "msg-guest",
    input("guest-name").checked ? t("admin.guestOn") : t("admin.guestOff"),
  ),
);

function renderAssignments(assignments) {
  const list = $("assignments");
  list.replaceChildren();
  if (!assignments.length) list.append(el("li", { class: "muted", text: t("admin.noAssignments") }));
  for (const a of assignments) {
    const btn = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "danger", text: t("admin.remove"), "aria-label": t("admin.removeAssignment", { email: a.email, folder: a.folderName }) }));
    btn.addEventListener("click", () =>
      busy(btn, async () => {
        const msg = $("msg-assign");
        clear(msg);
        try {
          const r = await api(`/api/admin/folder-editors/${encodeURIComponent(a.folderId)}/${encodeURIComponent(a.email)}`, { method: "DELETE" });
          renderAssignments(r.assignments);
        } catch (err) {
          sayError(msg, err);
        }
      }),
    );
    list.append(el("li", {}, [el("span", { class: "grow" }, [el("strong", { text: a.folderName }), el("span", { class: "muted ltr", text: ` ${a.email}` })]), btn]));
  }
  const sel = /** @type {HTMLSelectElement} */ ($("assign-editor"));
  sel.replaceChildren(el("option", { value: "", text: settings.editors.length ? t("admin.pickEditor") : t("admin.addEditorFirst") }));
  for (const email of settings.editors) sel.append(el("option", { value: email, text: email }));
}

async function loadAssignments() {
  try {
    const r = await api("/api/admin/folder-editors");
    renderAssignments(r.assignments);
  } catch (err) {
    sayError($("msg-assign"), err);
  }
}

$("form-assign").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-assign");
  clear(msg);
  const folderUrl = input("assign-folder").value.trim();
  const email = /** @type {HTMLSelectElement} */ ($("assign-editor")).value;
  if (!email) return say(msg, t("admin.pickEditorErr"), "error");
  busy(submitter(e), async () => {
    try {
      const r = await api("/api/admin/folder-editors", { method: "POST", body: { folderUrl, email } });
      input("assign-folder").value = "";
      renderAssignments(r.assignments);
      say(msg, t("admin.assigned"));
    } catch (err) {
      if (err?.code === "bad_link") say(msg, t("admin.notFolderLink"), "error");
      else sayError(msg, err);
    }
  });
});

// ---------- tags ----------

async function loadTags() {
  const list = $("tags");
  list.replaceChildren(el("li", { class: "loading", text: t("common.loading") }));
  try {
    const { tags } = await api("/api/tags");
    renderTags(tags);
  } catch (err) {
    list.replaceChildren();
    sayError($("msg-tags"), err);
  }
}

function renderTags(tags) {
  const list = $("tags");
  list.replaceChildren();
  if (!tags.length) list.append(el("li", { class: "muted", text: t("admin.noTags") }));
  for (const tag of tags) {
    const swatch = el("span", { class: `swatch c-${tag.color}`, "aria-hidden": "true" });
    const name = /** @type {HTMLInputElement} */ (el("input", { type: "text", maxlength: "40", "aria-label": t("admin.tagName") }));
    name.value = tag.name;
    name.classList.add("grow");
    const color = colorSelect(tag.color, t("admin.tagColor", { name: tag.name }));
    color.addEventListener("change", () => (swatch.className = `swatch c-${color.value}`));
    const save = /** @type {HTMLButtonElement} */ (el("button", { type: "button", text: t("common.save") }));
    const del = /** @type {HTMLButtonElement} */ (el("button", { type: "button", class: "danger", text: t("fnotes.delete") }));
    const path = `/api/tags/${encodeURIComponent(tag.id)}`;
    save.addEventListener("click", () =>
      busy(save, async () => {
        const msg = $("msg-tags");
        clear(msg);
        const n = name.value.trim();
        if (!n) return say(msg, t("admin.tagNameErr"), "error");
        try {
          await api(path, { method: "PATCH", body: { name: n, color: color.value } });
          say(msg, t("admin.tagSaved"));
        } catch (err) {
          sayError(msg, err);
        }
      }),
    );
    let armed = false;
    del.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        del.textContent = t("admin.confirmDelete");
        setTimeout(() => {
          armed = false;
          del.textContent = t("fnotes.delete");
        }, 4000);
        return;
      }
      busy(del, async () => {
        const msg = $("msg-tags");
        clear(msg);
        try {
          await api(path, { method: "DELETE" });
          say(msg, t("admin.tagDeleted"));
          await loadTags();
        } catch (err) {
          sayError(msg, err);
        }
      });
    });
    list.append(el("li", {}, [swatch, name, color, save, del]));
  }
}

{
  const s = /** @type {HTMLSelectElement} */ ($("tag-color"));
  for (const [key, name] of COLORS) s.append(el("option", { value: key, text: name }));
  s.value = "blue";
}

$("form-tag").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("msg-tags");
  clear(msg);
  const name = input("tag-name").value.trim();
  const color = /** @type {HTMLSelectElement} */ ($("tag-color")).value;
  if (!name) return say(msg, t("admin.tagNameErr"), "error");
  busy(submitter(e), async () => {
    try {
      await api("/api/tags", { method: "POST", body: { name, color } });
      input("tag-name").value = "";
      await loadTags();
      say(msg, t("admin.tagAdded"));
    } catch (err) {
      sayError(msg, err);
    }
  });
});

// ---------- transcription ----------

input("transcription").addEventListener("change", () =>
  patch(
    { transcriptionEnabled: input("transcription").checked },
    "msg-ai",
    input("transcription").checked ? t("admin.aiOn") : t("admin.aiOff"),
  ),
);

$("ai-check").addEventListener("click", () => {
  const btn = /** @type {HTMLButtonElement} */ ($("ai-check"));
  const msg = $("msg-ai");
  clear(msg);
  busy(btn, async () => {
    try {
      const r = await api("/api/admin/ai-check", { method: "POST" });
      if (r.ok) say(msg, t("admin.aiWorks"));
      else say(msg, t("admin.aiFailed", { error: r.error ?? t("admin.unknownError") }), "error");
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.testing"));
});

// ---------- auto delete ----------

input("auto-delete").addEventListener("change", () => {
  const on = input("auto-delete").checked;
  const days = Number(/** @type {HTMLSelectElement} */ ($("auto-days")).value);
  patch({ autoDeleteEnabled: on, autoDeleteDays: days }, "msg-auto", on ? t("admin.autoOn") : t("admin.autoOff"));
});
$("auto-days").addEventListener("change", () => {
  const days = Number(/** @type {HTMLSelectElement} */ ($("auto-days")).value);
  patch({ autoDeleteDays: days }, "msg-auto", t("admin.autoDays"));
});

// ---------- delete old notes ----------

const dialog = /** @type {HTMLDialogElement} */ ($("confirm-delete"));

$("delete-old").addEventListener("click", () => {
  const days = Number(/** @type {HTMLSelectElement} */ ($("delete-days")).value);
  const msg = $("msg-delete");
  clear(msg);
  busy(/** @type {HTMLButtonElement} */ ($("delete-old")), async () => {
    try {
      const { count } = await api("/api/notes/delete", { method: "POST", body: { olderThanDays: days, dryRun: true } });
      if (!count) {
        say(msg, t("admin.nothingOld"));
        return;
      }
      $("confirm-text").textContent =
        t("admin.deleteConfirmText", { n: count, period: PERIOD_TEXT[days] });
      dialog.dataset.days = String(days);
      dialog.showModal();
      $("confirm-no").focus();
    } catch (err) {
      sayError(msg, err);
    }
  });
});
$("confirm-no").addEventListener("click", () => dialog.close());
$("confirm-yes").addEventListener("click", () => {
  const days = Number(dialog.dataset.days);
  dialog.close();
  const msg = $("msg-delete");
  clear(msg);
  busy(/** @type {HTMLButtonElement} */ ($("delete-old")), async () => {
    try {
      // The server deletes a limited number per request and answers `more`
      // while some are left; repeat (at most 50 requests) and add up.
      let deleted = 0;
      let more = true;
      for (let i = 0; i < 50 && more; i++) {
        const r = await api("/api/notes/delete", { method: "POST", body: { olderThanDays: days } });
        deleted += Number(r.deleted) || 0;
        more = r.more === true;
      }
      say(
        msg,
        more
          ? t("admin.deletedSome", { n: deleted })
          : deleted
            ? t("admin.deletedAll", { n: deleted })
            : t("admin.nothingOld"),
      );
      loadUsage();
    } catch (err) {
      sayError(msg, err);
    }
  }, t("admin.deleting"));
});

// ---------- email (Gmail) ----------

const GMAIL_ERRORS = {
  cancelled: t("gmailErr.cancelled"),
  state: t("gmailErr.state"),
  expired: t("gmailErr.state"),
  forbidden: t("gmailErr.forbidden"),
  not_configured: t("gmailErr.not_configured"),
  token: t("gmailErr.token"),
  scope: t("gmailErr.scope"),
  no_refresh_token: t("gmailErr.no_refresh_token"),
  id_token: t("gmailErr.id_token"),
};

function renderGmail(g) {
  const box = $("gmail-state");
  const connect = $("gmail-connect");
  const disconnect = $("gmail-disconnect");
  if (g.redirectUri) $("gmail-redirect").replaceChildren(copyBox(g.redirectUri));
  disconnect.hidden = !g.connected;
  if (g.needsReconnect || (g.connected && g.error)) {
    box.replaceChildren(
      el("p", { class: "msg error", text: t("admin.gmailRefused") }),
    );
    connect.textContent = t("admin.gmailReconnect");
  } else if (g.connected) {
    box.replaceChildren(
      el("p", { class: "gmail-who" }, [el("span", { text: t("admin.gmailConnectedTo") }), el("strong", { class: "ltr", text: g.sender || "—" })]),
      el("p", { class: "muted", text: t("admin.gmailToday", { sent: g.sentToday ?? 0, cap: g.dailyCap ?? 400 }) }),
    );
    connect.textContent = t("admin.gmailOther");
  } else {
    box.replaceChildren(el("p", { class: "muted", text: t("admin.gmailNone") }));
    connect.textContent = t("admin.gmailConnect");
  }
}

async function loadGmail() {
  const msg = $("msg-gmail");
  try {
    renderGmail(await api("/api/admin/gmail"));
  } catch (err) {
    sayError(msg, err);
  }
  // Back from Google: /admin?gmail=connected or ?gmail_error=<reason>.
  const q = new URLSearchParams(location.search);
  if (q.get("gmail") === "connected") say(msg, t("admin.gmailDone"));
  else if (q.has("gmail_error")) {
    const reason = q.get("gmail_error") ?? "";
    say(msg, Object.hasOwn(GMAIL_ERRORS, reason) ? GMAIL_ERRORS[reason] : GMAIL_ERRORS.token, "error");
  }
  if (q.has("gmail") || q.has("gmail_error")) {
    q.delete("gmail");
    q.delete("gmail_error");
    const rest = q.toString();
    history.replaceState(null, "", location.pathname + (rest ? `?${rest}` : "") + location.hash);
    $("h-gmail").scrollIntoView({ block: "start" });
  }
}

$("gmail-connect").addEventListener("click", (e) => {
  // Mock mode: pretend Google said yes and came back.
  if (!mockMode) return;
  e.preventDefault();
  sessionStorage.setItem("dr.mock.gmail", "host@example.com");
  location.assign("/admin/?gmail=connected");
});

$("gmail-disconnect").addEventListener("click", () => {
  const btn = /** @type {HTMLButtonElement} */ ($("gmail-disconnect"));
  if (!confirm(t("admin.gmailDisconnectConfirm"))) return;
  const msg = $("msg-gmail");
  clear(msg);
  busy(btn, async () => {
    try {
      renderGmail(await api("/api/admin/gmail/disconnect", { method: "POST" }));
      say(msg, t("admin.gmailDisconnected"));
    } catch (err) {
      sayError(msg, err);
    }
  });
});

// ---------- usage ----------

async function loadUsage() {
  const box = $("usage");
  try {
    const u = await api("/api/admin/usage");
    const stat = (label, value) => el("div", { class: "stat" }, [el("b", { text: value }), el("span", { class: "muted", text: label })]);
    box.replaceChildren(
      stat(t("admin.statNotes"), String(u.notes ?? 0)),
      stat(t("admin.statAudio"), String(u.audioFiles ?? 0)),
      stat(t("admin.statAudioSize"), formatBytes(u.audioBytes)),
      ...(typeof u.d1Bytes === "number" ? [stat(t("admin.statDb"), formatBytes(u.d1Bytes))] : []),
    );
  } catch (err) {
    box.replaceChildren();
    say($("msg-usage"), errorText(err), "error");
  }
}

init();
