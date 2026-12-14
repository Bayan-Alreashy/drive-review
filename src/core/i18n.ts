import type { Env } from "./env";
import { getSetting, SETTING } from "./settings";

/**
 * Languages of server-made text (emails, push and notification lines, the unsubscribe page, link
 * previews, per-link errors). The interface strings live in public/js/lang/*.js; these are the few
 * the server writes itself, kept next to the code that uses them as { ar, en } pairs.
 */
export type Lang = "ar" | "en";
export const LANGS: readonly Lang[] = ["ar", "en"];
export const DEFAULT_LANG: Lang = "ar";

export function normLang(v: unknown): Lang | null {
  return v === "ar" || v === "en" ? v : null;
}

/** The instance default the host sets in admin (link previews; people who never chose a language). */
export async function instanceLang(env: Env): Promise<Lang> {
  return normLang(await getSetting(env, SETTING.defaultLang)) ?? DEFAULT_LANG;
}

/** A person's saved language, else the instance default. */
export function langOr(saved: unknown, fallback: Lang): Lang {
  return normLang(saved) ?? fallback;
}

/** <html lang dir> attributes for a server-made page or email. */
export const htmlAttrs = (l: Lang) => (l === "ar" ? 'lang="ar" dir="rtl"' : 'lang="en" dir="ltr"');
