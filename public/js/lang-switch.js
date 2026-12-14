// Language switch (account menu and home page). The choice is kept on this device (localStorage);
// for someone signed in it is also saved on their account, so emails and phone notifications
// follow the language they last used (PUT /api/me/lang, docs/API.md).
import { h } from "./dom.js";
import { icon } from "./icons.js";
import { LANG_KEY, getLang, normLang, t } from "./i18n.js";
import { call } from "./net.js";
import { getUser, onUserChange } from "./session.js";

/** Save the language on the signed-in account when it differs from this device's. */
async function syncAccount() {
  const u = getUser();
  if (!u || u.lang === getLang()) return;
  try {
    await call("/api/me/lang", { method: "PUT", body: { lang: getLang() } });
    u.lang = getLang();
  } catch {
    /* next page load tries again */
  }
}

/** Keep the account's language in step with the one this device uses. */
export function startLangSync() {
  syncAccount();
  onUserChange(() => syncAccount());
}

/** Switch to `lang` and reload the page in it. @param {"ar" | "en"} lang */
export async function switchLang(lang) {
  const l = normLang(lang);
  if (!l) return;
  try {
    localStorage.setItem(LANG_KEY, l);
  } catch {
    /* storage blocked: only this page load changes */
  }
  if (getUser()) await call("/api/me/lang", { method: "PUT", body: { lang: l } }).catch(() => {});
  location.reload();
}

/** «English» in Arabic, «العربية» in English: a button that switches to the other language. */
export function languageItem(cls = "btn btn--ghost btn--sm") {
  const target = t("lang.switchToCode");
  return h(
    "button",
    { type: "button", class: cls, lang: target, title: t("lang.switchLabel"), onclick: () => switchLang(target) },
    icon("translate", { size: 18 }),
    h("span", null, t("lang.switchTo")),
  );
}
