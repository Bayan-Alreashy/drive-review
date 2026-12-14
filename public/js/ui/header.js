// App header: company name, signed-in user menu (sign out, link page for host and editors, admin link for the host).
import { h, mount, ltr } from "../dom.js";
import { brandName } from "../brand.js";
import { icon } from "../icons.js";
import { getConfig, getUser, onUserChange, signOut } from "../session.js";
import { goToLogin, mockMode } from "../net.js";
import { toastError, toast } from "./feedback.js";
import { renameGuest } from "./guest-sheet.js";
import { getUnread, onUnreadChange, disablePush } from "../notify.js";
import { badgeText, bellLabel } from "../notify-helpers.js";
import { t } from "../i18n.js";
import { languageItem } from "../lang-switch.js";

/** Header bell with an unread dot (no number: DESIGN.md "Header"); the label keeps the count. */
function bell() {
  const dot = h("span", { class: "bell__dot", "aria-hidden": "true" });
  const a = h("a", { href: "/notifications", class: "icon-btn bell" }, icon("bell", { size: 22 }), dot);
  const set = (n) => {
    dot.hidden = !badgeText(n);
    a.setAttribute("aria-label", bellLabel(n));
    a.title = bellLabel(n);
  };
  set(getUnread());
  return { el: a, set };
}

/** Avatar image if the picture is on Google's image host (allowed by CSP), else the initial. */
export function avatar(user, size = 32) {
  const initial = h("span", { class: "avatar__initial", "aria-hidden": "true" }, (user?.name || user?.email || t("common.unknownInitial")).trim().charAt(0));
  const wrap = h("span", { class: "avatar", style: null }, initial);
  wrap.dataset.size = String(size);
  let ok = false;
  try {
    ok = !!user?.picture && new URL(user.picture).hostname === "lh3.googleusercontent.com";
  } catch {
    ok = false;
  }
  if (ok) {
    const img = h("img", { src: user.picture, alt: "", width: size, height: size, referrerpolicy: "no-referrer", decoding: "async" });
    img.addEventListener("error", () => img.remove());
    wrap.appendChild(img);
  }
  return wrap;
}

/** @param {HTMLElement} el */
export function renderHeader(el) {
  /** @type {((n: number) => void) | null} */
  let setBell = null;
  onUnreadChange((n) => setBell?.(n));
  const draw = () => {
    const cfg = getConfig();
    const user = getUser();
    const brand = h(
      "a",
      { href: "/", class: "brand", "aria-label": t("header.home") },
      icon("logo", { size: 26, cls: "brand__mark" }),
      h("span", { class: "brand__name" }, brandName(cfg) || t("app.name")),
      mockMode ? h("span", { class: "badge badge--mock" }, t("header.mock")) : null,
    );

    let right;
    if (user) {
      const panel = h(
        "div",
        { class: "menu__panel", id: "user-menu", hidden: true },
        h(
          "div",
          { class: "menu__who" },
          avatar(user, 40),
          h(
            "div",
            null,
            h("p", { class: "menu__name" }, user.name || user.email),
            user.guest ? h("p", { class: "menu__email" }, t("header.guestNotes")) : h("p", { class: "menu__email" }, ltr(user.email)),
          ),
        ),
        user.guest
          ? h("button", { type: "button", class: "menu__item", onclick: () => renameGuest() }, icon("user", { size: 18 }), t("header.rename"))
          : null,
        user.guest
          ? h(
              "button",
              { type: "button", class: "menu__item menu__item--stack", onclick: () => goToLogin() },
              h("span", { class: "menu__item-row" }, icon("user", { size: 18 }), t("header.signInGoogle")),
              h("span", { class: "menu__hint" }, t("header.signInHint")),
            )
          : null,
        !user.guest && (user.role === "host" || user.role === "editor")
          ? h("a", { href: "/links", class: "menu__item" }, icon("link", { size: 18 }), t("header.links"))
          : null,
        user.role === "host"
          ? h("a", { href: "/admin", class: "menu__item" }, icon("settings", { size: 18 }), t("header.settings"))
          : null,
        languageItem("menu__item"),
        h(
          "button",
          {
            type: "button",
            class: "menu__item",
            onclick: async () => {
              if (user.guest && !confirm(t("header.guestSignOutConfirm"))) return;
              try {
                // This device should stop getting this person's notifications.
                await disablePush().catch(() => {});
                await signOut();
                toast(t("header.signedOut"), { kind: "ok" });
              } catch (e) {
                toastError(e);
              }
            },
          },
          icon("logout", { size: 18 }),
          t("header.signOut"),
        ),
      );
      const btn = h(
        "button",
        { type: "button", class: "menu__btn", "aria-haspopup": "true", "aria-expanded": "false", "aria-controls": "user-menu", "aria-label": t("header.account", { name: user.name || user.email }) },
        avatar(user, 32),
      );
      const close = () => {
        panel.hidden = true;
        btn.setAttribute("aria-expanded", "false");
        document.removeEventListener("click", outside, true);
        document.removeEventListener("keydown", onKey);
      };
      const outside = (e) => {
        if (!panel.contains(e.target) && !btn.contains(e.target)) close();
      };
      const onKey = (e) => {
        if (e.key === "Escape") {
          close();
          btn.focus();
        }
      };
      btn.addEventListener("click", () => {
        if (!panel.hidden) return close();
        panel.hidden = false;
        btn.setAttribute("aria-expanded", "true");
        document.addEventListener("click", outside, true);
        document.addEventListener("keydown", onKey);
      });
      panel.addEventListener("click", (e) => {
        if (e.target instanceof Element && e.target.closest(".menu__item")) close();
      });
      right = h("div", { class: "menu" }, btn, panel);
    } else {
      right = h(
        "button",
        { type: "button", class: "btn btn--ghost btn--sm", onclick: () => goToLogin() },
        icon("user", { size: 18 }),
        t("header.signIn"),
        h("span", { class: "hide-narrow" }, t("header.withGoogle")),
      );
    }
    const b = user ? bell() : null;
    setBell = b ? b.set : null;
    mount(el, h("div", { class: "app-header__inner" }, brand, h("div", { class: "app-header__actions" }, b?.el ?? null, right)));
    document.title = brandName(cfg) ? t("app.titleWith", { name: brandName(cfg) }) : t("app.name");
  };
  draw();
  onUserChange(draw);
}
