// Interface strings. One catalogue per language (js/lang/ar.js, js/lang/en.js) and t(key, params).
//
// - Values are strings with {name} placeholders, or plural objects
//   { zero?, one, two?, few?, many?, other } chosen with Intl.PluralRules for the language
//   (Arabic uses all six; English one/other). `zero`, when present, wins for 0 in any language.
// - A key missing in the active language falls back to English, then to the key itself.
// - The language is chosen per device: localStorage["dr.lang"], else navigator.language
//   (ar* → Arabic, anything else → English). js/lang-switch.js changes it.
import ar from "./lang/ar.js";
import en from "./lang/en.js";

/** @typedef {"ar" | "en"} Lang */

export const LANGS = /** @type {const} */ (["ar", "en"]);
export const CATALOGUES = { ar, en };
export const LANG_KEY = "dr.lang";

/** @param {unknown} v @returns {Lang | null} */
export function normLang(v) {
  return v === "ar" || v === "en" ? v : null;
}

/** ar* → "ar", anything else (including nothing) → "en". @param {unknown} tag @returns {Lang} */
export function langFromNavigator(tag) {
  return String(tag ?? "").trim().toLowerCase().startsWith("ar") ? "ar" : "en";
}

/** @returns {Lang} */
function detect() {
  try {
    const saved = normLang(globalThis.localStorage?.getItem(LANG_KEY));
    if (saved) return saved;
  } catch {
    /* storage blocked */
  }
  return langFromNavigator(globalThis.navigator?.language);
}

/** @type {Lang} */
let current = detect();

/** The active language. */
export const getLang = () => current;
/** Text direction of the active language. */
export const getDir = () => (current === "ar" ? "rtl" : "ltr");
/** BCP 47 locale for Intl (Western digits are asked for separately, see format.js). */
export const getLocale = () => current;

/** Switch the in-memory language only (tests; the page uses js/lang-switch.js). @param {Lang} l */
export function useLang(l) {
  current = normLang(l) ?? "ar";
}

/** <html lang dir> for the active language. */
export function applyDocumentLang(doc = globalThis.document) {
  if (!doc?.documentElement) return;
  doc.documentElement.lang = current;
  doc.documentElement.dir = getDir();
}

const rulesCache = new Map();
/** @param {string} l */
function rules(l) {
  let r = rulesCache.get(l);
  if (!r) rulesCache.set(l, (r = new Intl.PluralRules(l)));
  return r;
}

/** @param {string} s @param {Record<string, unknown> | undefined} p */
function fill(s, p) {
  if (!p) return s;
  return s.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(p, k) ? String(p[k]) : m));
}

/**
 * Text for `key` in language `l` (no global state; used by t() and the tests).
 * @param {Lang} l @param {string} key @param {Record<string, unknown>} [params]
 */
export function translate(l, key, params) {
  let lang = l;
  const own = CATALOGUES[l];
  let v = own && Object.prototype.hasOwnProperty.call(own, key) ? own[key] : undefined;
  if (v === undefined && Object.prototype.hasOwnProperty.call(en, key)) {
    v = en[key];
    lang = "en";
  }
  if (v === undefined) return key;
  if (typeof v === "object" && v) {
    const n = Number(params?.n ?? 0);
    const forms = /** @type {Record<string, string>} */ (v);
    v = n === 0 && forms.zero !== undefined ? forms.zero : forms[rules(lang).select(n)] ?? forms.other;
  }
  return fill(String(v), params);
}

/**
 * Interface text in the active language.
 * @param {string} key @param {Record<string, unknown>} [params] e.g. { n: 3 } for plurals, { name: "…" }
 */
export function t(key, params) {
  return translate(current, key, params);
}

/** Text for an ApiError (or any error with a `code`, see docs/API.md). */
export function errorText(err) {
  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
  return /^[a-z_]+$/.test(code) && Object.prototype.hasOwnProperty.call(en, `err.${code}`) ? t(`err.${code}`) : t("err.internal");
}

/** Text for the `login_error` query value set by /auth/callback. */
export function loginErrorText(reason) {
  const r = String(reason ?? "");
  return /^[a-z_]+$/.test(r) && Object.prototype.hasOwnProperty.call(en, `login.${r}`) ? t(`login.${r}`) : t("login.token");
}
