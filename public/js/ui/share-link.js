// "Share link" on the folder and watch pages: the phone's share sheet where there is one, else the
// link is copied ("Link copied"). The link is the clean /f/<id> or /v/<id> (no time, folder or message).
import { h } from "../dom.js";
import { icon } from "../icons.js";
import { t } from "../i18n.js";
import { copyText, toast } from "./feedback.js";
import { shareOrCopy } from "../share-url.js";

/**
 * @param {() => string} getUrl  the full link to share @param {() => string} getTitle
 * @param {{ cls?: string }} [o]
 */
export function shareLinkButton(getUrl, getTitle, o = {}) {
  return h(
    "button",
    {
      type: "button",
      class: o.cls ?? "btn btn--secondary btn--sm",
      onclick: async () => {
        const nav = /** @type {any} */ (navigator);
        const r = await shareOrCopy(
          { url: getUrl(), title: getTitle() },
          {
            share: typeof nav.share === "function" ? (d) => nav.share(d) : undefined,
            copy: copyText,
            coarse: matchMedia("(pointer: coarse)").matches,
          },
        );
        if (r === "copied") toast(t("share.copied"), { kind: "ok" });
        if (r === "failed") toast(t("common.copyFailed"), { kind: "error" });
      },
    },
    icon("share", { size: 18 }),
    h("span", null, t("share.button")),
  );
}
