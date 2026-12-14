// Voice notes UI: audio player, recorder and upload helper.
// Contract: docs/API.md, "Audio". No inline styles or scripts (CSP); all text
// goes through textContent. Styles: /css/audio.css (loaded automatically).
//
// Direction: the page is RTL, but the transport row (−5, play, +5, progress
// bar, time) is laid out left-to-right, like the browser's own video controls
// and per Material's bidirectionality guidance (media timelines follow the
// direction of the tape, not of the text). So the bar fills from left to
// right, −5 sits on the left, +5 on the right, and ArrowRight moves forward.

import { api } from "/js/api.js";
import { t as tr } from "/js/i18n.js";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const SPEED_KEY = "dr.audioSpeed";
const SKIP = 5;
const SVG_NS = "http://www.w3.org/2000/svg";

/** Audio is only ever served from this app's own endpoint. */
function safeAudioUrl(url) {
  return typeof url === "string" && url.startsWith("/api/audio/") ? url : "";
}

// ---------------------------------------------------------------- helpers

(function loadStyles() {
  if (typeof document === "undefined") return;
  if (document.querySelector('link[data-dr-audio-css]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/css/audio.css";
  link.setAttribute("data-dr-audio-css", "");
  document.head.appendChild(link);
})();

/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Small inline SVG icon built with DOM calls (no innerHTML). */
function icon(d) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 256 256");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "dr-audio__icon");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.appendChild(path);
  return svg;
}

// Phosphor Icons, fill weight (MIT; see /js/ICONS-LICENSE.txt). viewBox 0 0 256 256.
const ICON = {
  play: "M240,128a15.74,15.74,0,0,1-7.6,13.51L88.32,229.65a16,16,0,0,1-16.2.3A15.86,15.86,0,0,1,64,216.13V39.87a15.86,15.86,0,0,1,8.12-13.82,16,16,0,0,1,16.2.3L232.4,114.49A15.74,15.74,0,0,1,240,128Z",
  pause: "M216,48V208a16,16,0,0,1-16,16H160a16,16,0,0,1-16-16V48a16,16,0,0,1,16-16h40A16,16,0,0,1,216,48ZM96,32H56A16,16,0,0,0,40,48V208a16,16,0,0,0,16,16H96a16,16,0,0,0,16-16V48A16,16,0,0,0,96,32Z",
  mic: "M80,128V64a48,48,0,0,1,96,0v64a48,48,0,0,1-96,0Zm128,0a8,8,0,0,0-16,0,64,64,0,0,1-128,0,8,8,0,0,0-16,0,80.11,80.11,0,0,0,72,79.6V240a8,8,0,0,0,16,0V207.6A80.11,80.11,0,0,0,208,128Z",
  stop: "M216,56V200a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V56A16,16,0,0,1,56,40H200A16,16,0,0,1,216,56Z",
  close: "M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm37.66,130.34a8,8,0,0,1-11.32,11.32L128,139.31l-26.34,26.35a8,8,0,0,1-11.32-11.32L116.69,128,90.34,101.66a8,8,0,0,1,11.32-11.32L128,116.69l26.34-26.35a8,8,0,0,1,11.32,11.32L139.31,128Z",
  download: "M224,144v64a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V144a8,8,0,0,1,16,0v56H208V144a8,8,0,0,1,16,0Zm-101.66,5.66a8,8,0,0,0,11.32,0l40-40A8,8,0,0,0,168,96H136V32a8,8,0,0,0-16,0V96H88a8,8,0,0,0-5.66,13.66Z",
};

/** "m:ss" for a number of seconds (unknown -> "0:00"). */
function fmt(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Spoken form for aria-valuetext, e.g. "1 min 5 sec". */
function spoken(sec) {
  const s = Math.floor(Number.isFinite(sec) && sec > 0 ? sec : 0);
  const m = Math.floor(s / 60);
  return m ? tr("audio.spokenMin", { m, s: s % 60 }) : tr("audio.spokenSec", { s });
}

function readSpeed() {
  try {
    const v = Number(localStorage.getItem(SPEED_KEY));
    return SPEEDS.includes(v) ? v : 1;
  } catch {
    return 1;
  }
}

function speedLabel(v) {
  return `${v}×`;
}

// Every player on the page, held weakly so removed players can be collected.
/** @type {Set<WeakRef<{ audio: HTMLAudioElement, setSpeedUi: (v:number)=>void }>>} */
const players = new Set();

function eachPlayer(fn) {
  for (const ref of players) {
    const p = ref.deref();
    if (p) fn(p);
    else players.delete(ref);
  }
}

function applySpeedEverywhere(v) {
  eachPlayer((p) => {
    p.audio.playbackRate = v;
    p.setSpeedUi(v);
  });
}

if (typeof window !== "undefined") {
  // Another tab changed the speed.
  window.addEventListener("storage", (e) => {
    if (e.key === SPEED_KEY) applySpeedEverywhere(readSpeed());
  });
}

function setSpeed(v) {
  try {
    localStorage.setItem(SPEED_KEY, String(v));
  } catch {
    /* private mode: still apply for this page */
  }
  applySpeedEverywhere(v);
}

// ---------------------------------------------------------------- player

/**
 * Audio player for a note's voice recording.
 * @param {{ url: string, mime?: string, duration?: number, size?: number,
 *   transcriptStatus?: "pending"|"done"|"failed"|"disabled", transcript?: string|null }} data
 * @returns {HTMLElement}
 */
export function createAudioPlayer(data) {
  const root = el("div", "dr-audio");
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", tr("audio.note"));

  const audio = new Audio();
  audio.preload = "metadata";
  audio.src = safeAudioUrl(data.url);
  // Recordings made by MediaRecorder (webm) often report duration = Infinity
  // until fully read; fall back to the length measured at recording time.
  const fallbackDuration = Number(data.duration) > 0 ? Number(data.duration) : 0;
  const totalDuration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : fallbackDuration);

  // --- transport row (always LTR, see header comment)
  const transport = el("div", "dr-audio__transport");
  transport.dir = "ltr";

  const back = el("button", "dr-audio__btn dr-audio__skip", "−5");
  back.type = "button";
  back.setAttribute("aria-label", tr("player.back5"));

  const play = el("button", "dr-audio__btn dr-audio__play");
  play.type = "button";
  play.setAttribute("aria-label", tr("player.play"));
  play.appendChild(icon(ICON.play));

  const fwd = el("button", "dr-audio__btn dr-audio__skip", "+5");
  fwd.type = "button";
  fwd.setAttribute("aria-label", tr("player.fwd5"));

  const bar = el("div", "dr-audio__bar");
  bar.tabIndex = 0;
  bar.setAttribute("role", "slider");
  bar.setAttribute("aria-label", tr("audio.position"));
  bar.setAttribute("aria-valuemin", "0");
  const track = el("div", "dr-audio__track");
  const fill = el("div", "dr-audio__fill");
  const thumb = el("div", "dr-audio__thumb");
  track.append(fill, thumb);
  bar.appendChild(track);

  const time = el("span", "dr-audio__time", `0:00 / ${fmt(fallbackDuration)}`);

  transport.append(back, play, fwd, bar, time);

  // --- speed + download row (RTL)
  const extras = el("div", "dr-audio__extras");
  const speedGroup = el("div", "dr-audio__speeds");
  speedGroup.setAttribute("role", "group");
  speedGroup.setAttribute("aria-label", tr("player.speed"));
  const speedButtons = SPEEDS.map((v) => {
    const b = el("button", "dr-audio__speed", speedLabel(v));
    b.type = "button";
    b.dir = "ltr";
    b.setAttribute("aria-label", tr("audio.speedN", { v }));
    b.addEventListener("click", () => setSpeed(v));
    speedGroup.appendChild(b);
    return b;
  });

  const dl = el("a", "dr-audio__download");
  dl.href = `${safeAudioUrl(data.url)}?download=1`;
  dl.setAttribute("download", "");
  dl.setAttribute("aria-label", tr("audio.downloadLabel"));
  dl.append(icon(ICON.download), el("span", "", tr("audio.download")));
  extras.append(speedGroup, dl);

  const errorLine = el("p", "dr-audio__error");
  errorLine.setAttribute("role", "status");
  errorLine.hidden = true;

  root.append(transport, extras, errorLine, transcriptBlock(data));

  // --- state
  let dragging = false;
  let dragFrac = 0;

  function setSpeedUi(v) {
    for (let i = 0; i < SPEEDS.length; i++) {
      speedButtons[i].setAttribute("aria-pressed", String(SPEEDS[i] === v));
    }
  }

  function render() {
    const total = totalDuration();
    const cur = dragging ? dragFrac * total : audio.currentTime;
    const frac = total > 0 ? Math.min(1, Math.max(0, cur / total)) : 0;
    // CSSOM custom property (allowed by CSP, unlike style attributes).
    track.style.setProperty("--dr-p", String(frac));
    time.textContent = `${fmt(cur)} / ${fmt(total)}`;
    bar.setAttribute("aria-valuemax", String(Math.round(total)));
    bar.setAttribute("aria-valuenow", String(Math.round(cur)));
    bar.setAttribute("aria-valuetext", tr("player.valueText", { time: spoken(cur), total: spoken(total) }));
  }

  function renderPlaying() {
    const playing = !audio.paused && !audio.ended;
    play.replaceChildren(icon(playing ? ICON.pause : ICON.play));
    play.setAttribute("aria-label", playing ? tr("player.pause") : tr("player.play"));
    root.classList.toggle("is-playing", playing);
  }

  function seekTo(sec) {
    const total = totalDuration();
    const t = Math.max(0, total > 0 ? Math.min(sec, total) : sec);
    try {
      audio.currentTime = t;
    } catch {
      /* not seekable yet */
    }
    render();
  }

  function showError(msg) {
    errorLine.textContent = msg;
    errorLine.hidden = false;
  }

  // --- events
  play.addEventListener("click", () => {
    if (audio.paused || audio.ended) {
      audio.playbackRate = readSpeed();
      audio.play().catch((e) => {
        if (e && e.name === "NotAllowedError") return; // autoplay policy; user can tap again
        showError(tr("audio.playFailed"));
      });
    } else {
      audio.pause();
    }
  });
  back.addEventListener("click", () => seekTo(audio.currentTime - SKIP));
  fwd.addEventListener("click", () => seekTo(audio.currentTime + SKIP));

  audio.addEventListener("play", () => {
    // One voice note at a time.
    eachPlayer((p) => {
      if (p.audio !== audio && !p.audio.paused) p.audio.pause();
    });
    renderPlaying();
  });
  audio.addEventListener("pause", renderPlaying);
  audio.addEventListener("ended", renderPlaying);
  audio.addEventListener("timeupdate", () => {
    if (!dragging) render();
  });
  audio.addEventListener("durationchange", render);
  // Safari resets playbackRate when a new source loads.
  audio.addEventListener("loadedmetadata", () => {
    audio.playbackRate = readSpeed();
    render();
  });
  audio.addEventListener("error", () => showError(tr("audio.loadFailed")));

  // Progress bar: pointer events cover mouse, touch and pen.
  function fracAt(clientX) {
    const r = track.getBoundingClientRect();
    if (r.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  }
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    dragging = true;
    dragFrac = fracAt(e.clientX);
    bar.setPointerCapture(e.pointerId);
    root.classList.add("is-seeking");
    render();
    e.preventDefault();
  });
  bar.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    dragFrac = fracAt(e.clientX);
    render();
  });
  const endDrag = (commit) => (e) => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove("is-seeking");
    if (bar.hasPointerCapture(e.pointerId)) bar.releasePointerCapture(e.pointerId);
    if (commit) seekTo(dragFrac * totalDuration());
    else render();
  };
  bar.addEventListener("pointerup", endDrag(true));
  bar.addEventListener("pointercancel", endDrag(false));
  bar.addEventListener("keydown", (e) => {
    const total = totalDuration();
    const keys = {
      ArrowRight: audio.currentTime + SKIP,
      ArrowUp: audio.currentTime + SKIP,
      ArrowLeft: audio.currentTime - SKIP,
      ArrowDown: audio.currentTime - SKIP,
      PageUp: audio.currentTime + 30,
      PageDown: audio.currentTime - 30,
      Home: 0,
      End: total,
    };
    if (e.key in keys) {
      e.preventDefault();
      seekTo(keys[e.key]);
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      play.click();
    }
  });

  audio.playbackRate = readSpeed();
  setSpeedUi(readSpeed());
  render();
  // The element holds the entry, so it lives exactly as long as the player.
  const entry = { audio, setSpeedUi };
  /** @type {any} */ (root)._drAudio = entry;
  players.add(new WeakRef(entry));
  return root;
}

function transcriptBlock(data) {
  const details = el("details", "dr-audio__transcript");
  const summary = el("summary", "dr-audio__transcript-title", tr("audio.transcript"));
  const body = el("p", "dr-audio__transcript-text");
  const status = data.transcriptStatus;
  const text = typeof data.transcript === "string" ? data.transcript.trim() : "";
  if (status === "pending") {
    body.textContent = tr("audio.converting");
    body.classList.add("is-muted");
  } else if (status === "done" && text) {
    body.textContent = text;
    body.dir = "auto";
    details.open = true;
  } else {
    body.textContent = tr("audio.noTranscript");
    body.classList.add("is-muted");
  }
  details.append(summary, body);
  return details;
}

// ---------------------------------------------------------------- recorder

// Order matters. AAC in MP4 first: iPhone Safari records only MP4, and AAC/MP4
// also plays everywhere; then plain audio/mp4 (whatever codec the browser
// picks); then Opus in WebM (Chrome/Android) and Ogg (Firefox).
const RECORD_TYPES = ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/ogg;codecs=opus"];
const MIN_SECONDS = 0.5;

function pickMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
  return RECORD_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
}

function micErrorText(err) {
  const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return tr("rec.denied");
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return tr("rec.noMic");
  }
  if (name === "NotReadableError" || name === "AbortError" || name === "TrackStartError") {
    return tr("rec.busy");
  }
  return tr("rec.startFailed");
}

/**
 * Voice recorder.
 * @param {{ maxSeconds?: number }} [opts]
 * @returns {{ element: HTMLElement, onDone: (cb: (blob: Blob, durationSeconds: number, mime: string) => void) => void }}
 */
export function createRecorder({ maxSeconds = 180 } = {}) {
  const max = Math.max(1, Math.min(180, Number(maxSeconds) || 180));
  /** @type {((blob: Blob, duration: number, mime: string) => void)[]} */
  const callbacks = [];

  const root = el("div", "dr-rec");
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", tr("rec.label"));

  const startBtn = el("button", "dr-rec__start");
  startBtn.type = "button";
  startBtn.setAttribute("aria-label", tr("rec.startLabel"));
  startBtn.append(icon(ICON.mic), el("span", "", tr("rec.start")));

  const live = el("div", "dr-rec__live");
  live.hidden = true;
  const dot = el("span", "dr-rec__dot");
  dot.setAttribute("aria-hidden", "true");
  const clock = el("span", "dr-rec__clock", "0:00");
  clock.dir = "ltr";
  clock.setAttribute("role", "timer");
  clock.setAttribute("aria-label", tr("rec.duration"));
  const limit = el("span", "dr-rec__limit", `/ ${fmt(max)}`);
  limit.dir = "ltr";
  const stopBtn = el("button", "dr-rec__stop");
  stopBtn.type = "button";
  stopBtn.setAttribute("aria-label", tr("rec.stopLabel"));
  stopBtn.append(icon(ICON.stop), el("span", "", tr("rec.stop")));
  const cancelBtn = el("button", "dr-rec__cancel");
  cancelBtn.type = "button";
  cancelBtn.setAttribute("aria-label", tr("rec.cancelLabel"));
  cancelBtn.append(icon(ICON.close), el("span", "", tr("common.cancel")));
  const timeGroup = el("span", "dr-rec__time");
  timeGroup.dir = "ltr";
  timeGroup.append(clock, limit);
  live.append(dot, timeGroup, stopBtn, cancelBtn);

  const message = el("p", "dr-rec__message");
  message.setAttribute("role", "alert");
  message.hidden = true;

  root.append(startBtn, live, message);

  /** @type {MediaRecorder|null} */ let recorder = null;
  /** @type {MediaStream|null} */ let stream = null;
  /** @type {Blob[]} */ let chunks = [];
  let startedAt = 0;
  let timer = 0;
  let cancelled = false;
  let starting = false;

  const elapsed = () => (startedAt ? (performance.now() - startedAt) / 1000 : 0);

  function say(text) {
    message.textContent = text;
    message.hidden = !text;
  }

  function releaseMic() {
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
  }

  function resetUi() {
    clearInterval(timer);
    timer = 0;
    startedAt = 0;
    live.hidden = true;
    startBtn.hidden = false;
    startBtn.disabled = false;
    root.classList.remove("is-recording");
    clock.textContent = "0:00";
  }

  function tick() {
    const s = elapsed();
    clock.textContent = fmt(s);
    if (s >= max) stop();
  }

  async function start() {
    if (recorder || starting) return;
    say("");
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      say(tr("rec.unsupported"));
      return;
    }
    starting = true;
    startBtn.disabled = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      starting = false;
      startBtn.disabled = false;
      releaseMic();
      say(micErrorText(err));
      return;
    }
    const mime = pickMime();
    try {
      // Constant bitrate where supported: the server refuses recordings whose
      // size implies far less than ~12 kbps (silence under VBR can drop that low).
      /** @type {MediaRecorderOptions} */
      const opts = { audioBitsPerSecond: 32000, audioBitrateMode: "constant" };
      if (mime) opts.mimeType = mime;
      recorder = new MediaRecorder(stream, opts);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch (err) {
        starting = false;
        releaseMic();
        resetUi();
        say(micErrorText(err));
        return;
      }
    }
    chunks = [];
    cancelled = false;
    const rec = recorder;
    rec.addEventListener("dataavailable", (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    });
    rec.addEventListener("stop", () => finish(rec));
    rec.addEventListener("error", () => {
      cancelled = true;
      say(tr("rec.error"));
      stop();
    });
    // No timeslice: one blob at the end is the most reliable on iOS Safari.
    rec.start();
    starting = false;
    startedAt = performance.now();
    startBtn.hidden = true;
    live.hidden = false;
    root.classList.add("is-recording");
    timer = window.setInterval(tick, 250);
    stopBtn.focus();
  }

  function stop() {
    if (!recorder) return;
    const duration = Math.min(max, elapsed());
    root.dataset.duration = String(duration);
    clearInterval(timer);
    timer = 0;
    if (recorder.state !== "inactive") {
      try {
        recorder.stop(); // fires "stop" -> finish()
      } catch {
        finish(recorder);
      }
    } else {
      finish(recorder);
    }
  }

  /** @param {MediaRecorder} rec */
  function finish(rec) {
    if (rec !== recorder) return;
    const duration = Math.min(max, Number(root.dataset.duration) || elapsed());
    delete root.dataset.duration;
    recorder = null;
    releaseMic();
    resetUi();
    startBtn.focus();
    if (cancelled) {
      chunks = [];
      return;
    }
    const mime = rec.mimeType || pickMime() || "audio/webm";
    const blob = new Blob(chunks, { type: mime });
    chunks = [];
    if (duration < MIN_SECONDS || blob.size === 0) {
      say(tr("rec.tooShort"));
      return;
    }
    const rounded = Math.round(duration * 100) / 100;
    for (const cb of callbacks) {
      try {
        cb(blob, rounded, mime);
      } catch (e) {
        console.error(e);
      }
    }
  }

  function cancel() {
    cancelled = true;
    say("");
    stop();
  }

  startBtn.addEventListener("click", start);
  stopBtn.addEventListener("click", stop);
  cancelBtn.addEventListener("click", cancel);
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && recorder) {
      e.preventDefault();
      cancel();
    }
  });
  // Never leave the microphone on after the page goes away.
  window.addEventListener("pagehide", () => {
    if (recorder) cancel();
    releaseMic();
  });

  return {
    element: root,
    onDone(cb) {
      if (typeof cb === "function") callbacks.push(cb);
    },
  };
}

// ---------------------------------------------------------------- upload

/**
 * Uploads a recording. Resolves to { audioKey, mime, size, duration }; throws
 * ApiError (use errorText() from /js/i18n.js for the Arabic message).
 * @param {Blob} blob @param {number} duration seconds @param {string} mime
 */
export function uploadRecording(blob, duration, mime) {
  const d = Math.min(180, Math.max(0, Number(duration) || 0));
  return api("/api/audio", {
    method: "POST",
    body: blob,
    headers: { "Content-Type": mime || blob.type || "application/octet-stream", "X-Audio-Duration": d.toFixed(2) },
  });
}
