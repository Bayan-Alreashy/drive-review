// Dev-only fake API for ?mock=1. Answers the same paths and shapes as the Worker
// (docs/API.md) and throws ApiError like api.js. Notes persist in sessionStorage
// so the fake sign-in round trip keeps them.
//
// Handy links:
//   /?mock=1                         paste box (try any Drive link; "notshared" or an unknown id -> not_shared)
//   /f/1FolderDemoAbcdefghij         folder with videos and statuses
//   /f/1EmptyFolderAbcdefgh          empty folder
//   /f/1NotSharedFolderAbcd          not_shared error with the service account email
//   /f/1NotTrustedFolderAbc          not_trusted error: the host gets "Trust this folder" (then an empty
//                                    folder), others the host's masked email. /v/1NotTrustedVideoAbc too.
//   /v/1VideoAlphaAbcdefghij?t=12    video with notes
//   /links                           link page (host/editor; try ?mock=member for the "staff only" message)
//   /f/1FolderDemoAbcdefghij/notes   all notes, with replies (notes 1 and 4 have some)
//   /notifications                   notifications of each kind, email and phone switches
//                                    (?mock=guest: no email switch; sessionStorage "dr.mock.nopush"=1: push not configured)
//   /admin/                          settings, with the email (Gmail) block
//   The demo data follows the interface language (switch it in the account menu or on the home page).
import { ApiError } from "../api.js";
import { SERVICE_EMAIL, USERS, TAGS, FOLDERS, VIDEOS, COMPANY, initialNotes, initialNotifications, ADMIN_SETTINGS } from "./fixtures.js";
import { getLang, t } from "../i18n.js";

// Demo notes and notifications are kept per interface language (their text is in that language).
const STORE = `dr.mock.notes.${getLang()}`;
const DRIVE_ID = /^[A-Za-z0-9_-]{10,100}$/;

function mode() {
  try {
    return sessionStorage.getItem("dr.mock") || "1";
  } catch {
    return "1";
  }
}
function currentUser() {
  const m = mode();
  if (m === "anon") return null;
  if (m === "guest") {
    let name = t("mock.guestName");
    try {
      name = sessionStorage.getItem("dr.mock.guestName") || name;
    } catch {
      /* ignore */
    }
    return { id: "g_mockguest0000000000000", name, email: null, picture: null, role: "member", guest: true };
  }
  return m === "member" ? USERS.member : m === "editor" ? USERS.other : USERS.host;
}

function load() {
  try {
    const v = JSON.parse(sessionStorage.getItem(STORE) || "null");
    if (Array.isArray(v)) return v;
  } catch {
    /* fall through */
  }
  return initialNotes();
}
function save(notes) {
  try {
    sessionStorage.setItem(STORE, JSON.stringify(notes));
  } catch {
    /* ignore */
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (status, code, extra = {}) => {
  throw new ApiError(status, code, code, { error: { code, message: code, ...extra } });
};
/** Like the Worker: the service-account email (and so the sharing steps) for the host only. */
const notShared = () =>
  currentUser()?.role === "host" && !currentUser()?.guest ? fail(404, "not_shared", { serviceAccountEmail: SERVICE_EMAIL }) : fail(404, "not_shared");
/** Shared with the tool but not owned by the host or an editor, nor in a trusted folder (src/drive/trust.ts). */
const NOT_TRUSTED = /nottrusted/i;
const NOT_TRUSTED_FOLDER = "1NotTrustedFolderAbc";
/** Like the Worker: registered staff (host, editors) get the folder to trust; anyone else the host's masked email (src/drive/trust.ts). */
const isStaff = (u) => !!u && !u.guest && (u.role === "host" || u.role === "editor");
const notTrusted = (u) =>
  fail(
    403,
    "not_trusted",
    isStaff(u)
      ? { canTrust: true, trustFolder: { id: NOT_TRUSTED_FOLDER, name: "Client uploads", owner: u.role === "host" ? "client@example.com" : "c•••t@example.com" } }
      : { canTrust: false, ownerContact: "h•••t@example.com" },
  );
const isMockTrusted = (id) => readJson(TRUSTED, () => []).some((f) => f.id === id);
/** The demo folder outside the trusted sources: empty once the host trusts it. */
function untrustedFolder(id, u) {
  if (!isMockTrusted(id)) notTrusted(u);
  return { id, name: "Client uploads", driveUrl: `https://drive.google.com/drive/folders/${id}`, videos: [] };
}
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_"[b % 64]).join("").padEnd(22, "x").slice(0, 22);

/** Same rule as the Worker in "editors" mode: host and author everything, editors see/status/delete. */
function canSeeNote(n, u) {
  return !!u && (u.role === "host" || u.role === "editor" || n.author.id === u.id);
}

function decorate(n, u) {
  const own = !!u && n.author.id === u.id;
  const host = !!u && u.role === "host";
  const mod = !!u && (host || u.role === "editor");
  // Fake transcription finishing 8 s after upload.
  if (n.audio?.transcriptStatus === "pending" && Date.now() - (n._uploadedAt ?? 0) > 8000) {
    n.audio = { ...n.audio, transcriptStatus: "done", transcript: getLang() === "ar" ? "هذا نص تجريبي للملاحظة الصوتية بعد التحويل." : "Demo text of the voice note after transcription." };
  }
  const { _uploadedAt, ...rest } = n;
  void _uploadedAt;
  const replies = (rest.replies ?? []).map((r) => decorateReply(r, n, u));
  return { ...rest, replies, author: { guest: false, ...rest.author }, canEdit: own || host, canDelete: own || mod, canSetStatus: own || mod };
}

/** Same rule as replyPerms() in the Worker: edit = author or host; delete = also staff. */
function decorateReply(r, n, u) {
  const own = !!u && r.author.id === u.id;
  const host = !!u && u.role === "host";
  const mod = !!u && (host || u.role === "editor");
  return { ...r, noteId: n.id, canEdit: own || host, canDelete: own || mod };
}

/** Replies: POST /api/notes/:id/replies, PATCH and DELETE /api/replies/:id. */
function replies(p, method, opts, u) {
  if (!u) fail(401, "login_required");
  const notes = load();
  const text = () => {
    const t = typeof opts.body?.body === "string" ? opts.body.body.trim() : "";
    if (!t || t.length > 2000) fail(422, "invalid_input");
    return t;
  };
  let m = /^\/api\/notes\/([^/]+)\/replies$/.exec(p);
  if (m && method === "POST") {
    const id = decodeURIComponent(m[1]);
    const n = notes.find((x) => x.id === id);
    if (!n) {
      const parent = notes.find((x) => (x.replies ?? []).some((r) => r.id === id));
      if (parent && canSeeNote(parent, u)) fail(422, "invalid_input");
      fail(404, "not_found");
    }
    if (!canSeeNote(n, u)) fail(404, "not_found");
    const t = Math.floor(Date.now() / 1000);
    const r = { id: rid(), body: text(), author: { id: u.id, name: u.name }, createdAt: t, updatedAt: t };
    n.replies = [...(n.replies ?? []), r];
    save(notes);
    return { reply: decorateReply(r, n, u) };
  }
  m = /^\/api\/replies\/([^/]+)$/.exec(p);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const n = notes.find((x) => (x.replies ?? []).some((r) => r.id === id));
    const r = n?.replies.find((x) => x.id === id);
    if (!n || !r || !(canSeeNote(n, u) || r.author.id === u.id)) fail(404, "not_found");
    const perms = decorateReply(r, n, u);
    if (method === "PATCH") {
      if (!perms.canEdit) fail(403, "forbidden");
      r.body = text();
      r.updatedAt = Math.floor(Date.now() / 1000);
      save(notes);
      return { reply: decorateReply(r, n, u) };
    }
    if (method === "DELETE") {
      if (!perms.canDelete) fail(403, "forbidden");
      n.replies = n.replies.filter((x) => x.id !== id);
      save(notes);
      return { deleted: 1 };
    }
  }
  fail(404, "not_found");
}

function extractId(text) {
  const s = String(text).trim();
  const patterns = [/\/file\/d\/([A-Za-z0-9_-]{10,100})/, /\/folders\/([A-Za-z0-9_-]{10,100})/, /[?&]id=([A-Za-z0-9_-]{10,100})/];
  for (const re of patterns) {
    const m = re.exec(s);
    if (m) return { id: m[1], kind: re.source.includes("folders") ? "folder" : null };
  }
  if (DRIVE_ID.test(s)) return { id: s, kind: null };
  return null;
}

/**
 * @param {string} path
 * @param {{ method?: string, body?: any }} opts
 */
export async function handle(path, opts = {}) {
  const method = (opts.method || "GET").toUpperCase();
  const url = new URL(path, location.origin);
  const p = url.pathname;
  await delay(250 + Math.random() * 350);
  const u = currentUser();
  let m;

  if (p === "/api/config") {
    const shown = readJson(ADMIN, () => ({ ...ADMIN_SETTINGS })).showCompanyName !== false;
    return { companyName: COMPANY, serviceAccountEmail: u?.role === "host" ? SERVICE_EMAIL : "", transcriptionEnabled: true, setupComplete: true, guestNameRequired: true, showCompanyName: shown };
  }
  if (p === "/api/guest" && method === "POST") {
    if (u) fail(409, "already_signed_in");
    const name = String(opts.body?.name ?? "").trim();
    if (!name) fail(422, "name_required");
    sessionStorage.setItem("dr.mock.guestName", name);
    sessionStorage.setItem("dr.mock", "guest");
    return { user: currentUser() };
  }
  if (p === "/api/guest" && method === "PATCH") {
    if (!u?.guest) fail(403, "forbidden");
    sessionStorage.setItem("dr.mock.guestName", String(opts.body?.name ?? "").trim());
    return { user: currentUser() };
  }
  if (p === "/api/me") return { user: u ? { ...u, lang: flag("dr.mock.lang") || null } : null };
  if (p === "/api/me/lang" && method === "PUT") {
    if (!u) fail(401, "login_required");
    const lang = opts.body?.lang;
    if (lang !== "ar" && lang !== "en") fail(422, "invalid_input");
    sessionStorage.setItem("dr.mock.lang", lang);
    return { lang };
  }
  if (p === "/auth/logout" && method === "POST") return { ok: true };
  if (p === "/api/tags") return { tags: TAGS };

  if (p === "/api/resolve") {
    const raw = url.searchParams.get("url") || "";
    if (/notshared/i.test(raw)) notShared();
    if (NOT_TRUSTED.test(raw)) notTrusted(u);
    const got = extractId(raw);
    if (!got) fail(422, "bad_link");
    if (FOLDERS[got.id]) {
      const f = FOLDERS[got.id];
      return { kind: "folder", id: f.id, name: f.name, driveUrl: f.driveUrl };
    }
    const vid = VIDEOS.find((x) => x.id === got.id);
    if (vid) return { kind: "video", id: vid.id, name: vid.name, driveUrl: vid.driveUrl };
    notShared();
  }

  if ((m = /^\/api\/folders\/([^/]+)\/notes$/.exec(p))) {
    if (NOT_TRUSTED.test(m[1])) {
      const f = untrustedFolder(decodeURIComponent(m[1]), u);
      return { folder: { id: f.id, name: f.name, driveUrl: f.driveUrl }, videos: [], notes: [], summary: {}, truncated: false, subfolders: [], parent: null };
    }
    const f = FOLDERS[decodeURIComponent(m[1])];
    if (!f) notShared();
    const ids = new Set(f.videos.map((v) => v.id));
    const order = new Map(f.videos.map((v, i) => [v.id, i]));
    const notes = load()
      .filter((n) => ids.has(n.videoId) && canSeeNote(n, u))
      .sort((a, b) => order.get(a.videoId) - order.get(b.videoId) || a.at - b.at)
      .map((n) => decorate(n, u));
    const summary = {};
    for (const v of f.videos) summary[v.id] = { open: 0, urgent: 0, total: 0 };
    for (const n of notes) {
      const s = summary[n.videoId];
      s.total++;
      if (n.status === "open") {
        s.open++;
        if (n.tags.some((t) => t.id === "tag_urgent_000000000000")) s.urgent++;
      }
    }
    return { folder: { id: f.id, name: f.name, driveUrl: f.driveUrl }, videos: f.videos, notes, summary, truncated: false, subfolders: f.subfolders ?? [], parent: f.parent ?? null };
  }

  if ((m = /^\/api\/folders\/([^/]+)$/.exec(p))) {
    if (NOT_TRUSTED.test(m[1])) return untrustedFolder(decodeURIComponent(m[1]), u);
    const f = FOLDERS[decodeURIComponent(m[1])];
    if (!f) notShared();
    return { subfolders: [], parent: null, ...f };
  }

  if ((m = /^\/api\/videos\/([^/]+)$/.exec(p))) {
    if (NOT_TRUSTED.test(m[1])) notTrusted(u);
    const vid = VIDEOS.find((x) => x.id === decodeURIComponent(m[1]));
    if (!vid) notShared();
    return vid;
  }

  if ((m = /^\/api\/videos\/([^/]+)\/notes$/.exec(p))) {
    const videoId = decodeURIComponent(m[1]);
    const notes = load();
    if (method === "GET") {
      const tag = url.searchParams.get("tag");
      const status = url.searchParams.get("status");
      const list = notes
        .filter((n) => n.videoId === videoId && canSeeNote(n, u) && (!tag || n.tags.some((t) => t.id === tag)) && (!status || n.status === status))
        .sort((a, b) => a.at - b.at)
        .map((n) => decorate(n, u));
      save(notes);
      return { notes: list };
    }
    if (method === "POST") {
      if (!u) fail(401, "login_required");
      const b = opts.body || {};
      if (!Number.isFinite(b.at) || b.at < 0) fail(422, "invalid_input");
      if (b.kind === "text" && !(typeof b.body === "string" && b.body.trim())) fail(422, "invalid_input");
      if (typeof b.body === "string" && b.body.length > 5000) fail(422, "invalid_input");
      if (b.kind === "audio" && !b.audioKey) fail(422, "invalid_input");
      const id = rid();
      const n = {
        id,
        videoId,
        at: b.at,
        kind: b.kind,
        body: b.body ?? null,
        status: "open",
        author: { id: u.id, name: u.name, guest: !!u.guest },
        createdAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
        tags: (b.tagIds || []).map((t) => TAGS.find((x) => x.id === t)).filter(Boolean),
        audio:
          b.kind === "audio"
            ? { url: `/api/audio/${id}`, mime: "audio/mp4", duration: 5, size: 20000, transcriptStatus: "pending", transcript: null }
            : null,
        replies: [],
        _uploadedAt: Date.now(),
      };
      notes.push(n);
      save(notes);
      return { note: decorate(n, u) };
    }
  }

  if (p === "/api/notes/summary") {
    const ids = (url.searchParams.get("videoIds") || "").split(",").filter(Boolean);
    if (ids.length > 100) fail(422, "invalid_input");
    const notes = load();
    const summary = {};
    for (const id of ids) {
      const list = notes.filter((n) => n.videoId === id);
      summary[id] = {
        total: list.length,
        open: list.filter((n) => n.status === "open").length,
        urgent: list.filter((n) => n.status === "open" && n.tags.some((t) => t.id === "tag_urgent_000000000000")).length,
      };
    }
    return { summary };
  }

  if (p === "/api/notes/status" && method === "POST") {
    if (!u) fail(401, "login_required");
    const ids = new Set(opts.body?.ids || []);
    const status = opts.body?.status;
    if (!ids.size || (status !== "open" && status !== "done")) fail(422, "invalid_input");
    const notes = load();
    const mod = u.role === "host" || u.role === "editor";
    const hit = notes.filter((n) => ids.has(n.id));
    if (hit.some((n) => !mod && n.author.id !== u.id)) fail(403, "forbidden");
    for (const n of hit) {
      n.status = status;
      n.updatedAt = Math.floor(Date.now() / 1000);
    }
    save(notes);
    return { updated: hit.length };
  }

  if (p === "/api/notes/delete" && method === "POST") {
    if (!u) fail(401, "login_required");
    const ids = new Set(opts.body?.ids || []);
    const notes = load();
    const mod = u.role === "host" || u.role === "editor";
    const keep = notes.filter((n) => !(ids.has(n.id) && (mod || n.author.id === u.id)));
    save(keep);
    return { deleted: notes.length - keep.length };
  }

  if (/^\/api\/notes\/[^/]+\/replies$/.test(p) || /^\/api\/replies\/[^/]+$/.test(p)) return replies(p, method, opts, u);

  if ((m = /^\/api\/notes\/([^/]+)$/.exec(p))) {
    if (!u) fail(401, "login_required");
    const id = decodeURIComponent(m[1]);
    const notes = load();
    const i = notes.findIndex((n) => n.id === id);
    if (i < 0) fail(404, "not_found");
    const n = notes[i];
    const mod = u.role === "host" || u.role === "editor";
    const own = n.author.id === u.id;
    if (method === "DELETE") {
      if (!own && !mod) fail(403, "forbidden");
      notes.splice(i, 1);
      save(notes);
      return { deleted: 1 };
    }
    if (method === "PATCH") {
      const b = opts.body || {};
      if ((b.body !== undefined || b.at !== undefined) && !own && !mod) fail(403, "forbidden");
      if (b.status !== undefined) n.status = b.status === "done" ? "done" : "open";
      if (b.body !== undefined) n.body = b.body;
      if (b.at !== undefined) n.at = b.at;
      n.updatedAt = Math.floor(Date.now() / 1000);
      save(notes);
      return { note: decorate(n, u) };
    }
  }

  if (p === "/api/links" || /^\/api\/links\/[^/]+$/.test(p)) return links(p, method, opts, u);

  if (p.startsWith("/api/notifications") || p.startsWith("/api/notify/") || p.startsWith("/api/push/")) return notifications(p, method, opts, u);
  if (p.startsWith("/api/admin/") || p === "/api/setup/status") return admin(p, method, opts, u);

  if (p === "/api/audio" && method === "POST") {
    if (!u) fail(401, "login_required");
    return { audioKey: `audio/${rid()}.m4a`, mime: "audio/mp4", size: opts.body?.size ?? 0, duration: 5 };
  }

  fail(404, "not_found");
}

// ---------------------------------------------------------------- shared links (/links page)

const LINKS = "dr.mock.links";
/** Same texts as the Worker's per-link errors (src/links/routes.ts), in the interface language. */
const LINK_ERRORS = {
  not_video_or_folder: t("links.err.not_video_or_folder"),
  not_shared: t("links.err.not_shared"),
  no_folder: t("links.err.no_folder"),
};

function loadLinks() {
  try {
    const v = JSON.parse(sessionStorage.getItem(LINKS) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function saveLinks(list) {
  try {
    sessionStorage.setItem(LINKS, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}
const linkUrl = (kind, id, code) => `/${kind === "folder" ? "f" : "v"}/${encodeURIComponent(id)}?m=${code}`;

/** Same rules as src/links/routes.ts; any ID containing "doc" plays a PDF. */
function links(p, method, opts, u) {
  if (!u) fail(401, "login_required");
  if (u.guest || (u.role !== "host" && u.role !== "editor")) fail(403, "forbidden");
  const all = loadLinks();
  if (p === "/api/links" && method === "GET") {
    return { links: all.filter((l) => l.createdBy === u.id).sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map(({ createdBy, ...l }) => (void createdBy, l)) };
  }
  if (p === "/api/links" && method === "POST") {
    const b = opts.body || {};
    const items = b.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 20) fail(422, "invalid_input");
    if (items.some((it) => !it || !DRIVE_ID.test(it.id))) fail(422, "invalid_input");
    const note = typeof b.note === "string" ? b.note.replace(/\s+/g, " ").trim() : "";
    if (note.length > 120) fail(422, "invalid_input");
    const t = Math.floor(Date.now() / 1000);
    const results = items.map((it) => {
      const err = (code) => ({ ok: false, id: it.id, code, error: LINK_ERRORS[code] });
      let target = null;
      if (/doc/i.test(it.id)) return err("not_video_or_folder");
      if (FOLDERS[it.id]) target = { kind: "folder", id: it.id, title: FOLDERS[it.id].name };
      const vid = VIDEOS.find((x) => x.id === it.id);
      if (vid) {
        const parent = Object.values(FOLDERS).find((f) => f.videos.some((x) => x.id === vid.id));
        if (it.wholeFolder) target = parent ? { kind: "folder", id: parent.id, title: parent.name } : null;
        else target = { kind: "video", id: vid.id, title: vid.name };
        if (!target) return err("no_folder");
      }
      if (!target) return err("not_shared");
      const code = rid().slice(0, 10);
      all.push({ code, kind: target.kind, targetId: target.id, title: target.title, note: note || null, url: linkUrl(target.kind, target.id, code), createdAt: t, createdBy: u.id });
      return { ok: true, id: it.id, url: linkUrl(target.kind, target.id, code), title: target.title, kind: target.kind, code };
    });
    saveLinks(all);
    return { results };
  }
  const m = /^\/api\/links\/([^/]+)$/.exec(p);
  if (m && method === "DELETE") {
    const code = decodeURIComponent(m[1]);
    const i = all.findIndex((l) => l.code === code && (u.role === "host" || l.createdBy === u.id));
    if (i < 0) fail(404, "not_found");
    all.splice(i, 1);
    saveLinks(all);
    return { deleted: 1 };
  }
  fail(404, "not_found");
}

// ---------------------------------------------------------------- notifications (/notifications page, header bell)

const NTF = `dr.mock.ntf.${getLang()}`;
const PREFS = "dr.mock.prefs";

function readJson(key, fallback) {
  try {
    const v = JSON.parse(sessionStorage.getItem(key) || "null");
    return v ?? fallback();
  } catch {
    return fallback();
  }
}
function writeJson(key, v) {
  try {
    sessionStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* ignore */
  }
}
const flag = (key) => {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
};

/** Same shapes as src/notify/routes.ts (docs/API.md "Notifications"). */
function notifications(p, method, opts, u) {
  if (!u) fail(401, "login_required");
  const list = readJson(NTF, initialNotifications);
  const unread = () => list.filter((n) => !n.readAt).length;
  const pushAvailable = flag("dr.mock.nopush") !== "1";
  const prefs = () => {
    const st = readJson(PREFS, () => ({ emailOn: true, pushOn: true, devices: 0 }));
    return {
      emailOn: u.guest ? false : st.emailOn,
      pushOn: st.pushOn,
      emailAllowed: !u.guest,
      emailAvailable: !!flag("dr.mock.gmail"),
      pushAvailable,
      devices: st.devices,
    };
  };
  const savePrefs = (patch) => writeJson(PREFS, { ...readJson(PREFS, () => ({ emailOn: true, pushOn: true, devices: 0 })), ...patch });

  if (p === "/api/notifications" && method === "GET") return { notifications: list.slice(0, 50), unread: unread() };
  if (p === "/api/notifications/latest" && method === "GET") {
    const first = list.find((n) => !n.readAt);
    if (!first) return { title: COMPANY, body: t("push.fallback"), url: "/notifications", tag: "dr-notifications", unread: 0 };
    return { title: COMPANY, body: first.text, url: first.url, tag: `dr-${first.id}`, unread: unread() };
  }
  if (p === "/api/notifications/read" && method === "POST") {
    const b = opts.body || {};
    const t = Math.floor(Date.now() / 1000);
    let updated = 0;
    if (b.all === true) {
      for (const n of list) if (!n.readAt) ((n.readAt = t), updated++);
    } else {
      if (!Array.isArray(b.ids) || b.ids.length < 1 || b.ids.length > 100) fail(422, "invalid_input");
      const ids = new Set(b.ids);
      for (const n of list) if (ids.has(n.id) && !n.readAt) ((n.readAt = t), updated++);
    }
    writeJson(NTF, list);
    return { updated, unread: unread() };
  }
  if (p === "/api/notify/prefs" && method === "GET") return prefs();
  if (p === "/api/notify/prefs" && method === "PUT") {
    const b = opts.body || {};
    if (b.emailOn === undefined && b.pushOn === undefined) fail(422, "invalid_input");
    if (b.emailOn !== undefined && u.guest) fail(403, "forbidden");
    const patch = {};
    if (typeof b.emailOn === "boolean") patch.emailOn = b.emailOn;
    if (typeof b.pushOn === "boolean") patch.pushOn = b.pushOn;
    savePrefs(patch);
    return prefs();
  }
  if (p === "/api/push/key" && method === "GET") {
    if (!pushAvailable) fail(503, "push_not_configured");
    return { key: "BMockVapidKeyAbcdefghijklmnopqrstuvwxyz0123456789-_" };
  }
  if (p === "/api/push/subscribe") {
    const endpoint = opts.body?.endpoint;
    if (typeof endpoint !== "string" || !endpoint.startsWith("https://")) fail(422, "bad_endpoint");
    // Like the server: an endpoint is one device, posting it again (app start re-claims it) adds nothing.
    const eps = readJson(PREFS, () => ({})).eps ?? [];
    if (method === "POST") {
      if (!pushAvailable) fail(503, "push_not_configured");
      const next = eps.includes(endpoint) ? eps : [...eps, endpoint].slice(-5);
      // Like the server: only the explicit turn-on (enable: true) turns receiving on.
      savePrefs({ eps: next, devices: next.length, ...(opts.body?.enable === true ? { pushOn: true } : {}) });
      return { ok: true, devices: next.length };
    }
    if (method === "DELETE") {
      const next = eps.filter((e) => e !== endpoint);
      const deleted = next.length < eps.length ? 1 : 0;
      savePrefs({ eps: next, devices: next.length, ...(deleted && !next.length ? { pushOn: false } : {}) });
      return { deleted, devices: next.length };
    }
  }
  fail(404, "not_found");
}

// ---------------------------------------------------------------- admin page (/admin/)

const ADMIN = "dr.mock.admin";

function gmailStatus() {
  const sender = flag("dr.mock.gmail");
  return {
    connected: !!sender,
    sender: sender || null,
    connectedAt: sender ? Math.floor(Date.now() / 1000) - 3600 : null,
    error: flag("dr.mock.gmailError") === "1" ? "invalid_grant" : null,
    needsReconnect: flag("dr.mock.gmailError") === "1",
    sentToday: sender ? 7 : 0,
    dailyCap: 400,
    redirectUri: `${location.origin}/auth/callback`,
  };
}

const TRUSTED = "dr.mock.trusted";

/** Trusted folders (src/admin/routes.ts): the demo folders start trusted; any other folder link can be added. */
function trustedFolders(p, method, opts, u) {
  const list = readJson(TRUSTED, () => Object.values(FOLDERS).map((f) => ({ id: f.id, name: f.name, addedAt: 0 })));
  if (method === "POST") {
    const got = extractId(String(opts.body?.folderUrl ?? ""));
    if (!got || VIDEOS.some((v) => v.id === got.id)) fail(422, "bad_link");
    if (/notshared/i.test(got.id)) notShared();
    const name = FOLDERS[got.id]?.name ?? (got.id === NOT_TRUSTED_FOLDER ? "Client uploads" : "");
    if (!list.some((f) => f.id === got.id)) list.push({ id: got.id, name, addedAt: Math.floor(Date.now() / 1000) });
    writeJson(TRUSTED, list);
    // Like the Worker: only the host reads the list back; other staff get the folder they added.
    if (u?.role !== "host") return { folder: { id: got.id, name } };
  }
  if (method === "DELETE") {
    const id = decodeURIComponent(p.split("/").pop() || "");
    const i = list.findIndex((f) => f.id === id);
    if (i >= 0) list.splice(i, 1);
    writeJson(TRUSTED, list);
  }
  return { folders: list };
}

/** Enough of src/admin/routes.ts for the settings page to load and the Gmail block to work. */
function admin(p, method, opts, u) {
  if (!u) fail(401, "login_required");
  // "Trust this folder" on the rejection screen: any registered staff member (src/admin/routes.ts).
  if (p === "/api/admin/trusted-folders" && method === "POST" && isStaff(u)) return trustedFolders(p, method, opts, u);
  if (u.role !== "host") fail(403, "forbidden");
  if (p === "/api/setup/status") return { complete: true, redirectUri: `${location.origin}/auth/callback` };
  if (p === "/api/admin/settings") {
    const s = readJson(ADMIN, () => ({ ...ADMIN_SETTINGS }));
    if (method === "PATCH") {
      Object.assign(s, opts.body || {});
      writeJson(ADMIN, s);
    }
    return s;
  }
  if (p === "/api/admin/usage") return { notes: initialNotes().length, audioFiles: 1, audioBytes: 58000, d1Bytes: 1_400_000 };
  if (p === "/api/admin/folder-editors") return { assignments: [] };
  if (p === "/api/admin/trusted-folders" || p.startsWith("/api/admin/trusted-folders/")) return trustedFolders(p, method, opts, u);
  if (p === "/api/admin/gmail" && method === "GET") return gmailStatus();
  if (p === "/api/admin/gmail/disconnect" && method === "POST") {
    try {
      sessionStorage.removeItem("dr.mock.gmail");
      sessionStorage.removeItem("dr.mock.gmailError");
    } catch {
      /* ignore */
    }
    return gmailStatus();
  }
  fail(404, "not_found");
}
