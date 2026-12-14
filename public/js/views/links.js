// "/links" — the links with a WhatsApp preview message the host and editors made from the home card
// (public/js/ui/preview-link.js): copy or delete them. Making one starts on the home page.
import { h, mount } from "../dom.js";
import { icon } from "../icons.js";
import { t as tr } from "../i18n.js";
import { call, goToLogin } from "../net.js";
import { canModerate, getUser } from "../session.js";
import { formatRelative } from "../format.js";
import { copyText, emptyState, errorState, loadingState, toast, toastError } from "../ui/feedback.js";

const KIND_LABEL = { folder: tr("kind.folder"), video: tr("kind.video") };
const abs = (path) => location.origin + path;

/** @param {HTMLElement} root @param {{ signal: AbortSignal }} ctx */
export function renderLinks(root, ctx) {
  const page = h("div", { class: "page page--links" });
  root.appendChild(page);
  document.title = tr("header.links");

  const head = h(
    "header",
    { class: "page-head" },
    h("h1", { class: "page-head__title" }, icon("link", { size: 22 }), tr("header.links")),
    h("p", { class: "page-head__meta" }, tr("links.intro")),
    h("a", { href: "/", class: "btn btn--secondary btn--sm" }, icon("plus", { size: 18 }), tr("links.makeNew")),
  );

  const user = getUser();
  if (!user || user.guest || !canModerate(user)) {
    page.append(
      head,
      emptyState({
        icon: "link",
        title: tr("links.staffOnly"),
        action: !user || user.guest
          ? h("button", { type: "button", class: "btn btn--primary", onclick: () => goToLogin() }, icon("user", { size: 18 }), tr("auth.signInGoogle"))
          : h("a", { href: "/", class: "btn btn--secondary" }, tr("header.home")),
      }),
    );
    return;
  }

  const historySection = h("section", { class: "links__history", "aria-labelledby": "links-history-title" });
  page.append(head, historySection);

  // ---------------------------------------------------------------- history
  const historyHead = h("div", { class: "section-head" }, h("h2", { id: "links-history-title", class: "section-head__title" }, icon("history", { size: 18 }), tr("links.history")));

  async function loadHistory() {
    if (!historySection.childNodes.length) mount(historySection, historyHead, loadingState());
    try {
      const r = await call("/api/links", { signal: ctx.signal });
      drawHistory(r.links ?? []);
    } catch (err) {
      if (ctx.signal.aborted) return;
      mount(historySection, historyHead, errorState(err, { compact: true, retry: loadHistory }));
    }
  }

  /** @param {any[]} list */
  function drawHistory(list) {
    if (!list.length) {
      mount(historySection, historyHead, emptyState({ icon: "link", title: tr("links.emptyTitle"), text: tr("links.emptyText") }));
      return;
    }
    const ul = h("ul", { class: "list links__list" });
    for (const l of list) {
      ul.append(
        h(
          "li",
          { class: "list-row links__row" },
          h(
            "a",
            { href: l.url, class: "list-row__main" },
            h("span", { class: `kind-icon kind-icon--${l.kind}` }, icon(l.kind === "folder" ? "folder" : "video", { size: 20 })),
            h(
              "span",
              { class: "list-row__text" },
              h("span", { class: "list-row__title", dir: "auto" }, l.title),
              l.note ? h("span", { class: "links__note", dir: "auto" }, l.note) : null,
              h("span", { class: "list-row__meta" }, `${KIND_LABEL[l.kind] ?? ""} · ${formatRelative(l.createdAt)}`),
            ),
          ),
          h(
            "button",
            {
              type: "button",
              class: "icon-btn",
              "aria-label": tr("links.copyLabel", { name: l.title }),
              title: tr("common.copy"),
              onclick: async () => {
                const done = await copyText(abs(l.url));
                toast(done ? tr("links.copied") : tr("fnotes.copyFailed"), { kind: done ? "ok" : "error" });
              },
            },
            icon("copy", { size: 18 }),
          ),
          h(
            "button",
            {
              type: "button",
              class: "icon-btn icon-btn--danger",
              "aria-label": tr("links.deleteLabel", { name: l.title }),
              title: tr("fnotes.delete"),
              onclick: async () => {
                if (!confirm(tr("links.deleteConfirm"))) return;
                try {
                  await call(`/api/links/${encodeURIComponent(l.code)}`, { method: "DELETE" });
                  loadHistory();
                } catch (err) {
                  toastError(err);
                }
              },
            },
            icon("trash", { size: 18 }),
          ),
        ),
      );
    }
    mount(historySection, historyHead, ul);
  }

  loadHistory();
}
