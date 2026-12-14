import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { b64urlDecode, b64urlEncode } from "../src/core/crypto";
import { actorsText, countNotes, countSessions, iso, lineFor, snippetOf, summaryOf, urlFor, type NotifView } from "../src/notify/text";
import { buildMessage, composeEmail, encodeWord, escapeHtml, isMailAddress, toRaw } from "../src/notify/mime";
import { unsubToken, verifyUnsubToken } from "../src/notify/unsub";
import { isAllowedEndpoint, vapidJwt, vapidSubject } from "../src/notify/push";
import { decodeRaw, mimeParts, vapidKeys } from "./notify-helpers";

const v = (o: Partial<NotifView>): NotifView => ({
  kind: "notes_added",
  folderId: "folderAAAAAAAAAAAA",
  folderName: "جلسة أ",
  videoId: null,
  actors: ["ليلى"],
  count: 4,
  ...o,
});

describe("notification text keeps names in order (Unicode isolates)", () => {
  const FSI = "\u2068";
  const PDI = "\u2069";

  it("iso wraps a value in FSI … PDI", () => {
    expect(iso("Layla")).toBe(`${FSI}Layla${PDI}`);
  });

  it("isolates every name, folder name and snippet in English", () => {
    const en = lineFor(v({ actors: ["ليلى", "Sami"], folderName: "تصوير المنتج" }), "en");
    expect(en).toBe(`${FSI}ليلى${PDI} and ${FSI}Sami${PDI} added 4 notes to session "${FSI}تصوير المنتج${PDI}"`);
    expect(lineFor(v({ kind: "reply", actors: ["سامي"], snippet: "بداية ملاحظتي" }), "en")).toBe(
      `${FSI}سامي${PDI} replied to your note: "${FSI}بداية ملاحظتي${PDI}"`,
    );
    expect(lineFor(v({ kind: "edits_done", folderName: "Shoot A" }), "en")).toBe(`Notes done on session "${FSI}Shoot A${PDI}"`);
  });

  it("isolates names in Arabic too, and never the words it supplies itself", () => {
    expect(lineFor(v({ actors: ["Layla"] }))).toBe(`أضاف ${FSI}Layla${PDI} 4 ملاحظات على جلسة "${FSI}جلسة أ${PDI}"`);
    expect(actorsText([], "en")).toBe("Someone");
    expect(lineFor(v({ folderName: null }), "en")).toBe(`${FSI}ليلى${PDI} added 4 notes to session "untitled"`);
  });

  it("a name cannot smuggle in its own isolates or overrides", () => {
    expect(actorsText(["a\u2069\u202eb"], "en")).toBe(`${FSI}a b${PDI}`);
  });
});

describe("notification text", () => {
  it("counts in Arabic", () => {
    expect([1, 2, 3, 10, 11].map((n) => countNotes(n))).toEqual(["ملاحظة واحدة", "ملاحظتين", "3 ملاحظات", "10 ملاحظات", "11 ملاحظة"]);
    expect([1, 2, 3, 12].map((n) => countSessions(n))).toEqual(["جلسة واحدة", "جلستين", "3 جلسات", "12 جلسة"]);
    expect(actorsText(["ليلى"])).toBe("\u2068ليلى\u2069");
    expect(actorsText(["ليلى", "سامي", "ليلى"])).toBe("\u2068ليلى\u2069 و\u2068سامي\u2069");
    expect(actorsText(["أ", "ب", "ج"])).toBe("\u2068أ\u2069 و\u2068ب\u2069 وآخرون");
  });

  it("builds one line per kind and the right link", () => {
    expect(lineFor(v({}))).toBe('أضاف \u2068ليلى\u2069 4 ملاحظات على جلسة "\u2068جلسة أ\u2069"');
    expect(lineFor(v({ kind: "edits_done", actors: [] }))).toBe('أُنجزت التعديلات على جلسة "\u2068جلسة أ\u2069"');
    expect(lineFor(v({ kind: "reply", actors: ["سامي"], snippet: "بداية ملاحظتي" }))).toBe('\u2068سامي\u2069 ردّ على ملاحظتك: "\u2068بداية ملاحظتي\u2069"');
    expect(urlFor(v({}))).toBe("/f/folderAAAAAAAAAAAA/notes");
    expect(urlFor(v({ kind: "reply", videoId: "vidXXXXXXXXXXX" }))).toBe("/v/vidXXXXXXXXXXX");
  });

  it("summarises several sessions in one sentence", () => {
    expect(summaryOf([v({}), v({ folderId: "b", folderName: "ب" }), v({ folderId: "c" })]).text).toBe("أُضيفت ملاحظات على 3 جلسات");
    expect(summaryOf([v({ kind: "edits_done" }), v({ kind: "edits_done", folderId: "b" })]).text).toBe("أُنجزت التعديلات على جلستين");
    expect(summaryOf([v({}), v({ kind: "reply" })]).text).toBe("لديك إشعارين جديدين");
    // Same session from two scans adds up.
    expect(summaryOf([v({ count: 2 }), v({ count: 3, actors: ["سامي"] })]).text).toBe('أضاف \u2068ليلى\u2069 و\u2068سامي\u2069 5 ملاحظات على جلسة "\u2068جلسة أ\u2069"');
  });

  it("snippet is the first 40 characters on one line, without direction overrides", () => {
    const long = "أ".repeat(60);
    expect(snippetOf(long)).toBe("أ".repeat(40) + "…");
    expect(snippetOf("سطر\nثانٍ‮")).toBe("سطر ثانٍ");
    expect(snippetOf("")).toBeNull();
  });
});

describe("RFC 2822 message", () => {
  const input = {
    fromName: "شركة <المراجعة>",
    fromAddress: "host@example.test",
    to: "editor@example.test",
    subject: 'أضاف ليلى 4 ملاحظات على جلسة "تصوير المنتج الجديد للعميل الكبير جداً"',
    text: "نص",
    html: "<p>نص</p>",
    unsubscribeUrl: "https://review.example.test/u/abc.def",
    date: new Date(Date.UTC(2026, 11, 8, 10, 0, 0)),
  };

  it("encodes the subject as UTF-8 encoded-words of at most 75 characters that decode back", () => {
    const word = encodeWord(input.subject);
    const words = word.split("\r\n ");
    expect(words.length).toBeGreaterThan(1);
    let bytes: number[] = [];
    for (const w of words) {
      expect(w.length).toBeLessThanOrEqual(75);
      const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(w)!;
      expect(m).toBeTruthy();
      const chunk = Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0));
      // Each word decodes on its own (no character split across words).
      expect(() => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(chunk)).not.toThrow();
      bytes = bytes.concat([...chunk]);
    }
    expect(new TextDecoder().decode(new Uint8Array(bytes))).toBe(input.subject);
    expect(encodeWord("Hello")).toBe("Hello");
  });

  it("has the headers, CRLF line endings and both parts", () => {
    const msg = buildMessage(input);
    const [head] = msg.split("\r\n\r\n");
    expect(msg.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(head).toMatch(/^From: =\?UTF-8\?B\?.+\?= <host@example\.test>$/m);
    expect(head).toMatch(/^To: <editor@example\.test>$/m);
    expect(head).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(head).toContain("List-Unsubscribe: <https://review.example.test/u/abc.def>");
    expect(head).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(head).toContain("MIME-Version: 1.0");
    expect(head).toContain("Date: Tue, 08 Dec 2026 10:00:00 +0000");
    expect(head).toMatch(/Content-Type: multipart\/alternative; boundary="b_[A-Za-z0-9_-]+"/);
    const parts = mimeParts(msg);
    expect(parts.map((p) => p.type)).toEqual(["text/plain", "text/html"]);
    expect(parts[0]!.body).toBe("نص");
    expect(decodeRaw(toRaw(msg))).toBe(msg);
  });

  it("M-3: the From display name is always encoded, even short ASCII with specials", () => {
    const msg = buildMessage({ ...input, fromName: "Smith, Jones <Studio>" });
    const from = /^From: (.*)$/m.exec(msg)![1]!;
    expect(from).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <host@example\.test>$/);
    expect(new TextDecoder().decode(Uint8Array.from(atob(/B\?(.+)\?=/.exec(from)![1]!), (c) => c.charCodeAt(0)))).toBe("Smith, Jones <Studio>");
  });

  it("refuses header injection through addresses or the unsubscribe URL", () => {
    expect(() => buildMessage({ ...input, to: "a@example.test\r\nBcc: x@evil.test" })).toThrow();
    expect(() => buildMessage({ ...input, to: "Name <a@example.test>" })).toThrow();
    expect(() => buildMessage({ ...input, unsubscribeUrl: "http://review.example.test/u/x" })).toThrow();
    expect(() => buildMessage({ ...input, unsubscribeUrl: "https://x.test/u/a>\r\nBcc: y" })).toThrow();
    // A line break in the subject cannot start a new header.
    const msg = buildMessage({ ...input, subject: "x\r\nBcc: evil@evil.test" });
    expect(msg.split("\r\n\r\n")[0]).not.toMatch(/^Bcc:/m);
    expect(isMailAddress("a.b+c@sub.example.test")).toBe(true);
    expect(isMailAddress("no-at-sign")).toBe(false);
  });

  it("composes an RTL email with escaped names, links to the tool and the unsubscribe link, and no note text", () => {
    const rows = [
      v({ actors: ['<img src=x onerror="alert(1)">'], folderName: "<b>جلسة</b> & co" }),
      v({ kind: "edits_done", folderId: "folderBBBBBBBBBBBB", folderName: "ب" }),
    ];
    const e = composeEmail(rows, "https://review.example.test", "https://review.example.test/u/tok.mac", "شركة \"س\"");
    expect(e.subject).toBe("لديك إشعارين جديدين");
    expect(e.html).toContain('dir="rtl"');
    expect(e.html).not.toContain("<img");
    expect(e.html).not.toContain("<b>جلسة");
    expect(e.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(e.html).toContain("&lt;b&gt;جلسة&lt;/b&gt; &amp; co");
    expect(e.html).toContain('href="https://review.example.test/f/folderAAAAAAAAAAAA/notes"');
    expect(e.html).toContain('href="https://review.example.test/f/folderBBBBBBBBBBBB/notes"');
    expect(e.html).toContain("إيقاف رسائل البريد");
    expect(e.text).toContain("https://review.example.test/u/tok.mac");
    expect(escapeHtml(`<'&">`)).toBe("&lt;&#39;&amp;&quot;&gt;");
  });
});

describe("unsubscribe token", () => {
  it("round-trips and is bound to the user", async () => {
    const tok = await unsubToken(env, "1234567890");
    expect(tok).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(await verifyUnsubToken(env, tok)).toBe("1234567890");
    expect(await verifyUnsubToken(env, await unsubToken(env, "g_guestABC"))).toBe("g_guestABC");
  });

  it("rejects forged, swapped, truncated and other-key tokens", async () => {
    const tok = await unsubToken(env, "user-a");
    const [, mac] = tok.split(".");
    // Same MAC, another user.
    expect(await verifyUnsubToken(env, `${b64urlEncode(new TextEncoder().encode("user-b"))}.${mac}`)).toBeNull();
    // Flipped MAC bit.
    const bytes = b64urlDecode(mac!);
    bytes[0]! ^= 1;
    expect(await verifyUnsubToken(env, `${tok.split(".")[0]}.${b64urlEncode(bytes)}`)).toBeNull();
    expect(await verifyUnsubToken(env, tok.slice(0, -1))).toBeNull();
    expect(await verifyUnsubToken(env, "garbage")).toBeNull();
    expect(await verifyUnsubToken(env, "")).toBeNull();
    // A token made with another ENCRYPTION_KEY.
    const other = await unsubToken({ ENCRYPTION_KEY: b64urlEncode(new Uint8Array(32).fill(7)) }, "user-a");
    expect(await verifyUnsubToken(env, other)).toBeNull();
  });
});

describe("Web Push", () => {
  it("allows only https push services (SSRF)", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
      "https://web.push.apple.com/QGxyz",
    ]) {
      expect(isAllowedEndpoint(ok), ok).toBe(true);
    }
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/x",
      "https://evil.test/fcm.googleapis.com",
      "https://fcm.googleapis.com.evil.test/x",
      "https://push.services.mozilla.com/x",
      "https://evilpush.services.mozilla.com.evil.test/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://127.0.0.1/x",
      "https://localhost/x",
      "javascript:alert(1)",
      "https://fcm.googleapis.com/" + "a".repeat(1000),
      42,
      null,
    ]) {
      expect(isAllowedEndpoint(bad), String(bad)).toBe(false);
    }
  });

  it("signs an ES256 VAPID JWT with the right claims that verifies with the public key", async () => {
    const k = await vapidKeys();
    const e = { ...env, VAPID_PUBLIC: k.pub, VAPID_PRIVATE: k.priv };
    const jwt = await vapidJwt(e, "https://fcm.googleapis.com", "https://review.example.test", 1_800_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(h!)))).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(new TextDecoder().decode(b64urlDecode(p!)))).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_800_000_000 + 12 * 3600,
      sub: "https://review.example.test",
    });
    const sig = b64urlDecode(s!);
    expect(sig.length).toBe(64); // raw r||s
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k.publicKey, sig, new TextEncoder().encode(`${h}.${p}`));
    expect(ok).toBe(true);
    // The public key is a raw uncompressed P-256 point.
    expect(b64urlDecode(k.pub).length).toBe(65);
    expect(vapidSubject(null)).toMatch(/^mailto:/);
  });
});
