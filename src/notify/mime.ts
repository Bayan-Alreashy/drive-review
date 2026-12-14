import { b64urlEncode, randomId } from "../core/crypto";
import { htmlAttrs, type Lang } from "../core/i18n";
import { cleanText, DEFAULT_TITLE, DEFAULT_TITLES, lineFor, summaryOf, urlFor, type NotifView } from "./text";

/**
 * RFC 2822 / MIME message for the Gmail API: UTF-8 subject as RFC 2047 encoded-words,
 * multipart/alternative (plain text + HTML in the recipient's language and direction, both base64), one-click unsubscribe headers
 * (RFC 8058). Pure: no I/O.
 */

const enc = new TextEncoder();

/** Plain base64 (not url-safe) of bytes. */
function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

/** Strict enough for header use: no spaces, quotes, angle brackets, commas or line breaks. */
const ADDRESS_RE = /^[A-Za-z0-9.!#$%&*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/;
export const isMailAddress = (v: unknown): v is string => typeof v === "string" && v.length <= 254 && ADDRESS_RE.test(v);

/**
 * RFC 2047 "B" encoded-words, each at most 75 characters, never splitting a character.
 * Plain printable ASCII is returned as is. Several words are folded with CRLF + space.
 */
export function encodeWord(text: string, always = false): string {
  const s = text.replace(/[\r\n]+/g, " ");
  if (!always && /^[\x20-\x7e]*$/.test(s) && s.length <= 70) return s;
  const words: number[][] = [];
  let cur: number[] = [];
  // 45 bytes -> 60 base64 chars; "=?UTF-8?B?" + "?=" adds 12: 72 <= 75.
  for (const ch of s) {
    const bytes = [...enc.encode(ch)];
    if (cur.length + bytes.length > 45) {
      words.push(cur.slice());
      cur = [];
    }
    cur.push(...bytes);
  }
  if (cur.length || !words.length) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${b64(new Uint8Array(w))}?=`).join("\r\n ");
}

function base64Body(text: string): string {
  return (b64(enc.encode(text)).match(/.{1,76}/g) ?? [""]).join("\r\n");
}

export interface MailInput {
  fromName: string;
  fromAddress: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** https URL; goes in List-Unsubscribe (one-click POST target too). */
  unsubscribeUrl: string;
  date?: Date;
}

/** The full message with CRLF line endings. Throws on an address or URL that is unsafe in a header. */
export function buildMessage(m: MailInput): string {
  if (!isMailAddress(m.fromAddress) || !isMailAddress(m.to)) throw new Error("Bad mail address");
  const unsub = new URL(m.unsubscribeUrl);
  if (unsub.protocol !== "https:" || /[\s<>]/.test(m.unsubscribeUrl)) throw new Error("Bad unsubscribe URL");
  const boundary = `b_${randomId(12)}`;
  const date = (m.date ?? new Date()).toUTCString().replace(/GMT$/, "+0000");
  const fromName = cleanText(m.fromName, 80) || DEFAULT_TITLE;
  const headers = [
    // Always encoded: a raw "Smith, Jones" or "A <B>" would parse as other mailboxes.
    `From: ${encodeWord(fromName, true)} <${m.fromAddress}>`,
    `To: <${m.to}>`,
    // The subject comes from summaryOf: keep its isolates around names.
    `Subject: ${encodeWord(cleanText(m.subject, 300, true))}`,
    `Date: ${date}`,
    "MIME-Version: 1.0",
    `List-Unsubscribe: <${unsub.href}>`,
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    "Auto-Submitted: auto-generated",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", base64Body(body)].join("\r\n");
  return [...headers, "", part("text/plain", m.text), part("text/html", m.html), `--${boundary}--`, ""].join("\r\n");
}

/** Gmail API `raw`: base64url of the whole message. */
export function toRaw(message: string): string {
  return b64urlEncode(enc.encode(message));
}

// ---- Content ----

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

const EMAIL_TEXT: Record<Lang, { open: string; stop: string }> = {
  ar: { open: "افتح الملاحظات", stop: "إيقاف رسائل البريد" },
  en: { open: "Open the notes", stop: "Stop these emails" },
};

/**
 * Email for one recipient's pending rows (notes_added / edits_done), in `lang`. Names and session
 * names are escaped; no note text exists in the rows to begin with.
 */
export function composeEmail(rows: NotifView[], origin: string, unsubscribeUrl: string, company: string, lang: Lang = "ar"): EmailContent {
  const T = EMAIL_TEXT[lang];
  const rtl = lang === "ar";
  const subject = summaryOf(rows, lang).text;
  const items = rows.map((r) => ({ line: lineFor(r, lang), url: new URL(urlFor(r), origin).href }));
  const title = cleanText(company, 80) || DEFAULT_TITLES[lang];
  const text = [
    ...items.flatMap((i) => [i.line, i.url, ""]),
    "—",
    `${title}`,
    `${T.stop}: ${unsubscribeUrl}`,
  ].join("\n");
  const btn =
    "display:inline-block;padding:10px 18px;background:#1a73e8;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px";
  const html = [
    `<!DOCTYPE html><html ${htmlAttrs(lang)}><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    `<body dir="${rtl ? "rtl" : "ltr"}" style="margin:0;padding:24px;background:#f4f4f5;font-family:Tahoma,Arial,sans-serif;direction:${rtl ? "rtl" : "ltr"};text-align:${rtl ? "right" : "left"};color:#1f2937">`,
    '<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:10px;padding:24px">',
    `<p style="margin:0 0 20px;font-size:13px;color:#6b7280">${escapeHtml(title)}</p>`,
    ...items.map(
      (i) =>
        `<p style="margin:0 0 10px;font-size:16px;line-height:1.6">${escapeHtml(i.line)}</p>` +
        `<p style="margin:0 0 24px"><a href="${escapeHtml(i.url)}" style="${btn}">${T.open}</a></p>`,
    ),
    '<hr style="border:none;border-top:1px solid #e5e7eb;margin:8px 0 16px">',
    `<p style="margin:0;font-size:12px;color:#6b7280"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#6b7280">${T.stop}</a></p>`,
    "</div></body></html>",
  ].join("");
  return { subject, text, html };
}
