// Arabic-friendly search: ignores harakat, tatweel and the usual letter variants,
// so «إعلان» finds «اعلان» and «مدرسة» finds «مدرسه».

/** @param {unknown} s */
export function norm(s) {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** A short piece of `text` around the first match of the normalised query `q`. */
export function snippet(text, q, around = 40) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  // norm() keeps one character per character for Arabic letters, so indexes line up closely enough.
  const i = norm(t).indexOf(q);
  if (i < 0) return t.slice(0, around * 2);
  const start = Math.max(0, i - around);
  const end = Math.min(t.length, i + q.length + around);
  return `${start > 0 ? "…" : ""}${t.slice(start, end)}${end < t.length ? "…" : ""}`;
}

console.assert(norm("إِعْلَانُ رمضانَ") === "اعلان رمضان", "norm: harakat and hamza");
console.assert(norm("مدرسة") === norm("مدرسه"), "norm: taa marbuta");
