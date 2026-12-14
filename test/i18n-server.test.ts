// Server-made text per language: notification lines, emails and push texts follow the recipient's saved
// language (users.lang, else the instance default); link previews and the unsubscribe page for unknown
// people use the instance default the host sets in admin.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { deliver } from "../src/notify/deliver";
import { composeEmail } from "../src/notify/mime";
import { lineFor, summaryOf, type NotifView } from "../src/notify/text";
import { unsubToken } from "../src/notify/unsub";
import { previewDescription } from "../src/og";
import { call, loginAs, type Jar } from "./helpers";
import { configureGoogle, connectGmail, decodeRaw, mimeParts, mockGoogle, resetNotify, seedUser, T0, type FakeGoogle } from "./notify-helpers";

const F = "folderLangAAAAAAAAA";
const row = (o: Partial<NotifView> = {}): NotifView => ({ kind: "notes_added", folderId: F, folderName: "Spring ad", videoId: null, actors: ["Layla"], count: 3, ...o });

const put = (path: string, jar: Jar, body: unknown) => call(path, { method: "PUT", jar, body: JSON.stringify(body) });

async function pending(id: string, userId: string) {
  await env.DB.prepare(
    `INSERT INTO notifications (id, user_id, kind, folder_id, folder_name, actors, count, created_at, folder_link, email_state)
     VALUES (?, ?, 'notes_added', ?, 'Spring ad', '["Layla"]', 3, ?, 1, 'pending')`,
  )
    .bind(id, userId, F, T0 - 60)
    .run();
}

/** The decoded Subject header of a Gmail `raw`. */
function subjectOf(raw: string): string {
  const msg = decodeRaw(raw);
  const s = /^Subject: (.+(?:\r\n .+)*)$/m.exec(msg)![1]!;
  if (!s.startsWith("=?UTF-8?B?")) return s;
  const bytes = s.split("\r\n ").flatMap((w) => [...Uint8Array.from(atob(/=\?UTF-8\?B\?(.+)\?=/.exec(w)![1]!), (ch) => ch.charCodeAt(0))]);
  return new TextDecoder().decode(new Uint8Array(bytes));
}

beforeEach(async () => {
  await resetNotify();
  await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(SETTING.defaultLang).run();
  invalidateSettingsCache();
});
afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

describe("notification text", () => {
  it("writes English lines and summaries", () => {
    expect(lineFor(row(), "en")).toBe('\u2068Layla\u2069 added 3 notes to session "\u2068Spring ad\u2069"');
    expect(lineFor(row({ count: 1, actors: ["Layla", "Sami", "Omar"] }), "en")).toBe('\u2068Layla\u2069, \u2068Sami\u2069 and others added 1 note to session "\u2068Spring ad\u2069"');
    expect(lineFor(row({ kind: "edits_done", folderName: null }), "en")).toBe('Notes done on session "untitled"');
    expect(lineFor(row({ kind: "reply", actors: ["Sami"], snippet: "Cut it" }), "en")).toBe('\u2068Sami\u2069 replied to your note: "\u2068Cut it\u2069"');
    expect(summaryOf([row(), row({ folderId: "folderOtherAAAAAAAA" })], "en").text).toBe("Notes added to 2 sessions");
    expect(summaryOf([row(), row({ kind: "reply" })], "en").text).toBe("You have 2 new notifications");
    expect(summaryOf([], "en").text).toBe("You have a new notification");
  });

  it("keeps Arabic as the default", () => {
    expect(lineFor(row())).toBe('أضاف \u2068Layla\u2069 3 ملاحظات على جلسة "\u2068Spring ad\u2069"');
    expect(summaryOf([])).toEqual({ text: "لديك إشعار جديد", url: "/notifications" });
  });

  it("builds the email in the recipient's language and direction", () => {
    const en = composeEmail([row()], "https://r.example", "https://r.example/u/x", "", "en");
    expect(en.subject).toBe('\u2068Layla\u2069 added 3 notes to session "\u2068Spring ad\u2069"');
    expect(en.html).toContain('<html lang="en" dir="ltr">');
    expect(en.html).toContain("direction:ltr;text-align:left");
    expect(en.html).toContain(">Open the notes</a>");
    expect(en.text).toContain("Stop these emails: https://r.example/u/x");
    expect(en.text).toContain("Review tool");
    const ar = composeEmail([row()], "https://r.example", "https://r.example/u/x", "");
    expect(ar.html).toContain('<html lang="ar" dir="rtl">');
    expect(ar.html).toContain(">افتح الملاحظات</a>");
  });
});

describe("emails by the recipient's language", () => {
  let g: FakeGoogle;
  beforeEach(async () => {
    await configureGoogle();
    await connectGmail();
    g = mockGoogle();
  });

  it("uses users.lang, else the instance default", async () => {
    await seedUser("u-ar", "ar@example.test", "Arabic reader");
    await seedUser("u-en", "en@example.test", "English reader");
    await seedUser("u-none", "none@example.test", "Never chose");
    await env.DB.prepare("UPDATE users SET lang = 'ar' WHERE id = 'u-ar'").run();
    await env.DB.prepare("UPDATE users SET lang = 'en' WHERE id = 'u-en'").run();
    await pending("n".repeat(22), "u-ar");
    await pending("m".repeat(22), "u-en");
    await pending("k".repeat(22), "u-none");

    await deliver(env, T0);
    const byTo = new Map(g.emails.map((raw) => [/^To: <([^>]+)>$/m.exec(decodeRaw(raw))![1]!, raw]));
    expect(subjectOf(byTo.get("ar@example.test")!)).toBe('أضاف \u2068Layla\u2069 3 ملاحظات على جلسة "\u2068Spring ad\u2069"');
    expect(subjectOf(byTo.get("en@example.test")!)).toBe('\u2068Layla\u2069 added 3 notes to session "\u2068Spring ad\u2069"');
    expect(subjectOf(byTo.get("none@example.test")!)).toBe('أضاف \u2068Layla\u2069 3 ملاحظات على جلسة "\u2068Spring ad\u2069"');
    const [, html] = mimeParts(decodeRaw(byTo.get("en@example.test")!));
    expect(html!.body).toContain('dir="ltr"');
  });

  it("people who never chose get the instance default", async () => {
    await setSetting(env, SETTING.defaultLang, "en");
    await seedUser("u-none", "none@example.test", "Never chose");
    await pending("k".repeat(22), "u-none");
    await deliver(env, T0);
    expect(subjectOf(g.emails[0]!)).toBe('\u2068Layla\u2069 added 3 notes to session "\u2068Spring ad\u2069"');
  });
});

describe("account language", () => {
  it("PUT /api/me/lang saves it; /api/me shows it; push texts follow it", async () => {
    const jar = await loginAs({ sub: "u-switch", email: "switch@example.test", name: "Switcher" });
    let me = (await (await call("/api/me", { jar })).json()) as { user: { lang: string | null } };
    expect(me.user.lang).toBeNull();

    // No notifications yet: the fallback push text, in the instance default (Arabic).
    let latest = (await (await call("/api/notifications/latest", { jar })).json()) as { title: string; body: string };
    expect(latest).toMatchObject({ title: "أداة المراجعة", body: "لديك إشعار جديد" });

    expect((await put("/api/me/lang", jar, { lang: "fr" })).status).toBe(422);
    expect((await put("/api/me/lang", new Map(), { lang: "en" })).status).toBe(401);
    const r = await put("/api/me/lang", jar, { lang: "en" });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ lang: "en" });
    me = (await (await call("/api/me", { jar })).json()) as { user: { lang: string | null } };
    expect(me.user.lang).toBe("en");

    latest = (await (await call("/api/notifications/latest", { jar })).json()) as { title: string; body: string };
    expect(latest).toMatchObject({ title: "Review tool", body: "You have a new notification" });
    await env.DB.prepare(
      `INSERT INTO notifications (id, user_id, kind, folder_id, folder_name, actors, count, created_at, folder_link)
       VALUES (?, 'u-switch', 'notes_added', ?, 'Spring ad', '["Layla"]', 2, 100, 1)`,
    )
      .bind("p".repeat(22), F)
      .run();
    latest = (await (await call("/api/notifications/latest", { jar })).json()) as { title: string; body: string };
    expect(latest.body).toBe('\u2068Layla\u2069 added 2 notes to session "\u2068Spring ad\u2069"');
    const list = (await (await call("/api/notifications", { jar })).json()) as { notifications: { text: string }[] };
    expect(list.notifications[0]!.text).toBe('\u2068Layla\u2069 added 2 notes to session "\u2068Spring ad\u2069"');
  });

  it("a guest's language and default name follow the device", async () => {
    await setSetting(env, SETTING.guestNameRequired, "0");
    const jar: Jar = new Map();
    const r = await call("/api/guest", { method: "POST", jar, body: JSON.stringify({ lang: "en" }) });
    expect(r.status).toBe(201);
    const { user } = (await r.json()) as { user: { id: string; name: string } };
    expect(user.name).toBe("Guest");
    expect(await env.DB.prepare("SELECT lang FROM users WHERE id = ?").bind(user.id).first("lang")).toBe("en");
  });

  it("the unsubscribe page uses the person's language, else the instance default", async () => {
    await seedUser("u-en", "en@example.test", "English reader");
    await env.DB.prepare("UPDATE users SET lang = 'en' WHERE id = 'u-en'").run();
    const page = await (await call(`/u/${await unsubToken(env, "u-en")}`)).text();
    expect(page).toContain('<html lang="en" dir="ltr">');
    expect(page).toContain("Stop emails");
    await setSetting(env, SETTING.defaultLang, "en");
    const bad = await call("/u/nonsense");
    expect(bad.status).toBe(404);
    expect(await bad.text()).toContain("This link isn't valid");
  });
});

describe("instance default (admin)", () => {
  it("PATCH /api/admin/settings sets defaultLang (ar | en only)", async () => {
    const jar = await loginAs({ sub: "u-host-lang", email: "host-lang@example.test", role: "host" });
    const patch = (body: unknown) => call("/api/admin/settings", { method: "PATCH", jar, body: JSON.stringify(body) });
    expect(((await (await call("/api/admin/settings", { jar })).json()) as { defaultLang: string }).defaultLang).toBe("ar");
    expect((await patch({ defaultLang: "fr" })).status).toBe(422);
    const r = await patch({ defaultLang: "en" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { defaultLang: string }).defaultLang).toBe("en");
  });

  it("link previews describe the video in the instance language", () => {
    expect(previewDescription("ar", "شركة")).toBe("مراجعة فيديو · شركة");
    expect(previewDescription("en", "Acme")).toBe("Video review · Acme");
    expect(previewDescription("en", "")).toBe("Video review");
  });
});
