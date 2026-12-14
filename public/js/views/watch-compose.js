// Compose box: captures the video time when typing starts, tags, send, voice recording.
// Nothing is asked until sending: then a name (people without an account) or
// Google sign-in. The draft (text, time, tags) lives in
// sessionStorage["dr.draft:<videoId>"], so it survives the Google sign-in round trip.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { clock, formatTime } from "../format.js";
import { getUser, refreshUser } from "../session.js";
import { goToLogin } from "../net.js";
import { errorText, t as tr } from "../i18n.js";
import { toast } from "../ui/feedback.js";
import { ensureWriter } from "../ui/guest-sheet.js";

const MAX_BODY = 5000;
const draftKey = (videoId) => `dr.draft:${videoId}`;

/** @returns {{ body: string, at: number | null, tagIds: string[], afterLogin?: boolean } | null} */
export function readDraft(videoId) {
  try {
    const d = JSON.parse(sessionStorage.getItem(draftKey(videoId)) || "null");
    if (!d || typeof d !== "object") return null;
    return {
      body: typeof d.body === "string" ? d.body.slice(0, MAX_BODY) : "",
      at: Number.isFinite(d.at) ? d.at : null,
      tagIds: Array.isArray(d.tagIds) ? d.tagIds.filter((x) => typeof x === "string") : [],
      afterLogin: !!d.afterLogin,
    };
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   videoId: string,
 *   getTime: () => number,
 *   getDuration: () => number,
 *   pause: () => void,
 *   seek: (t: number) => void,
 *   submit: (payload: { kind: "text" | "audio", at: number, body?: string, tagIds: string[], audioKey?: string }) => Promise<void>,
 *   upload: (blob: Blob, duration: number, mime: string) => Promise<{ audioKey: string }>,
 *   loadAudio: () => Promise<any | null>,
 * }} o
 */
export function createCompose(o) {
  /** @type {number | null} */
  let at = null;
  /** @type {Set<string>} */
  const tagIds = new Set();
  /** @type {any[]} */
  let tags = [];
  let busy = false;

  const ta = h("textarea", {
    class: "compose__input",
    id: "compose-input",
    rows: 2,
    maxlength: MAX_BODY,
    dir: "auto",
    placeholder: tr("compose.placeholder"),
    "aria-label": tr("compose.textLabel"),
    enterkeyhint: "enter",
  });
  const counter = h("span", { class: "compose__counter", hidden: true, "aria-live": "polite" });

  // The time the note is saved at: the player's time (plain grey text) until typing starts,
  // then frozen, with a button to jump to it and −1 / +1 / "now" to adjust it.
  const liveValue = h("span", { class: "mono" }, "0:00");
  const liveTime = h("span", { class: "compose__time", title: tr("compose.liveTitle") }, icon("clock", { size: 15 }), h("span", { class: "visually-hidden" }, tr("compose.timePrefix")), liveValue);
  const timeValue = h("span", { class: "mono compose__time-value" });
  const timeBtn = h(
    "button",
    { type: "button", class: "compose__time", "aria-label": tr("compose.playFrom"), title: tr("compose.goTo"), onclick: () => at !== null && o.seek(at) },
    icon("clock", { size: 15 }),
    timeValue,
  );
  const adjust = h(
    "span",
    { class: "compose__adjust" },
    h(
      "span",
      { class: "nudge", dir: "ltr", role: "group", "aria-label": tr("compose.adjust") },
      h("button", { type: "button", class: "nudge__btn", "aria-label": tr("compose.secBack"), onclick: () => nudge(-1) }, "−1"),
      h("button", { type: "button", class: "nudge__btn", "aria-label": tr("compose.secFwd"), onclick: () => nudge(1) }, "+1"),
    ),
    h("button", { type: "button", class: "compose__now", onclick: () => setAt(o.getTime()) }, tr("compose.now")),
  );
  const timeRow = h("div", { class: "compose__at" }, liveTime, timeBtn, adjust);

  const tagPicker = h("div", { class: "chip-row compose__tags", role: "group", "aria-label": tr("compose.tags") });
  const sendBtn = h("button", { type: "submit", class: "btn btn--primary compose__send", disabled: true }, tr("compose.send"));
  const recSlot = h("div", { class: "compose__rec" });
  const status = h("p", { class: "compose__status", role: "status", hidden: true });

  const form = h(
    "form",
    { class: "compose", novalidate: true, "aria-label": tr("compose.label") },
    h("div", { class: "compose__box" }, ta, counter),
    tagPicker,
    status,
    h("div", { class: "compose__row" }, timeRow, h("div", { class: "compose__btns" }, recSlot, sendBtn)),
  );

  /** Frozen (true) or following the player (false). */
  function showFrozen(on) {
    liveTime.hidden = on;
    timeBtn.hidden = !on;
    adjust.hidden = !on;
  }
  showFrozen(false);

  function setAt(t) {
    const dur = o.getDuration();
    let v = Math.max(0, Math.round(t * 10) / 10);
    if (dur > 0) v = Math.min(v, dur);
    at = v;
    timeValue.textContent = clock(v);
    timeBtn.setAttribute("aria-label", tr("compose.timeBtn", { time: formatTime(v) }));
    showFrozen(true);
    saveDraft();
  }
  function nudge(d) {
    setAt((at ?? o.getTime()) + d);
  }
  function resetAt() {
    at = null;
    showFrozen(false);
    liveValue.textContent = clock(o.getTime());
  }

  function sync() {
    const len = ta.value.length;
    counter.hidden = len < MAX_BODY - 500;
    counter.textContent = `${len} / ${MAX_BODY}`;
    sendBtn.disabled = busy || !ta.value.trim();
    form.classList.toggle("is-composing", !!ta.value.trim() || tagIds.size > 0);
    autoGrow();
  }
  function autoGrow() {
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 240)}px`;
  }

  function drawTags() {
    tagPicker.hidden = tags.length === 0;
    mount(
      tagPicker,
      tags.map((t) =>
        h(
          "button",
          {
            type: "button",
            class: "chip chip--pick",
            "aria-pressed": String(tagIds.has(t.id)),
            onclick: (e) => {
              if (tagIds.has(t.id)) tagIds.delete(t.id);
              else tagIds.add(t.id);
              e.currentTarget.setAttribute("aria-pressed", String(tagIds.has(t.id)));
              saveDraft();
            },
          },
          t.name,
        ),
      ),
    );
  }

  function saveDraft(afterLogin = false) {
    try {
      if (!ta.value.trim() && !afterLogin) {
        sessionStorage.removeItem(draftKey(o.videoId));
        return;
      }
      sessionStorage.setItem(draftKey(o.videoId), JSON.stringify({ body: ta.value, at, tagIds: [...tagIds], afterLogin }));
    } catch {
      /* storage blocked */
    }
  }
  function clearDraft() {
    try {
      sessionStorage.removeItem(draftKey(o.videoId));
    } catch {
      /* ignore */
    }
  }

  function say(text, kind = "info") {
    status.hidden = !text;
    status.textContent = text;
    status.dataset.kind = kind;
  }

  const returnTo = () => `/v/${encodeURIComponent(o.videoId)}?t=${Math.floor(at ?? o.getTime())}`;

  /** Someone who can write: signed in, or a name given once on this device. */
  async function ensureUser() {
    if (getUser()) return true;
    if (await refreshUser()) return true;
    saveDraft();
    return ensureWriter({ returnTo: returnTo(), beforeGoogle: () => saveDraft(true) });
  }

  ta.addEventListener("input", () => {
    if (ta.value.trim() && at === null) {
      setAt(o.getTime());
      o.pause();
    }
    if (!ta.value.trim()) resetAt();
    saveDraft();
    say("");
    sync();
  });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = ta.value.trim();
    if (!body || busy) return;
    if (!(await ensureUser())) return;
    busy = true;
    sync();
    say(tr("compose.sending"));
    try {
      await o.submit({ kind: "text", at: at ?? o.getTime(), body, tagIds: [...tagIds] });
      reset();
      toast(tr("compose.sent"), { kind: "ok" });
    } catch (err) {
      handleError(err);
    } finally {
      busy = false;
      sync();
    }
  });

  function handleError(err) {
    if (err?.status === 401 || err?.code === "login_required") {
      saveDraft(true);
      say(errorText(err), "error");
      goToLogin(`/v/${encodeURIComponent(o.videoId)}?t=${Math.floor(at ?? o.getTime())}`);
      return;
    }
    say(errorText(err), "error");
  }

  function reset() {
    ta.value = "";
    tagIds.clear();
    drawTags();
    resetAt();
    clearDraft();
    say("");
    sync();
  }

  // --- voice recording. Sign-in is checked before recording starts,
  // because a recording cannot survive the sign-in redirect.
  (async () => {
    const mod = await o.loadAudio();
    if (!mod?.createRecorder) return;
    const rec = mod.createRecorder({ maxSeconds: 180 });
    let audioAt = 0;
    rec.element.addEventListener(
      "click",
      (e) => {
        const start = e.target instanceof Element ? e.target.closest(".dr-rec__start") : null;
        if (!start) return;
        if (!getUser()) {
          // A recording cannot wait for the name sheet: ask first, then a second tap records.
          e.stopImmediatePropagation();
          e.preventDefault();
          ensureWriter({ returnTo: returnTo(), beforeGoogle: () => saveDraft(true) }).then((ok) => {
            if (ok) say(tr("compose.tapAgain"));
          });
          return;
        }
        audioAt = at ?? o.getTime();
        o.pause();
      },
      true,
    );
    rec.onDone(async (blob, duration, mime) => {
      busy = true;
      sync();
      say(tr("compose.uploading"));
      try {
        const up = await o.upload(blob, duration, mime);
        const body = ta.value.trim();
        await o.submit({ kind: "audio", at: audioAt, audioKey: up.audioKey, body: body || undefined, tagIds: [...tagIds] });
        reset();
        toast(tr("compose.recordingSent"), { kind: "ok" });
      } catch (err) {
        handleError(err);
      } finally {
        busy = false;
        sync();
      }
    });
    recSlot.appendChild(rec.element);
  })();

  // --- restore a draft (e.g. after coming back from sign-in)
  const draft = readDraft(o.videoId);
  if (draft) {
    ta.value = draft.body;
    for (const id of draft.tagIds) tagIds.add(id);
    if (draft.at !== null) setAt(draft.at);
    if (draft.afterLogin) {
      say(getUser() ? tr("compose.draftBack") : tr("compose.draftNoLogin"));
      saveDraft(false);
    }
  }
  queueMicrotask(sync);

  return {
    el: form,
    /** @param {any[]} t */
    setTags(t) {
      tags = t;
      if (tags.length) for (const id of [...tagIds]) if (!tags.some((x) => x.id === id)) tagIds.delete(id);
      drawTags();
    },
    focus() {
      ta.focus();
    },
    /** The player moved: the idle time label follows it. @param {number} t */
    setTime(t) {
      if (at === null) liveValue.textContent = clock(t);
    },
    hasDraft: () => !!draft,
    draftAt: () => draft?.at ?? null,
    restoredAfterLogin: () => !!draft?.afterLogin,
  };
}
