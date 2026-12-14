// "/" — paste a Drive link, get a card (Open / Share link; for staff a link with a WhatsApp preview),
// see device history.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { call } from "../net.js";
import { loginErrorText, t } from "../i18n.js";
import { languageItem } from "../lang-switch.js";
import { canModerate, getConfig, getUser } from "../session.js";
import { navigate, setQuery } from "../router.js";
import { formatRelative } from "../format.js";
import { readHistory, forget, clearHistory, toolPath, driveUrlFor } from "../history.js";
import { driveLink, errorState, emptyState, toast } from "../ui/feedback.js";
import { shareLinkButton } from "../ui/share-link.js";
import { previewLinkBlock } from "../ui/preview-link.js";
import { shareUrl } from "../share-url.js";
import { parseLinks } from "../link-parse.js";

const KIND_LABEL = { folder: t("kind.folder"), video: t("kind.video") };
const DRIVE_HOSTS = new Set(["drive.google.com", "docs.google.com"]);
const TOOL_PATH = /^\/(f|v)\/[A-Za-z0-9_-]{10,100}$/;

/**
 * What a pasted piece of text points to, or null: a link to this tool (opened as is), or a Drive link.
 * @param {string} text
 * @returns {{ path: string } | { drive: string } | null}
 */
function classify(text) {
  const s = (text ?? "").trim();
  if (!s || s.length > 2000 || /\s/.test(s)) return null;
  let u;
  try {
    u = new URL(s.startsWith("http") ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.origin === location.origin && TOOL_PATH.test(u.pathname)) {
    const time = u.searchParams.get("t");
    const keep = time && /^\d{1,6}(\.\d{1,3})?$/.test(time) ? `?t=${time}` : "";
    return { path: u.pathname + keep };
  }
  if (DRIVE_HOSTS.has(u.hostname) || u.origin === location.origin) return { drive: u.href };
  return null;
}

/** The text on the clipboard after a tap on the paste button, or null (a toast says why). */
async function readClipboard() {
  if (!navigator.clipboard?.readText) {
    toast(t("clip.copyFirst"), { ms: 4000 });
    return null;
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    toast(t("clip.denied"), { ms: 4500 });
    return null;
  }
}

/** @param {HTMLElement} root @param {{ query: URLSearchParams, signal: AbortSignal }} ctx */
export function renderHome(root, ctx) {
  const page = h("div", { class: "page page--home" });
  root.appendChild(page);

  // Sign-in failure coming back from /auth/callback.
  const loginError = ctx.query.get("login_error");
  if (loginError) {
    page.append(h("div", { class: "banner banner--error", role: "alert" }, icon("alert", { size: 18 }), h("span", null, loginErrorText(loginError))));
    setQuery({ login_error: null });
  }

  if (!getConfig().setupComplete) {
    page.append(
      h(
        "div",
        { class: "banner banner--info" },
        icon("settings", { size: 18 }),
        h("span", null, t("home.notSetUp")),
        h("a", { href: "/admin/setup" }, t("home.startSetup")),
      ),
    );
  }

  // --- paste box ---
  const input = h("input", {
    type: "text",
    id: "drive-link",
    class: "paste__input",
    inputmode: "url",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    dir: "auto",
    placeholder: t("home.placeholder"),
    "aria-describedby": "paste-hint",
    enterkeyhint: "go",
  });
  const submit = h("button", { type: "submit", class: "btn btn--primary paste__go" }, t("home.open"));
  const pasteBtn = h(
    "button",
    { type: "button", class: "paste__paste", "aria-label": t("home.pasteOpen"), title: t("home.pasteOpen"), onclick: () => pasteFromClipboard() },
    icon("paste", { size: 20 }),
  );
  const result = h("div", { class: "paste__result", "aria-live": "polite" });
  const form = h(
    "form",
    { class: "paste", novalidate: true },
    h("label", { for: "drive-link", class: "paste__label" }, t("home.linkLabel")),
    h("div", { class: "paste__row" }, pasteBtn, input, submit),
    h("p", { id: "paste-hint", class: "paste__hint" }, t("home.noSignIn")),
  );

  let reqId = 0;
  let lastValue = "";
  /** The paste button: a link to this tool opens; a Drive link goes in the field and shows its card. */
  async function pasteFromClipboard() {
    const text = await readClipboard();
    if (text === null) return;
    const target = classify(text);
    if (target && "path" in target) {
      navigate(target.path);
      return;
    }
    if (!target && !parseLinks(text, location.origin).items.length) {
      toast(t("clip.notDrive"), { ms: 3500 });
      return;
    }
    input.value = text.trim();
    resolve();
  }
  async function resolve() {
    const value = input.value.trim();
    if (!value) {
      mount(result);
      input.focus();
      return;
    }
    if (value === lastValue && result.childNodes.length) return;
    lastValue = value;
    const my = ++reqId;
    submit.disabled = true;
    form.classList.add("is-busy");
    mount(result, h("div", { class: "resolve-card resolve-card--loading", role: "status" }, h("span", { class: "spinner" }), t("home.opening")));
    try {
      // The first Drive link (or link to this tool) in what was pasted, even inside a message.
      const found = parseLinks(value, location.origin).items[0];
      const r = await call(`/api/resolve?url=${encodeURIComponent(found ? found.id : value)}`, { signal: ctx.signal });
      if (my !== reqId) return;
      mount(result, resolvedCard(r));
    } catch (e) {
      if (my !== reqId || ctx.signal.aborted) return;
      lastValue = "";
      mount(result, errorState(e, { compact: true, retry: resolve }));
    } finally {
      if (my === reqId) {
        submit.disabled = false;
        form.classList.remove("is-busy");
      }
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    resolve();
  });
  input.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") ?? "";
    const target = classify(text);
    if (target && "path" in target) {
      // A link to this tool: open it right away.
      e.preventDefault();
      navigate(target.path);
      return;
    }
    if (target || parseLinks(text, location.origin).items.length) setTimeout(resolve, 0);
  });
  input.addEventListener("input", () => {
    if (!input.value.trim()) {
      lastValue = "";
      reqId++;
      mount(result);
    }
  });

  page.append(
    h(
      "section",
      { class: "hero" },
      h("h1", { class: "hero__title" }, t("home.title")),
      h("p", { class: "hero__text" }, t("home.text")),
      form,
      result,
    ),
  );

  // --- device history ---
  const historySection = h("section", { class: "history", "aria-labelledby": "history-title" });
  page.append(historySection);
  const drawHistory = () => {
    const items = readHistory();
    const head = h(
      "div",
      { class: "section-head" },
      h("h2", { id: "history-title", class: "section-head__title" }, icon("history", { size: 18 }), t("home.recent")),
      items.length
        ? h(
            "button",
            {
              type: "button",
              class: "btn btn--ghost btn--sm",
              onclick: () => {
                if (confirm(t("home.clearConfirm"))) {
                  clearHistory();
                  drawHistory();
                }
              },
            },
            t("home.clearAll"),
          )
        : null,
    );
    if (!items.length) {
      mount(
        historySection,
        head,
        emptyState({ icon: "history", title: t("home.emptyTitle"), text: t("home.emptyText") }),
      );
      return;
    }
    const list = h("ul", { class: "list history__list" });
    for (const it of items) {
      list.append(
        h(
          "li",
          { class: "list-row" },
          h(
            "a",
            { href: toolPath(it.kind, it.id), class: "list-row__main" },
            h("span", { class: `kind-icon kind-icon--${it.kind}` }, icon(it.kind === "folder" ? "folder" : "video", { size: 20 })),
            h(
              "span",
              { class: "list-row__text" },
              h("span", { class: "list-row__title" }, it.name),
              h("span", { class: "list-row__meta" }, `${KIND_LABEL[it.kind]} · ${formatRelative(it.at)}`),
            ),
          ),
          driveLink(driveUrlFor(it.kind, it.id), { iconOnly: true, cls: "icon-btn" }),
          h(
            "button",
            {
              type: "button",
              class: "icon-btn",
              "aria-label": t("home.removeLabel", { name: it.name }),
              title: t("home.remove"),
              onclick: () => {
                forget(it.kind, it.id);
                drawHistory();
              },
            },
            icon("close", { size: 18 }),
          ),
        ),
      );
    }
    mount(historySection, head, list);
  };
  drawHistory();

  page.append(h("div", { class: "home-lang" }, languageItem("btn btn--ghost btn--sm")));

  // Focus the box on desktop; on phones the keyboard would cover the history.
  if (matchMedia("(hover: hover) and (pointer: fine)").matches) input.focus();

  const onStorage = (e) => {
    if (e.key === "dr.history") drawHistory();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

/** @param {{ kind: "folder" | "video", id: string, name: string, driveUrl: string }} r */
function resolvedCard(r) {
  const path = toolPath(r.kind, r.id);
  const user = getUser();
  const staff = !!user && !user.guest && canModerate(user);
  return h(
    "div",
    { class: "resolve-card" },
    h(
      "div",
      { class: "resolve-card__head" },
      h("span", { class: `kind-icon kind-icon--${r.kind}` }, icon(r.kind === "folder" ? "folder" : "video", { size: 22 })),
      h("div", { class: "resolve-card__text" }, h("p", { class: "resolve-card__kind" }, KIND_LABEL[r.kind] ?? ""), h("p", { class: "resolve-card__name" }, r.name)),
    ),
    h(
      "div",
      { class: "resolve-card__actions" },
      h("a", { href: path, class: "btn btn--primary btn--block" }, icon("play", { size: 18 }), t("home.openHere")),
      shareLinkButton(() => shareUrl(r.kind, r.id, location.origin), () => r.name, { cls: "btn btn--secondary btn--block" }),
    ),
    staff ? previewLinkBlock(r) : null,
  );
}
