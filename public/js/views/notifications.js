// "/notifications" — one row per notification (who added notes to which session, edits done, replies),
// "Mark all read", and how to be told: email switch and phone notifications on this device.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { getDir, t as tr } from "../i18n.js";
import { call, goToLogin } from "../net.js";
import { getUser } from "../session.js";
import { countDevices, formatRelative } from "../format.js";
import { emptyState, errorState, loadingState, toast, toastError } from "../ui/feedback.js";
import { deviceEndpoint, deviceSupport, disablePush, enablePush, getUnread, onUnreadChange, setUnread } from "../notify.js";
import { kindIcon, safePath, sessionLabel } from "../notify-helpers.js";

const IOS_HINT = tr("ntf.iosHint");
const DENIED_HINT = tr("ntf.deniedHint");
const UNSUPPORTED_HINT = tr("ntf.unsupportedHint");
const KIND_LABEL = { notes_added: tr("ntf.kindNotes"), edits_done: tr("ntf.kindDone"), reply: tr("replies.reply") };

/** @param {HTMLElement} root @param {{ signal: AbortSignal }} ctx */
export async function renderNotifications(root, ctx) {
  const page = h("div", { class: "page page--ntf" });
  root.appendChild(page);
  document.title = tr("notif.title");

  const allBtn = h("button", { type: "button", class: "btn btn--secondary btn--sm", hidden: true }, icon("check", { size: 18 }), tr("ntf.markAll"));
  const head = h(
    "header",
    { class: "page-head" },
    h(
      "div",
      { class: "page-head__row" },
      h("div", { class: "page-head__text" }, h("h1", { class: "page-head__title" }, icon("bell", { size: 22 }), tr("notif.title"))),
      h("div", { class: "page-head__actions" }, allBtn),
    ),
  );

  const user = getUser();
  if (!user) {
    page.append(
      head,
      emptyState({
        icon: "bell",
        title: tr("push.signIn"),
        action: h("button", { type: "button", class: "btn btn--primary", onclick: () => goToLogin() }, icon("user", { size: 18 }), tr("auth.signInGoogle")),
      }),
    );
    return;
  }

  const listBox = h("section", { class: "ntf-list", "aria-label": tr("ntf.listLabel") }, loadingState());
  const settings = h("section", { class: "ntf-settings", "aria-labelledby": "ntf-settings-title" });
  page.append(head, listBox, settings);

  /** @type {any[]} */
  let rows = [];
  let known = getUnread();

  // ---------------------------------------------------------------- list
  function markRead(n) {
    if (n.readAt) return;
    n.readAt = Math.floor(Date.now() / 1000);
    setUnread(getUnread() - 1);
    call("/api/notifications/read", { method: "POST", body: { ids: [n.id] } })
      .then((r) => setUnread(r?.unread))
      .catch(() => {
        /* best effort; the row shows read and the next refresh corrects the count */
      });
  }

  function row(n) {
    const unread = !n.readAt;
    const label = sessionLabel(n);
    return h(
      "li",
      { class: `ntf${unread ? " is-unread" : ""}` },
      h(
        "a",
        { href: safePath(n.url, location.origin), class: "ntf__link", onclick: () => markRead(n) },
        h("span", { class: `ntf__icon ntf__icon--${n.kind}`, title: KIND_LABEL[n.kind] ?? "" }, icon(kindIcon(n.kind), { size: 20 })),
        h(
          "span",
          { class: "ntf__text" },
          // The sentence follows the interface; the server isolates the names inside it (FSI … PDI).
          h("span", { class: "ntf__line", dir: getDir() }, n.text || tr("ntf.item")),
          h(
            "span",
            { class: "ntf__meta" },
            label ? h("span", { class: "ntf__session", dir: "auto" }, label) : null,
            h("time", { class: "ntf__time" }, formatRelative(n.createdAt)),
          ),
        ),
        unread ? h("span", { class: "ntf__dot" }, h("span", { class: "visually-hidden" }, tr("ntf.unread"))) : null,
      ),
    );
  }

  function drawList() {
    allBtn.hidden = !rows.some((n) => !n.readAt);
    if (!rows.length) {
      mount(
        listBox,
        emptyState({
          icon: "bell",
          title: tr("ntf.emptyTitle"),
          text: tr("ntf.emptyText"),
        }),
      );
      return;
    }
    mount(listBox, h("ul", { class: "list ntf__list" }, rows.map(row)));
  }

  async function loadList() {
    try {
      const r = await call("/api/notifications", { signal: ctx.signal });
      if (ctx.signal.aborted) return;
      rows = Array.isArray(r?.notifications) ? r.notifications : [];
      known = Number(r?.unread) || 0;
      setUnread(known);
      drawList();
    } catch (e) {
      if (ctx.signal.aborted) return;
      mount(listBox, errorState(e, { compact: true, retry: () => (mount(listBox, loadingState()), loadList()) }));
    }
  }

  allBtn.addEventListener("click", async () => {
    allBtn.disabled = true;
    try {
      const r = await call("/api/notifications/read", { method: "POST", body: { all: true } });
      const t = Math.floor(Date.now() / 1000);
      for (const n of rows) n.readAt ??= t;
      setUnread(r?.unread);
      drawList();
      toast(tr("ntf.allRead"), { kind: "ok" });
    } catch (e) {
      toastError(e);
    } finally {
      allBtn.disabled = false;
    }
  });

  // A push arrived while this page is open (the count went up): show the new rows.
  const offUnread = onUnreadChange((n) => {
    if (n > known) loadList();
    known = n;
  });

  // ---------------------------------------------------------------- settings
  /** @type {any} */
  let prefs = null;
  /** @type {string | null} */
  let endpoint = null;
  let busy = false;

  function switchRow(id, title, hint, checked, onToggle) {
    const input = h("input", { type: "checkbox", role: "switch", id, class: "ntf-switch__input", checked, disabled: busy });
    input.addEventListener("change", () => onToggle(/** @type {HTMLInputElement} */ (input).checked, input));
    return h(
      "label",
      { class: "ntf-switch", for: id },
      h("span", { class: "ntf-switch__text" }, h("span", { class: "ntf-switch__title" }, title), hint ? h("span", { class: "ntf-switch__hint" }, hint) : null),
      input,
    );
  }

  async function savePrefs(body) {
    const p = await call("/api/notify/prefs", { method: "PUT", body });
    prefs = p;
    return p;
  }

  /**
   * Phone notifications: one control for this device. Turning on asks the browser, subscribes and turns
   * receiving on for the account (server side); turning off removes this device, and the account stops
   * receiving only when no device is left (server side). Email stays its own switch.
   */
  function deviceBlock() {
    const head = h("span", { class: "ntf-switch__text" }, h("span", { class: "ntf-switch__title" }, tr("ntf.push")), h("span", { class: "ntf-switch__hint" }, tr("ntf.pushHint")));
    if (!prefs.pushAvailable) {
      return h("div", { class: "ntf-device" }, head, h("p", { class: "ntf-device__hint" }, tr("ntf.pushOff")));
    }
    const support = deviceSupport();
    const parts = [head];
    if (endpoint && prefs.pushOn) {
      parts.push(
        h("p", { class: "ntf-device__ok" }, icon("checkCircle", { size: 18 }), tr("ntf.deviceOn")),
        h("button", { type: "button", class: "btn btn--secondary btn--sm", disabled: busy, onclick: () => turnOffDevice() }, tr("ntf.deviceTurnOff")),
      );
    } else if (support === "ios_install") {
      parts.push(h("p", { class: "ntf-device__hint" }, icon("share", { size: 18 }), IOS_HINT));
    } else if (support === "unsupported") {
      parts.push(h("p", { class: "ntf-device__hint" }, UNSUPPORTED_HINT));
    } else if (support === "denied") {
      parts.push(h("p", { class: "ntf-device__hint ntf-device__hint--warn" }, icon("alert", { size: 18 }), DENIED_HINT));
    } else {
      parts.push(
        h("button", { type: "button", class: "btn btn--primary btn--sm", disabled: busy, onclick: () => turnOnDevice() }, icon("bell", { size: 18 }), tr("ntf.deviceTurnOn")),
      );
    }
    if (prefs.devices > 0) parts.push(h("p", { class: "ntf-device__count" }, tr("ntf.devices", { count: countDevices(prefs.devices) })));
    return h("div", { class: "ntf-device", "aria-live": "polite" }, parts);
  }

  function drawSettings() {
    if (!prefs) return;
    mount(
      settings,
      h("h2", { class: "section-head__title", id: "ntf-settings-title" }, icon("settings", { size: 18 }), tr("ntf.how")),
      h(
        "div",
        { class: "ntf-card" },
        prefs.emailAllowed
          ? switchRow(
              "ntf-email",
              tr("ntf.email"),
              prefs.emailAvailable ? tr("ntf.emailHint") : tr("ntf.emailOff"),
              prefs.emailOn,
              (on, input) => toggleEmail(on, input),
            )
          : null,
        deviceBlock(),
      ),
    );
  }

  async function run(fn) {
    if (busy) return;
    busy = true;
    drawSettings();
    try {
      await fn();
    } catch (e) {
      toastError(e);
    } finally {
      busy = false;
      drawSettings();
    }
  }

  function toggleEmail(on, input) {
    run(async () => {
      try {
        await savePrefs({ emailOn: on });
        toast(on ? tr("ntf.emailOnToast") : tr("ntf.emailOffToast"), { kind: "ok" });
      } catch (e) {
        input.checked = !on;
        throw e;
      }
    });
  }

  function report(r) {
    if (r.ok) {
      toast(tr("ntf.deviceOnToast"), { kind: "ok" });
      if (prefs) prefs.devices = r.devices;
    } else if (r.reason === "dismissed") toast(tr("ntf.dismissed"));
  }

  function turnOnDevice() {
    // Ask for permission inside the click itself (Safari shows the prompt only then).
    const enabling = enablePush();
    enabling.catch(() => {}); // reported by run()
    run(async () => {
      report(await enabling);
      endpoint = await deviceEndpoint();
      prefs = await call("/api/notify/prefs").catch(() => prefs);
    });
  }

  function turnOffDevice() {
    run(async () => {
      await disablePush();
      endpoint = await deviceEndpoint();
      prefs = await call("/api/notify/prefs").catch(() => prefs);
      toast(tr("ntf.deviceOffToast"), { kind: "ok" });
    });
  }

  async function loadSettings() {
    try {
      const [p, ep] = await Promise.all([call("/api/notify/prefs", { signal: ctx.signal }), deviceEndpoint()]);
      if (ctx.signal.aborted) return;
      prefs = p;
      endpoint = ep;
      drawSettings();
    } catch (e) {
      if (ctx.signal.aborted) return;
      mount(settings, errorState(e, { compact: true, retry: () => loadSettings() }));
    }
  }

  await Promise.all([loadList(), loadSettings()]);
  return () => offUnread();
}
