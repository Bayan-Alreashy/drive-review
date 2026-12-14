// Interface strings (public/js/i18n.js and public/js/lang/*.js): t(), plurals, fallbacks, and that the
// two catalogues, the pages and the service worker agree. Pure: no DOM.
import { describe, it, expect, afterEach } from "vitest";
import { translate, langFromNavigator, errorText, loginErrorText, useLang, t, getDir } from "../public/js/i18n.js";
import ar from "../public/js/lang/ar.js";
import en from "../public/js/lang/en.js";
import swSource from "../public/sw.js?raw";

/** Every front-end file as text, to find the keys they use. */
const SOURCES = /** @type {Record<string, string>} */ (
  import.meta.glob(["../public/**/*.js", "../public/**/*.html", "!../public/js/lang/*.js"], { query: "?raw", import: "default", eager: true })
);

afterEach(() => useLang("ar"));

const placeholders = (v) =>
  [...new Set((typeof v === "object" ? Object.values(v).join(" ") : v).match(/\{\w+\}/g) ?? [])].filter((p) => p !== "{n}").sort();

describe("t()", () => {
  it("fills {placeholders} and leaves unknown ones", () => {
    expect(translate("en", "app.titleWith", { name: "Campaign" })).toBe("Campaign · Video review");
    expect(translate("ar", "app.titleWith", { name: "حملة" })).toBe("حملة · مراجعة الفيديو");
    expect(translate("en", "watch.position", { index: 2 })).toBe(" · Video 2 of {total}");
    expect(translate("en", "app.name", { unused: 1 })).toBe("Video review");
  });

  it("uses the active language", () => {
    useLang("en");
    expect(t("compose.send")).toBe("Send");
    expect(getDir()).toBe("ltr");
    useLang("ar");
    expect(t("compose.send")).toBe("أرسل");
    expect(getDir()).toBe("rtl");
  });

  it("picks Arabic plural forms with Intl.PluralRules (zero, one, two, few, many, other)", () => {
    const n = (k, x) => translate("ar", k, { n: x });
    expect([0, 1, 2, 3, 10, 11, 99, 100, 101, 102, 103, 111].map((x) => n("count.notes", x))).toEqual([
      "لا ملاحظات",
      "ملاحظة واحدة",
      "ملاحظتان",
      "3 ملاحظات",
      "10 ملاحظات",
      "11 ملاحظة",
      "99 ملاحظة",
      "100 ملاحظة",
      "101 ملاحظة",
      "102 ملاحظة",
      "103 ملاحظات",
      "111 ملاحظة",
    ]);
    expect(n("watch.doneOf", 2).replace("{total}", "6")).toBe("أُنجز تعديلان من 6");
  });

  it("matches the Arabic counted nouns the app used before (byte for byte, 0 to 300)", () => {
    // The pre-catalogue format.js rule: 0, 1, 2 own forms; n % 100 in 3..10 plural; else singular.
    const old = (x, f) => (x === 0 ? f.zero : x === 1 ? f.one : x === 2 ? f.two : x % 100 >= 3 && x % 100 <= 10 ? `${x} ${f.few}` : `${x} ${f.many}`);
    const forms = {
      "count.notes": { zero: "لا ملاحظات", one: "ملاحظة واحدة", two: "ملاحظتان", few: "ملاحظات", many: "ملاحظة" },
      "count.open": { zero: "لا مفتوحة", one: "ملاحظة مفتوحة", two: "ملاحظتان مفتوحتان", few: "ملاحظات مفتوحة", many: "ملاحظة مفتوحة" },
      "count.videos": { zero: "لا فيديوهات", one: "فيديو واحد", two: "فيديوهان", few: "فيديوهات", many: "فيديو" },
      "count.replies": { zero: "لا ردود", one: "ردّ واحد", two: "ردّان", few: "ردود", many: "ردّاً" },
      "count.devices": { zero: "لا أجهزة", one: "جهاز واحد", two: "جهازان", few: "أجهزة", many: "جهازاً" },
      "count.links": { zero: "لا روابط", one: "رابط واحد", two: "رابطان", few: "روابط", many: "رابطاً" },
    };
    for (const [key, f] of Object.entries(forms)) {
      for (let x = 0; x <= 300; x++) expect(translate("ar", key, { n: x }), `${key} ${x}`).toBe(old(x, f));
    }
    // watch.js doneText: «أُنجز تعديلان من 6» for 1..total-1.
    const oldDone = (d, total) =>
      d === 1 ? `أُنجز تعديل واحد من ${total}` : d === 2 ? `أُنجز تعديلان من ${total}` : d % 100 >= 3 && d % 100 <= 10 ? `أُنجزت ${d} تعديلات من ${total}` : `أُنجز ${d} تعديلاً من ${total}`;
    for (let d = 1; d < 250; d++) expect(translate("ar", "watch.doneOf", { n: d, total: 250 })).toBe(oldDone(d, 250));
  });

  it("uses English one/other, and `zero` for 0", () => {
    expect([0, 1, 2, 21].map((x) => translate("en", "count.notes", { n: x }))).toEqual(["No notes", "1 note", "2 notes", "21 notes"]);
    expect(translate("en", "watch.doneOf", { n: 1, total: 4 })).toBe("1 of 4 done");
  });

  it("falls back to English, then to the key", () => {
    en["test.onlyEnglish"] = "Only in English";
    try {
      expect(translate("ar", "test.onlyEnglish")).toBe("Only in English");
    } finally {
      delete en["test.onlyEnglish"];
    }
    expect(translate("ar", "no.such.key")).toBe("no.such.key");
    expect(translate("en", "no.such.key", { n: 2 })).toBe("no.such.key");
    // Never reads inherited properties.
    expect(translate("en", "constructor")).toBe("constructor");
  });

  it("maps API error codes and sign-in errors", () => {
    useLang("en");
    expect(errorText({ code: "network" })).toBe(en["err.network"]);
    expect(errorText({ code: "http_502" })).toBe(en["err.internal"]);
    expect(errorText(null)).toBe(en["err.internal"]);
    expect(loginErrorText("cancelled")).toBe(en["login.cancelled"]);
    expect(loginErrorText("whatever")).toBe(en["login.token"]);
    useLang("ar");
    expect(translate("ar", "links.err.not_shared")).toBe("تعذّر فتح هذا الرابط. اطلب المساعدة ممن أرسل لك الرابط.");
    expect(translate("en", "links.err.not_shared")).toBe("Couldn't open this link. Ask whoever sent you the link.");
    expect(errorText({ code: "not_shared" })).toBe("تعذّر فتح هذا الملف. اطلب المساعدة ممن أرسل لك الرابط.");
  });
});

describe("device language", () => {
  it("is Arabic for ar*, English otherwise", () => {
    expect(["ar", "ar-SA", "AR-eg"].map(langFromNavigator)).toEqual(["ar", "ar", "ar"]);
    expect(["en-US", "fr", "", undefined, null, "arn"].map(langFromNavigator)).toEqual(["en", "en", "en", "en", "en", "ar"]);
  });
});

describe("catalogues", () => {
  it("have the same keys", () => {
    expect(Object.keys(en).filter((k) => !(k in ar))).toEqual([]);
    expect(Object.keys(ar).filter((k) => !(k in en))).toEqual([]);
  });

  it("agree on plural shape and placeholders", () => {
    for (const k of Object.keys(ar)) {
      expect(typeof ar[k], k).toBe(typeof en[k]);
      expect(placeholders(ar[k]), k).toEqual(placeholders(en[k]));
      if (typeof ar[k] === "object") {
        expect(ar[k].other, k).toBeTypeOf("string");
        expect(en[k].other, k).toBeTypeOf("string");
        for (const form of ["zero", "one", "two", "few", "many"]) if (form in ar[k]) expect(ar[k][form], `${k}.${form}`).toBeTypeOf("string");
      } else {
        expect(ar[k].length, k).toBeGreaterThan(0);
        expect(en[k].length, k).toBeGreaterThan(0);
      }
    }
  });

  it("contain every key the pages use", () => {
    const used = new Set();
    for (const [file, src] of Object.entries(SOURCES)) {
      for (const m of src.matchAll(/\b(?:t|tr)\(\s*"([a-zA-Z0-9_.]+)"/g)) used.add(`${m[1]} (${file})`);
      for (const m of src.matchAll(/data-i18n="([^"]+)"/g)) used.add(`${m[1]} (${file})`);
      for (const m of src.matchAll(/data-i18n-attr="([^"]+)"/g)) for (const p of m[1].split(";")) used.add(`${p.split(":")[1]} (${file})`);
    }
    expect(used.size).toBeGreaterThan(400);
    const missing = [...used].filter((u) => !(u.split(" ")[0] in en));
    expect(missing).toEqual([]);
  });

  it("the service worker's push texts are the catalogue's", () => {
    for (const [lang, cat] of [["ar", ar], ["en", en]]) {
      const line = new RegExp(`${lang}: \\{ title: "([^"]*)", signIn: "([^"]*)", fallback: "([^"]*)" \\}`).exec(swSource);
      expect(line, lang).not.toBeNull();
      expect(line.slice(1)).toEqual([cat["push.title"], cat["push.signIn"], cat["push.fallback"]]);
    }
  });
});
