// Initials on a tinted circle (DESIGN.md "Note card"): one letter, one of three tints chosen from the person.
import { h } from "../dom.js";
import { t as tr } from "../i18n.js";

const TINTS = ["a", "b", "c"];

/** First letter of a name (or a question mark). */
export function initial(name) {
  const t = String(name ?? "").trim();
  return t ? Array.from(t)[0] : tr("common.unknownInitial");
}

/** Stable tint for a person: the same author always gets the same colour. */
export function tint(key) {
  let n = 0;
  for (const c of String(key ?? "")) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return TINTS[n % TINTS.length];
}

/**
 * @param {{ id?: string, name?: string } | null | undefined} person
 * @param {{ small?: boolean }} [o]
 */
export function personAvatar(person, o = {}) {
  return h("span", { class: `av av--${tint(person?.id || person?.name)}${o.small ? " av--sm" : ""}`, "aria-hidden": "true" }, initial(person?.name));
}
