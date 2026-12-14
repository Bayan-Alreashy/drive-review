// "/v/<videoId>?t=<sec>" — top area (player, crumb, title), progress, compose box, notes.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { t as tr } from "../i18n.js";
import { call, streamUrl, thumbnailUrl, mockMode, goToLogin } from "../net.js";
import { remember } from "../history.js";
import { clock, countNotes, formatRelative, toDate, URGENT_TAG_ID } from "../format.js";
import { getUser, refreshUser, onUserChange } from "../session.js";
import { loadingState, errorState, driveLink, toast, toastError } from "../ui/feedback.js";
import { createPlayer } from "./watch-player.js";
import { personAvatar } from "../ui/people.js";
import { createNotesPanel } from "./watch-notes.js";
import { createCompose } from "./watch-compose.js";
import { shareLinkButton } from "../ui/share-link.js";
import { shareUrl } from "../share-url.js";
import { parseNav, neighbors, sortVideos, navKey, isDriveIdLike, DEFAULT_SORT } from "../note-filters.js";

const POLL_MS = 4000;
const POLL_MAX_MS = 120000;

/** Audio module (C) is loaded lazily; the page works without it. */
let audioModule = null;
function loadAudio() {
  audioModule ??= import("/js/audio/player.js").catch((e) => {
    console.warn("audio module unavailable", e);
    return null;
  });
  return audioModule;
}

const byTime = (a, b) => a.at - b.at || String(a.createdAt).localeCompare(String(b.createdAt));

/** The list the folder page saved for this folder, or null. */
function readNav(folderId) {
  try {
    return parseNav(sessionStorage.getItem(navKey(folderId)));
  } catch {
    return null;
  }
}

/** @param {HTMLElement} root @param {{ params: string[], query: URLSearchParams, state: any, signal: AbortSignal }} ctx */
export async function renderWatch(root, ctx) {
  const [videoId] = ctx.params;
  const enc = encodeURIComponent(videoId);
  const tParam = Number.parseFloat(ctx.query.get("t") ?? "");
  // ?f=<folderId>: opened from a folder; arrows follow the list that folder page showed.
  const fParam = ctx.query.get("f");
  const navFolder = isDriveIdLike(fParam) ? fParam : null;
  const nav = navFolder ? readNav(navFolder) : null;
  const stateFolder = ctx.state?.folder && typeof ctx.state.folder.id === "string" ? ctx.state.folder : null;
  const fromFolder = navFolder
    ? { id: navFolder, name: nav?.name || (stateFolder?.id === navFolder ? stateFolder.name : "") }
    : stateFolder;

  const page = h("div", { class: "page page--watch" });
  root.appendChild(page);
  const disposers = [];
  let audioMod = null;
  const cleanup = () => disposers.splice(0).forEach((fn) => fn());

  // Crumb on the top area: the folder (with "video 1 of 5" once the list is known), else home.
  const crumbName = h("span", null, fromFolder?.name || tr("fnotes.back"));
  const crumbPos = h("span", { class: "crumb__pos" });
  const back = fromFolder
    ? h(
        "a",
        { href: `/f/${encodeURIComponent(fromFolder.id)}${nav?.query ? `?${nav.query}` : ""}`, class: "crumb", id: "crumb-folder" },
        icon("folder", { size: 15 }),
        crumbName,
        crumbPos,
      )
    : h("a", { href: "/", class: "crumb" }, icon("back", { size: 15 }), h("span", null, tr("nav.home")));

  /** Previous / next video links, applied to the player once it exists. */
  let navHrefs = { prev: null, next: null };
  /** @type {((nav: { prev: string | null, next: string | null }) => void) | null} */
  let applyNav = null;

  /** Arrows: the saved list, else the folder listing in name order. None if this video is not in it. */
  async function loadNav() {
    if (!navFolder) return;
    let ids = nav?.ids ?? null;
    if (!ids) {
      try {
        const f = await call(`/api/folders/${encodeURIComponent(navFolder)}`, { signal: ctx.signal });
        if (ctx.signal.aborted) return;
        ids = sortVideos(Array.isArray(f?.videos) ? f.videos : [], DEFAULT_SORT, new Map()).map((v) => v.id);
        try {
          sessionStorage.setItem(navKey(navFolder), JSON.stringify({ ids, query: "", name: typeof f?.name === "string" ? f.name : "" }));
        } catch {
          /* storage blocked: the next step fetches again */
        }
        if (!fromFolder?.name && typeof f?.name === "string") crumbName.textContent = f.name;
      } catch {
        return; // no arrows; the page works without them
      }
    }
    const pos = neighbors(ids, videoId);
    if (!pos) return;
    const href = (id) => (id ? `/v/${encodeURIComponent(id)}?f=${encodeURIComponent(navFolder)}` : null);
    navHrefs = { prev: href(pos.prev), next: href(pos.next) };
    crumbPos.textContent = tr("watch.position", { index: pos.index, total: pos.total });
    applyNav?.(navHrefs);
  }

  async function loadMeta() {
    mount(page, h("div", { class: "band" }, back), loadingState(tr("watch.loading")));
    try {
      // ?f lets the server confirm the video is in that folder when Drive hides its parents (link sharing).
      const fq = navFolder ? `?f=${encodeURIComponent(navFolder)}` : "";
      const [meta, mod] = await Promise.all([call(`/api/videos/${enc}${fq}`, { signal: ctx.signal }), loadAudio()]);
      audioMod = mod;
      if (ctx.signal.aborted) return;
      remember("video", meta.id, meta.name);
      document.title = tr("app.titleWith", { name: meta.name });
      build(meta);
    } catch (e) {
      if (ctx.signal.aborted) return;
      mount(page, h("div", { class: "band" }, back), errorState(e, { retry: loadMeta, driveUrl: `https://drive.google.com/file/d/${enc}/view` }));
    }
  }

  /** @param {any} meta Video */
  function build(meta) {
    /** @type {any[]} */
    let notes = [];
    let pollStart = 0;
    let pollTimer = 0;

    // --- player
    const src = streamUrl(videoId);
    const player = createPlayer({
      src,
      poster: meta.hasThumbnail ? thumbnailUrl(videoId) : null,
      fallbackDuration: () => meta.durationSec ?? 0,
      note: src ? null : tr("watch.mockVideo"),
      onMarker: (n) => {
        seek(n.at);
        player.highlight(n.id);
        notesPanel.highlight(n.id);
      },
      onTime: (t) => {
        notesPanel.setTime(t);
        compose.setTime(t);
      },
    });
    const video = player.video;
    applyNav = (n) => player.setNav(n);
    player.setNav(navHrefs);
    video.addEventListener("error", () => {
      if (!video.getAttribute("src")) return;
      player.showOverlay([
        icon("alert", { size: 28 }),
        h("p", null, tr("watch.cantPlay")),
        driveLink(meta.driveUrl, { cls: "btn btn--secondary btn--sm" }),
      ]);
    });

    const duration = () => player.duration();
    const getTime = () => player.getTime();
    const seek = (t) => {
      player.seek(t);
      const r = player.el.getBoundingClientRect();
      const headerH = document.getElementById("app-header")?.getBoundingClientRect().height ?? 0;
      if (r.bottom < headerH + 60 || r.top > innerHeight) {
        player.el.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      }
    };

    // --- title block on the top area
    const durationPill = h("span", { class: "pill mono", hidden: !Number.isFinite(meta.durationSec) }, Number.isFinite(meta.durationSec) ? clock(meta.durationSec) : "");
    const urgentPill = h("span", { class: "pill pill--warm", hidden: true });
    const head = h(
      "div",
      { class: "watch-head" },
      back,
      h("h1", { class: "watch-head__title", dir: "auto" }, meta.name),
      h(
        "div",
        { class: "watch-head__chips" },
        durationPill,
        urgentPill,
        h(
          "span",
          { class: "watch-head__links" },
          shareLinkButton(() => shareUrl("video", meta.id, location.origin), () => meta.name, { cls: "drive-link" }),
          driveLink(meta.driveUrl, { cls: "drive-link" }),
        ),
      ),
    );
    video.addEventListener("loadedmetadata", () => {
      if (!Number.isFinite(meta.durationSec) && duration() > 0) {
        durationPill.textContent = clock(duration());
        durationPill.hidden = false;
      }
    });

    // --- progress: done / total, last note, who wrote
    const ring = h("div", { class: "ring", "aria-hidden": "true" }, h("span"));
    const progTitle = h("p", { class: "progress-card__title" });
    const progSub = h("p", { class: "progress-card__sub" });
    const people = h("div", { class: "avatars" });
    const progress = h(
      "section",
      { class: "progress-card", "aria-label": tr("watch.progress"), hidden: true },
      ring,
      h("div", { class: "progress-card__text" }, progTitle, progSub),
      people,
    );
    function drawProgress() {
      const total = notes.length;
      progress.hidden = total === 0;
      const open = notes.filter((n) => n.status === "open");
      const urgent = open.filter((n) => n.tags?.some((t) => t.id === URGENT_TAG_ID)).length;
      urgentPill.hidden = urgent === 0;
      mount(urgentPill, icon("flag", { size: 13 }), tr("folder.statusUrgent", { n: urgent }));
      if (!total) return;
      const done = total - open.length;
      ring.style.setProperty("--p", String(done / total));
      /** @type {HTMLElement} */ (ring.firstElementChild).textContent = `${done}/${total}`;
      progTitle.textContent = doneText(done, total);
      const last = notes.reduce((a, n) => (toDate(n.createdAt) > toDate(a.createdAt) ? n : a), notes[0]);
      const ago = formatRelative(last.createdAt);
      progSub.textContent = ago ? tr("watch.lastNote", { ago }) : "";
      const authors = [];
      for (const n of notes) if (n.author && !authors.some((a) => (a.id || a.name) === (n.author.id || n.author.name))) authors.push(n.author);
      const shown = authors.slice(0, 3);
      people.setAttribute("aria-label", tr("watch.writtenBy", { names: authors.map((a) => a.name || "—").join(tr("list.sep")) }));
      people.setAttribute("role", "img");
      mount(people, shown.map((a) => personAvatar(a)), authors.length > 3 ? h("span", { class: "av av--b", "aria-hidden": "true" }, `+${authors.length - 3}`) : null);
    }

    // --- notes
    const audioCache = new Map();
    const notesPanel = createNotesPanel({
      onSeek: (n) => {
        seek(n.at);
        player.highlight(n.id);
        notesPanel.highlight(n.id, false);
      },
      onToggleStatus: async (n) => {
        if (!(await requireUser())) return;
        const next = n.status === "done" ? "open" : "done";
        replaceNote({ ...n, status: next });
        try {
          const r = await call(`/api/notes/${encodeURIComponent(n.id)}`, { method: "PATCH", body: { status: next } });
          replaceNote(r.note);
        } catch (e) {
          replaceNote(n);
          toastError(e);
        }
      },
      onEdit: async (n, body) => {
        try {
          const r = await call(`/api/notes/${encodeURIComponent(n.id)}`, { method: "PATCH", body: { body } });
          replaceNote(r.note);
          toast(tr("watch.editSaved"), { kind: "ok" });
          return true;
        } catch (e) {
          toastError(e);
          return false;
        }
      },
      onDelete: async (n) => {
        try {
          await call(`/api/notes/${encodeURIComponent(n.id)}`, { method: "DELETE" });
          setNotes(notes.filter((x) => x.id !== n.id));
          toast(tr("watch.noteDeleted"), { kind: "ok" });
        } catch (e) {
          toastError(e);
        }
      },
      onDeleteMany: async (ids) => {
        try {
          const r = await call("/api/notes/delete", { method: "POST", body: { ids } });
          const n = Number(r?.deleted ?? 0);
          toast(tr("watch.deletedN", { count: countNotes(n) }), { kind: "ok" });
          if (n < ids.length) await loadNotes(true);
          else setNotes(notes.filter((x) => !ids.includes(x.id)));
          return true;
        } catch (e) {
          toastError(e);
          return false;
        }
      },
      onRefresh: () => loadNotes(true),
      onReplyChange: (n) => replaceNote(n),
      renderAudio: (n) => {
        const a = n.audio;
        const key = `${n.id}|${a.url}|${a.transcriptStatus}|${a.transcript ?? ""}`;
        let el = audioCache.get(key);
        if (!el) {
          el = audioPlayer(audioMod, a);
          for (const k of audioCache.keys()) if (k.startsWith(`${n.id}|`)) audioCache.delete(k);
          audioCache.set(key, el);
        }
        return el;
      },
    });
    const notesBox = h("div", { class: "notes-box" }, notesPanel.el);

    // --- compose
    const compose = createCompose({
      videoId,
      getTime,
      getDuration: duration,
      pause: () => video.pause(),
      seek,
      loadAudio,
      upload: async (blob, dur, mime) => {
        const mod = await loadAudio();
        if (!mockMode && mod?.uploadRecording) return mod.uploadRecording(blob, dur, mime);
        return call("/api/audio", {
          method: "POST",
          body: blob,
          headers: { "Content-Type": (mime || blob.type).split(";")[0], "X-Audio-Duration": Number(dur).toFixed(2) },
        });
      },
      submit: async (p) => {
        const body = { at: Math.round(p.at * 100) / 100, kind: p.kind, tagIds: p.tagIds };
        if (p.kind === "text") body.body = p.body;
        else {
          body.audioKey = p.audioKey;
          if (p.body) body.body = p.body;
        }
        const r = await call(`/api/videos/${enc}/notes`, { method: "POST", body });
        setNotes([...notes.filter((x) => x.id !== r.note.id), r.note]);
        player.highlight(r.note.id);
        notesPanel.highlight(r.note.id);
        if (r.note.kind === "audio") startPolling();
      },
    });

    const layout = h(
      "div",
      { class: "watch" },
      h("div", { class: "watch__top" }, player.el, head),
      h("div", { class: "watch__main" }, progress, compose.el),
      h("aside", { class: "watch__side", "aria-labelledby": "notes-title" }, notesBox),
    );
    mount(page, layout);

    // --- data
    /**
     * @param {any[]} list
     * @param {boolean} [background] true for the transcript poll: then the list is not redrawn while a
     *   note or reply box is open (the person is typing). Changes the person made themselves (a reply
     *   deleted or edited, a note added or removed) always show at once; open boxes keep their text.
     */
    function setNotes(list, background = false) {
      notes = [...list].sort(byTime);
      player.setNotes(notes);
      drawProgress();
      notesPanel.setNotes(notes, { quiet: background && notesPanel.isEditing() });
      schedulePoll();
    }
    function replaceNote(n) {
      setNotes(notes.map((x) => (x.id === n.id ? n : x)));
    }

    let notesLoaded = false;
    async function loadNotes(manual = false) {
      if (!notesLoaded) mount(notesBox, loadingState(tr("fnotes.loading")));
      try {
        const r = await call(`/api/videos/${enc}/notes`, { signal: ctx.signal });
        if (ctx.signal.aborted) return;
        if (!notesLoaded) mount(notesBox, notesPanel.el);
        notesLoaded = true;
        setNotes(Array.isArray(r?.notes) ? r.notes : []);
        if (manual) toast(tr("watch.refreshed"));
      } catch (e) {
        if (ctx.signal.aborted) return;
        if (!notesLoaded) mount(notesBox, errorState(e, { compact: true, retry: () => loadNotes() }));
        else if (manual) toastError(e);
      }
    }
    async function loadTags() {
      try {
        const r = await call("/api/tags", { signal: ctx.signal });
        const tags = Array.isArray(r?.tags) ? r.tags : [];
        notesPanel.setTags(tags);
        compose.setTags(tags);
      } catch {
        /* tags are optional for reading and writing */
      }
    }

    async function requireUser() {
      if (getUser() || (await refreshUser())) return true;
      goToLogin(`/v/${enc}?t=${Math.floor(getTime())}`);
      return false;
    }

    // --- transcript polling: while any note's transcript is pending, refetch every 4 s for up to 2 min.
    function startPolling() {
      pollStart = Date.now();
      schedulePoll();
    }
    function hasPending() {
      return notes.some((n) => n.kind === "audio" && n.audio?.transcriptStatus === "pending");
    }
    function schedulePoll() {
      if (pollTimer || !hasPending() || ctx.signal.aborted) return;
      if (!pollStart) pollStart = Date.now();
      if (Date.now() - pollStart > POLL_MAX_MS) return;
      pollTimer = window.setTimeout(async () => {
        pollTimer = 0;
        if (document.hidden) return; // resumed by visibilitychange
        try {
          const r = await call(`/api/videos/${enc}/notes`, { signal: ctx.signal });
          if (!ctx.signal.aborted && Array.isArray(r?.notes)) setNotes(r.notes, true);
        } catch {
          schedulePoll();
        }
      }, POLL_MS);
    }
    const onVisible = () => {
      if (!document.hidden) schedulePoll();
    };
    document.addEventListener("visibilitychange", onVisible);
    disposers.push(() => {
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(pollTimer);
    });

    // --- video events
    const startAt = Number.isFinite(tParam) && tParam > 0 ? tParam : compose.restoredAfterLogin() ? compose.draftAt() : null;
    video.addEventListener("loadedmetadata", () => {
      if (startAt !== null && startAt !== undefined && video.currentTime < 0.1) player.seek(Math.min(startAt, duration() || startAt));
      player.setNotes(notes);
    });
    // Mock mode: no media, but keep the position so markers and compose behave.
    if (!src && startAt) queueMicrotask(() => player.seek(startAt));

    // Permissions (canEdit/canDelete) depend on who is signed in.
    const offUser = onUserChange(() => loadNotes());
    disposers.push(() => offUser());
    disposers.push(() => {
      applyNav = null;
      player.destroy();
    });

    player.setNotes([]);
    loadNotes();
    loadTags();
    if (compose.restoredAfterLogin()) queueMicrotask(() => compose.el.scrollIntoView({ block: "center" }));
  }

  loadMeta();
  loadNav();
  return cleanup;
}

/** "2 of 6 done", with Arabic number agreement ("watch.doneOf" plural forms). */
function doneText(done, total) {
  if (done === total) return total === 1 ? tr("watch.doneOnly") : tr("watch.doneAll", { total });
  if (done === 0) return tr("watch.doneNone", { total });
  return tr("watch.doneOf", { n: done, total });
}

/** The voice-note player (/js/audio/player.js), or a plain <audio> fallback if it failed to load. */
function audioPlayer(mod, a) {
  if (mod?.createAudioPlayer) {
    try {
      return mod.createAudioPlayer(a);
    } catch (e) {
      console.error(e);
    }
  }
  const audio = h("audio", { controls: true, preload: "none", src: typeof a.url === "string" && a.url.startsWith("/api/audio/") ? a.url : "", class: "audio-fallback" });
  const transcript =
    a.transcriptStatus === "done" && a.transcript
      ? h("p", { class: "audio-fallback__transcript", dir: "auto" }, a.transcript)
      : h("p", { class: "muted" }, a.transcriptStatus === "pending" ? tr("audio.transcribing") : tr("audio.noTranscript"));
  return h("div", { class: "audio-fallback-wrap" }, audio, transcript);
}
