// Any path the router does not know.
import { h } from "../dom.js";
import { t } from "../i18n.js";
import { emptyState } from "../ui/feedback.js";

/** @param {HTMLElement} root */
export function renderNotFound(root) {
  root.appendChild(
    h(
      "div",
      { class: "page" },
      emptyState({
        icon: "alert",
        title: t("notFound.title"),
        text: t("notFound.text"),
        action: h("a", { href: "/", class: "btn btn--primary" }, t("notFound.home")),
      }),
    ),
  );
}
