// The watch page's video player (docs/design/DESIGN.md "Player").
// Native controls are hidden; the chrome is our own and always laid out left to right, like every
// video timeline: centre play, previous / next video at the edges (in RTL the next video is on the
// left, in LTR on the right: app.css swaps them), a timeline with the note markers and the active note, and a bottom bar
// [−5] time [+5] [volume] … [speed] [full screen]. Double-tap the left / right half on touch = −5 / +5 s;
// ← / → anywhere on the page (outside text fields) = −5 / +5 s.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { clock } from "../format.js";
import { t as tr } from "../i18n.js";

const SKIP = 5;
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
const IDLE_MS = 2500;
const DOUBLE_TAP_MS = 300;
const SNAP_PX = 12;

/** Element where ← / → belong to something else (typing, tabs, sliders, menus). */
function ownsArrows(t) {
  if (!(t instanceof Element)) return false;
  if (t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return true;
  return !!t.closest("[role='tablist'], [role='slider'], [role='menu'], [role='listbox'], .dr-audio");
}

/**
 * @param {{
 *   src: string,
 *   poster?: string | null,
 *   fallbackDuration: () => number,
 *   onMarker: (note: any) => void,
 *   onTime: (t: number) => void,
 *   note?: string | null,
 * }} o
 */
export function createPlayer(o) {
  const video = /** @type {HTMLVideoElement} */ (
    h("video", { class: "player__video", playsinline: true, "webkit-playsinline": true, preload: "metadata", poster: o.poster || null })
  );
  if (o.src) video.src = o.src;

  // --- controls
  const playBtn = h("button", { type: "button", class: "player__play" });
  const prev = h("a", { class: "player__ghost player__edge player__edge--prev", "aria-label": tr("player.prev"), title: tr("player.prev"), hidden: true }, icon("prevVideo", { size: 28 }));
  const next = h("a", { class: "player__ghost player__edge player__edge--next", "aria-label": tr("player.next"), title: tr("player.next"), hidden: true }, icon("nextVideo", { size: 28 }));

  const fill = h("div", { class: "scrub__fill" });
  const knob = h("div", { class: "scrub__knob" });
  const marks = h("div", { class: "scrub__marks", "aria-hidden": "true" });
  const scrub = h(
    "div",
    { class: "scrub", role: "slider", tabindex: "0", "aria-label": tr("player.timeline"), "aria-valuemin": "0" },
    h("div", { class: "scrub__track" }),
    fill,
    marks,
    knob,
  );

  const cur = h("b");
  const total = h("span");
  const time = h("span", { class: "player__time" }, cur, " / ", total);
  const back5 = h(
    "button",
    { type: "button", class: "player__ghost player__skip", "aria-label": tr("player.back5"), title: tr("player.back5Title"), onclick: () => skip(-SKIP) },
    icon("rewind", { size: 24 }),
    h("span", { class: "player__skip-n", "aria-hidden": "true" }, "5"),
  );
  const fwd5 = h(
    "button",
    { type: "button", class: "player__ghost player__skip", "aria-label": tr("player.fwd5"), title: tr("player.fwd5Title"), onclick: () => skip(SKIP) },
    icon("forward", { size: 24 }),
    h("span", { class: "player__skip-n", "aria-hidden": "true" }, "5"),
  );
  const volBtn = h("button", { type: "button", class: "player__ghost player__ctl" });
  const speedBtn = h("button", { type: "button", class: "player__speed" });
  const fsBtn = h("button", { type: "button", class: "player__ghost player__ctl" });

  const flashBack = h("div", { class: "player__flash player__flash--back", "aria-hidden": "true" }, "−5");
  const flashFwd = h("div", { class: "player__flash player__flash--fwd", "aria-hidden": "true" }, "+5");
  const overlay = h("div", { class: "player__overlay", hidden: true });

  const chrome = h(
    "div",
    { class: "player__chrome" },
    h("div", { class: "player__top" }),
    h("div", { class: "player__mid" }, prev, playBtn, next),
    h(
      "div",
      { class: "player__bot" },
      scrub,
      h("div", { class: "player__bar" }, h("div", { class: "player__tools" }, back5, time, fwd5, volBtn), h("div", { class: "player__tools" }, speedBtn, fsBtn)),
    ),
  );
  const el = h(
    "section",
    { class: "player", "aria-label": tr("player.label") },
    video,
    h("div", { class: "player__shade" }),
    chrome,
    flashBack,
    flashFwd,
    o.note ? h("p", { class: "player__note" }, o.note) : null,
    overlay,
  );

  // --- state
  /** @type {{ note: any, pct: number, el: HTMLElement }[]} */
  let markers = [];
  /** @type {string | null} */
  let activeId = null;
  let speedIx = 0;
  let idleTimer = 0;
  let raf = 0;
  /** Mock mode / not loaded yet: the position we were asked to show. */
  let shownTime = 0;

  const duration = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : o.fallbackDuration() || 0);
  const getTime = () => {
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    return video.readyState > 0 ? t : t || shownTime;
  };

  function draw() {
    const d = duration();
    const t = Math.min(getTime(), d || Infinity);
    const p = d > 0 ? Math.min(1, Math.max(0, t / d)) : 0;
    scrub.style.setProperty("--p", String(p));
    cur.textContent = clock(t);
    total.textContent = d > 0 ? clock(d) : "–:––";
    scrub.setAttribute("aria-valuemax", String(Math.round(d)));
    scrub.setAttribute("aria-valuenow", String(Math.round(t)));
    scrub.setAttribute("aria-valuetext", tr("player.valueText", { time: clock(t), total: d > 0 ? clock(d) : tr("common.unknownInitial") }));
    // The active point: the note at the playhead, else the one last chosen.
    const now = markers.find((m) => t >= m.note.at - 0.25 && t < m.note.at + 2);
    const on = now ? now.note.id : activeId;
    for (const m of markers) m.el.classList.toggle("is-on", m.note.id === on);
  }
  function tick() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      draw();
      o.onTime(getTime());
    });
  }

  function drawPlay() {
    const playing = !video.paused && !video.ended;
    playBtn.replaceChildren(icon(playing ? "pause" : "play", { size: 26 }));
    playBtn.setAttribute("aria-label", playing ? tr("player.pause") : tr("player.play"));
    playBtn.title = playing ? tr("player.pause") : tr("player.play");
    el.classList.toggle("is-playing", playing);
    if (!playing) setIdle(false);
    else armIdle();
  }
  function drawVolume() {
    volBtn.replaceChildren(icon(video.muted ? "muted" : "volume", { size: 22 }));
    volBtn.setAttribute("aria-label", video.muted ? tr("player.unmute") : tr("player.mute"));
    volBtn.title = video.muted ? tr("player.unmute") : tr("player.mute");
  }
  function drawSpeed() {
    const v = SPEEDS[speedIx];
    speedBtn.textContent = `${v}×`;
    speedBtn.setAttribute("aria-label", tr("player.speedLabel", { v }));
    speedBtn.title = tr("player.speed");
  }
  function inFullscreen() {
    return document.fullscreenElement === el;
  }
  function drawFullscreen() {
    const on = inFullscreen();
    fsBtn.replaceChildren(icon(on ? "exitFullscreen" : "fullscreen", { size: 20 }));
    fsBtn.setAttribute("aria-label", on ? tr("player.exitFullscreen") : tr("player.fullscreen"));
    fsBtn.title = on ? tr("player.exitFullscreen") : tr("player.fullscreen");
  }

  // --- actions
  function seek(t) {
    const d = duration();
    let target = Math.max(0, t);
    if (d > 0) target = Math.min(target, d);
    shownTime = target;
    try {
      video.currentTime = target;
    } catch {
      /* not seekable yet */
    }
    draw();
    o.onTime(target);
  }
  function skip(d) {
    seek(getTime() + d);
    poke();
  }
  function togglePlay() {
    if (!video.getAttribute("src")) return; // mock mode: nothing to play
    if (video.paused || video.ended) video.play().catch(() => {});
    else video.pause();
  }
  playBtn.addEventListener("click", togglePlay);
  volBtn.addEventListener("click", () => {
    video.muted = !video.muted;
  });
  speedBtn.addEventListener("click", () => {
    speedIx = (speedIx + 1) % SPEEDS.length;
    video.playbackRate = SPEEDS[speedIx];
    drawSpeed();
  });
  fsBtn.addEventListener("click", () => {
    if (inFullscreen()) {
      document.exitFullscreen?.().catch(() => {});
      return;
    }
    if (document.fullscreenEnabled && el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
      return;
    }
    // iPhone Safari: only the video element itself can go full screen (with its own controls).
    const v = /** @type {any} */ (video);
    if (typeof v.webkitEnterFullscreen === "function") v.webkitEnterFullscreen();
  });

  // --- chrome hides while playing; any touch, move or key shows it again
  function setIdle(on) {
    el.classList.toggle("is-idle", on);
    if (!on) clearTimeout(idleTimer);
  }
  function armIdle() {
    clearTimeout(idleTimer);
    if (video.paused || el.contains(document.activeElement)) return;
    idleTimer = window.setTimeout(() => setIdle(true), IDLE_MS);
  }
  function poke() {
    setIdle(false);
    armIdle();
  }
  el.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse") poke();
  });
  el.addEventListener("focusin", () => setIdle(false));
  el.addEventListener("focusout", () => armIdle());

  // --- taps on the picture: mouse click = play / pause; touch tap = show / hide the chrome,
  // touch double tap on a half = −5 / +5 s.
  let pointerType = "mouse";
  let lastTap = 0;
  let lastSide = 0;
  el.addEventListener("pointerdown", (e) => (pointerType = e.pointerType || "mouse"), true);
  function flash(side) {
    const f = side < 0 ? flashBack : flashFwd;
    f.classList.add("is-on");
    requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove("is-on")));
  }
  function onSurface(e) {
    if (e.target instanceof Element && e.target.closest("button, a, .scrub, .player__overlay")) return;
    if (pointerType !== "touch" && pointerType !== "pen") {
      togglePlay();
      poke();
      return;
    }
    const r = el.getBoundingClientRect();
    const side = e.clientX < r.left + r.width / 2 ? -1 : 1;
    const now = performance.now();
    if (now - lastTap < DOUBLE_TAP_MS && side === lastSide) {
      lastTap = 0;
      skip(side * SKIP);
      flash(side);
      return;
    }
    lastTap = now;
    lastSide = side;
    if (el.classList.contains("is-idle")) poke();
    else if (!video.paused) setIdle(true);
  }
  chrome.addEventListener("click", onSurface);
  el.addEventListener("dblclick", (e) => {
    if (pointerType !== "mouse" || (e.target instanceof Element && e.target.closest("button, a, .scrub"))) return;
    fsBtn.click();
  });

  // --- timeline: drag to seek; a tap close to a marker opens that note
  let drag = null;
  const pctAt = (x) => {
    const r = scrub.getBoundingClientRect();
    return r.width ? Math.min(1, Math.max(0, (x - r.left) / r.width)) : 0;
  };
  scrub.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, moved: false, wasPlaying: !video.paused };
    scrub.setPointerCapture?.(e.pointerId);
    scrub.classList.add("is-dragging");
    seek(pctAt(e.clientX) * duration());
    poke();
  });
  scrub.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x) > 4) drag.moved = true;
    seek(pctAt(e.clientX) * duration());
  });
  const endDrag = (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    scrub.classList.remove("is-dragging");
    if (d.moved || e.type === "pointercancel") return;
    const r = scrub.getBoundingClientRect();
    let best = null;
    for (const m of markers) {
      const dx = Math.abs(r.left + m.pct * r.width - e.clientX);
      if (dx <= SNAP_PX && (!best || dx < best.dx)) best = { m, dx };
    }
    if (best) o.onMarker(best.m.note);
  };
  scrub.addEventListener("pointerup", endDrag);
  scrub.addEventListener("pointercancel", endDrag);
  scrub.addEventListener("keydown", (e) => {
    const d = duration();
    const step = { ArrowRight: SKIP, ArrowUp: SKIP, ArrowLeft: -SKIP, ArrowDown: -SKIP, PageUp: d / 10, PageDown: -d / 10 }[e.key];
    if (step !== undefined) seek(getTime() + step);
    else if (e.key === "Home") seek(0);
    else if (e.key === "End") seek(d);
    else return;
    e.preventDefault();
  });

  // --- ← / → on the page
  const onKey = (e) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (ownsArrows(e.target) || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    skip(e.key === "ArrowRight" ? SKIP : -SKIP);
  };
  document.addEventListener("keydown", onKey);

  // --- media events
  for (const ev of ["timeupdate", "seeked", "loadedmetadata", "durationchange"]) video.addEventListener(ev, tick);
  for (const ev of ["play", "pause", "ended"]) video.addEventListener(ev, drawPlay);
  video.addEventListener("volumechange", drawVolume);
  video.addEventListener("ratechange", () => {
    const i = SPEEDS.indexOf(video.playbackRate);
    if (i >= 0) speedIx = i;
    drawSpeed();
  });
  document.addEventListener("fullscreenchange", drawFullscreen);

  drawPlay();
  drawVolume();
  drawSpeed();
  drawFullscreen();
  draw();

  return {
    el,
    video,
    getTime,
    duration,
    seek,
    /** Error / notice over the picture (null hides it). @param {Node[] | null} nodes */
    showOverlay(nodes) {
      overlay.hidden = !nodes;
      if (nodes) mount(overlay, nodes);
    },
    /** @param {{ prev: string | null, next: string | null }} nav hrefs */
    setNav(nav) {
      prev.hidden = !nav.prev;
      next.hidden = !nav.next;
      if (nav.prev) prev.setAttribute("href", nav.prev);
      if (nav.next) next.setAttribute("href", nav.next);
    },
    /** @param {any[]} notes sorted by time */
    setNotes(notes) {
      const d = duration() > 0 ? duration() : Math.max(1, ...notes.map((n) => n.at + 1));
      markers = notes.map((note) => {
        const pct = Math.min(1, Math.max(0, note.at / d));
        const m = h("span", { class: `scrub__mk${note.status === "done" ? " is-done" : ""}` });
        // Position with CSSOM (the CSP forbids style attributes, not style properties).
        m.style.setProperty("--pos", `${pct * 100}%`);
        return { note, pct, el: m };
      });
      mount(marks, markers.map((m) => m.el));
      draw();
    },
    /** The note last chosen (shown when no note is at the playhead). @param {string | null} id */
    highlight(id) {
      activeId = id;
      draw();
    },
    /** Re-read the position (mock mode has no media events). */
    refresh: draw,
    destroy() {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("fullscreenchange", drawFullscreen);
      clearTimeout(idleTimer);
      cancelAnimationFrame(raf);
      if (inFullscreen()) document.exitFullscreen?.().catch(() => {});
      video.pause();
      video.removeAttribute("src");
      video.load(); // stop downloading the stream
    },
  };
}
