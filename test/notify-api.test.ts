import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSetting, invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { hooks } from "../src/notify/hooks";
import { unsubToken } from "../src/notify/unsub";
import { call, configureOAuth, freezeClock, loginAs, signIn, type Jar } from "./helpers";
import notifySource from "../public/js/notify.js?raw";
import swSource from "../public/sw.js?raw";
import {
  addSubscription,
  disablePush,
  enablePush,
  mockGoogle,
  PUSH_OK,
  resetNotify,
  rows,
  seedNote,
  type FakeGoogle,
} from "./notify-helpers";

const A = "sub-na";
const B = "sub-nb";
const E = "sub-ne";
const V = "vidApiAAAAAAAAAAAA";
const F = "folderApiAAAAAAAAAA";

let a: Jar;
let b: Jar;
let ed: Jar;
const anon: Jar = new Map();

const post = (path: string, jar: Jar, body: unknown) => call(path, { method: "POST", jar, body: JSON.stringify(body) });
const put = (path: string, jar: Jar, body: unknown) => call(path, { method: "PUT", jar, body: JSON.stringify(body) });
const patch = (path: string, jar: Jar, body: unknown) => call(path, { method: "PATCH", jar, body: JSON.stringify(body) });
const del = (path: string, jar: Jar, body: unknown) => call(path, { method: "DELETE", jar, body: JSON.stringify(body) });

async function notif(id: string, userId: string, o: Record<string, unknown> = {}) {
  const r = {
    kind: "notes_added",
    folder_id: F,
    folder_name: "جلسة",
    video_id: null,
    note_id: null,
    folder_link: 1,
    actors: '["ليلى"]',
    count: 2,
    created_at: 1000,
    read_at: null,
    ...o,
  };
  await env.DB.prepare(
    "INSERT INTO notifications (id, user_id, kind, folder_id, folder_name, video_id, note_id, actors, count, created_at, read_at, folder_link) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  )
    .bind(id, userId, r.kind, r.folder_id, r.folder_name, r.video_id, r.note_id, r.actors, r.count, r.created_at, r.read_at, r.folder_link)
    .run();
}
const nid = (c: string) => c.repeat(22);

beforeEach(async () => {
  await resetNotify();
  await setSetting(env, SETTING.notesVisibility, "editors");
  disablePush();
  a = await loginAs({ sub: A, email: "na@example.test", name: "ليلى" });
  b = await loginAs({ sub: B, email: "nb@example.test", name: "سامي" });
  ed = await loginAs({ sub: E, email: "ne@example.test", name: "المحرر", role: "editor" });
});
afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

describe("sign-in required", () => {
  it("every notifications route answers 401 without a session", async () => {
    for (const [m, p] of [
      ["GET", "/api/notifications"],
      ["GET", "/api/notifications/latest"],
      ["POST", "/api/notifications/read"],
      ["GET", "/api/notify/prefs"],
      ["PUT", "/api/notify/prefs"],
      ["POST", "/api/push/subscribe"],
      ["DELETE", "/api/push/subscribe"],
    ] as const) {
      expect((await call(p, { method: m, jar: anon, body: m === "GET" ? undefined : "{}" })).status, `${m} ${p}`).toBe(401);
    }
  });
});

describe("GET /api/notifications", () => {
  it("lists only the caller's rows, newest first, with text, link and unread count", async () => {
    await notif(nid("a"), A, { created_at: 2000 });
    await notif(nid("b"), A, { created_at: 3000, kind: "edits_done", actors: "[]", read_at: 3100 });
    await notif(nid("c"), B, { created_at: 4000 });
    const r = (await (await call("/api/notifications", { jar: a })).json()) as { notifications: any[]; unread: number };
    expect(r.unread).toBe(1);
    expect(r.notifications.map((n) => n.id)).toEqual([nid("b"), nid("a")]);
    expect(r.notifications[1]).toEqual({
      id: nid("a"),
      kind: "notes_added",
      folderId: F,
      folderName: "جلسة",
      videoId: null,
      actors: ["ليلى"],
      count: 2,
      createdAt: 2000,
      readAt: null,
      text: 'أضاف \u2068ليلى\u2069 ملاحظتين على جلسة "\u2068جلسة\u2069"',
      url: `/f/${F}/notes`,
    });
  });

  it("a reply row shows the start of the recipient's own note only", async () => {
    const mine = await seedNote({ videoId: V, author: A, createdAt: 1, body: "هذه ملاحظتي الطويلة جداً التي كتبتها على المشهد الأول من الفيديو" });
    const theirs = await seedNote({ videoId: V, author: B, createdAt: 1, body: "ملاحظة سامي الخاصة" });
    await notif(nid("d"), A, { kind: "reply", note_id: mine, video_id: V, actors: '["سامي"]', count: 1, created_at: 10 });
    // A row pointing at someone else's note (cannot happen; still never shows it).
    await notif(nid("e"), A, { kind: "reply", note_id: theirs, video_id: V, actors: '["سامي"]', count: 1, created_at: 5 });
    const r = (await (await call("/api/notifications", { jar: a })).json()) as { notifications: any[] };
    const start = [..."هذه ملاحظتي الطويلة جداً التي كتبتها على المشهد الأول من الفيديو"].slice(0, 40).join("");
    expect(r.notifications[0].text).toBe(`\u2068سامي\u2069 ردّ على ملاحظتك: "\u2068${start}…\u2069"`);
    expect(r.notifications[0].url).toBe(`/v/${V}`);
    expect(r.notifications[1].text).toBe("\u2068سامي\u2069 ردّ على ملاحظتك");
    expect(JSON.stringify(r)).not.toContain("سامي الخاصة");
  });
});

describe("GET /api/notifications/latest", () => {
  it("sums up the newest unread batch, or a fallback", async () => {
    let r = (await (await call("/api/notifications/latest", { jar: a })).json()) as Record<string, unknown>;
    expect(r).toMatchObject({ body: "لديك إشعار جديد", url: "/notifications", unread: 0 });
    await notif(nid("a"), A, { created_at: 1000 });
    await notif(nid("b"), A, { created_at: 5000, folder_id: "folderX1AAAAAAAAAAA" });
    await notif(nid("c"), A, { created_at: 5000, folder_id: "folderX2AAAAAAAAAAA" });
    await notif(nid("d"), B, { created_at: 6000 });
    r = (await (await call("/api/notifications/latest", { jar: a })).json()) as Record<string, unknown>;
    expect(r).toMatchObject({ body: "أُضيفت ملاحظات على جلستين", url: "/notifications", unread: 3 });
    await post("/api/notifications/read", a, { ids: [nid("b"), nid("c")] });
    r = (await (await call("/api/notifications/latest", { jar: a })).json()) as Record<string, unknown>;
    expect(r).toMatchObject({ body: 'أضاف \u2068ليلى\u2069 ملاحظتين على جلسة "\u2068جلسة\u2069"', url: `/f/${F}/notes`, tag: `dr-${nid("a")}` });
  });
});

describe("POST /api/notifications/read", () => {
  it("marks only the caller's rows", async () => {
    await notif(nid("a"), A);
    await notif(nid("b"), A);
    await notif(nid("c"), B);
    let r = (await (await post("/api/notifications/read", a, { ids: [nid("a"), nid("c")] })).json()) as { updated: number; unread: number };
    expect(r).toEqual({ updated: 1, unread: 1 });
    r = (await (await post("/api/notifications/read", a, { all: true })).json()) as { updated: number; unread: number };
    expect(r).toEqual({ updated: 1, unread: 0 });
    const c = (await rows()).find((x) => x.id === nid("c"))!;
    expect((c as unknown as { read_at: number | null }).read_at).toBeNull();
  });

  it("validates its input", async () => {
    for (const body of [{}, { ids: [] }, { ids: ["bad"] }, { all: false }, { ids: [nid("a")], all: true }, { ids: Array(101).fill(nid("a")) }]) {
      expect((await post("/api/notifications/read", a, body)).status, JSON.stringify(body).slice(0, 40)).toBe(422);
    }
  });
});

describe("prefs", () => {
  it("defaults on; changes only the caller's switches", async () => {
    let p = (await (await call("/api/notify/prefs", { jar: a })).json()) as Record<string, unknown>;
    expect(p).toEqual({ emailOn: true, pushOn: true, emailAllowed: true, emailAvailable: false, pushAvailable: false, devices: 0 });
    p = (await (await put("/api/notify/prefs", a, { emailOn: false })).json()) as Record<string, unknown>;
    expect(p).toMatchObject({ emailOn: false, pushOn: true });
    p = (await (await put("/api/notify/prefs", a, { pushOn: false })).json()) as Record<string, unknown>;
    expect(p).toMatchObject({ emailOn: false, pushOn: false });
    expect(((await (await call("/api/notify/prefs", { jar: b })).json()) as Record<string, unknown>).emailOn).toBe(true);
    for (const body of [{}, { emailOn: "no" }, { other: true }, { pushOn: 1 }]) {
      expect((await put("/api/notify/prefs", a, body)).status).toBe(422);
    }
  });

  it("guests have no email switch", async () => {
    const guest = await loginAs({ sub: "g_napi", email: "", name: "زائر", guest: true });
    const p = (await (await call("/api/notify/prefs", { jar: guest })).json()) as Record<string, unknown>;
    expect(p).toMatchObject({ emailOn: false, emailAllowed: false, pushOn: true });
    expect((await put("/api/notify/prefs", guest, { emailOn: true })).status).toBe(403);
    expect((await put("/api/notify/prefs", guest, { pushOn: false })).status).toBe(200);
  });
});

describe("push subscriptions", () => {
  it("key: 503 until the VAPID secrets exist", async () => {
    expect((await call("/api/push/key", { jar: a })).status).toBe(503);
    const k = await enablePush();
    expect(await (await call("/api/push/key", { jar: a })).json()).toEqual({ key: k.pub });
  });

  it("accepts only allowed push services; at most 5 devices; the newest owner of an endpoint keeps it", async () => {
    expect((await post("/api/push/subscribe", a, { endpoint: PUSH_OK + "x" })).status).toBe(503);
    await enablePush();
    for (const endpoint of ["http://fcm.googleapis.com/x", "https://evil.test/x", "https://169.254.169.254/latest", 5]) {
      const r = await post("/api/push/subscribe", a, { endpoint });
      expect(r.status).toBe(422);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("bad_endpoint");
    }
    for (let i = 0; i < 7; i++) {
      const r = await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}dev${i}` });
      expect(r.status).toBe(201);
    }
    const mine = await env.DB.prepare("SELECT endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY endpoint").bind(A).all<{ endpoint: string }>();
    expect(mine.results.map((r) => r.endpoint)).toEqual([2, 3, 4, 5, 6].map((i) => `${PUSH_OK}dev${i}`));
    // Same browser, another account.
    await post("/api/push/subscribe", b, { endpoint: `${PUSH_OK}dev6` });
    expect(await env.DB.prepare("SELECT user_id FROM push_subscriptions WHERE endpoint = ?").bind(`${PUSH_OK}dev6`).first("user_id")).toBe(B);
  });

  it("unsubscribe removes only the caller's own endpoint", async () => {
    await enablePush();
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}mine` });
    await post("/api/push/subscribe", b, { endpoint: `${PUSH_OK}bobs` });
    expect(await (await del("/api/push/subscribe", a, { endpoint: `${PUSH_OK}bobs` })).json()).toMatchObject({ deleted: 0 });
    expect(await (await del("/api/push/subscribe", a, { endpoint: `${PUSH_OK}mine` })).json()).toMatchObject({ deleted: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").first("n")).toBe(1);
  });

  it("one control per device: turning a device on turns receiving on; it goes off with the last device", async () => {
    await enablePush();
    const pushOn = async () => ((await (await call("/api/notify/prefs", { jar: a })).json()) as { pushOn: boolean }).pushOn;
    await put("/api/notify/prefs", a, { pushOn: false });
    expect(await pushOn()).toBe(false);
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}phone`, enable: true });
    expect(await pushOn()).toBe(true);
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}laptop`, enable: true });
    expect(await (await del("/api/push/subscribe", a, { endpoint: `${PUSH_OK}phone` })).json()).toEqual({ deleted: 1, devices: 1 });
    expect(await pushOn()).toBe(true); // the laptop still receives
    expect(await (await del("/api/push/subscribe", a, { endpoint: `${PUSH_OK}laptop` })).json()).toEqual({ deleted: 1, devices: 0 });
    expect(await pushOn()).toBe(false);
    // Removing an endpoint that is not the caller's changes nothing.
    await put("/api/notify/prefs", a, { pushOn: true });
    expect(await (await del("/api/push/subscribe", a, { endpoint: `${PUSH_OK}nobody` })).json()).toEqual({ deleted: 0, devices: 0 });
    expect(await pushOn()).toBe(true);
  });

  it("only the explicit turn-on sets the account flag: page-load re-claims and key renewals never do", async () => {
    await enablePush();
    const pushOn = async () => ((await (await call("/api/notify/prefs", { jar: a })).json()) as { pushOn: boolean }).pushOn;
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}other-device`, enable: true });
    await put("/api/notify/prefs", a, { pushOn: false }); // turned off; another device's subscription remains
    // syncDevice() on page load and the service worker's pushsubscriptionchange: a plain POST.
    expect((await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}other-device` })).status).toBe(201);
    expect(await pushOn()).toBe(false);
    expect((await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}renewed` })).status).toBe(201);
    expect(await pushOn()).toBe(false);
    // Only a boolean true counts.
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}renewed`, enable: "true" });
    expect(await pushOn()).toBe(false);
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}renewed`, enable: true });
    expect(await pushOn()).toBe(true);
  });

  it("the page's turn-on sends enable: true; the background re-claim and the service worker do not", () => {
    expect(notifySource).toMatch(/\/api\/push\/subscribe", \{ method: "POST", body: \{ endpoint: sub\.endpoint, enable: true \}/);
    expect(notifySource).toMatch(/syncDevice[\s\S]*?\/api\/push\/subscribe", \{ method: "POST", body: \{ endpoint \} \}/);
    expect(swSource).not.toContain("enable");
  });

  it("still needs the CSRF header", async () => {
    await enablePush();
    const r = await call("/api/push/subscribe", {
      method: "POST",
      jar: a,
      body: JSON.stringify({ endpoint: `${PUSH_OK}x` }),
      headers: { "X-Requested-With": "nope" },
    });
    expect(r.status).toBe(403);
  });
});

describe("unsubscribe page", () => {
  it("GET shows a button; POST (even cross-site, one-click) turns email off", async () => {
    const tok = await unsubToken(env, A);
    const page = await call(`/u/${tok}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<form method="post">');
    expect(html).toContain("أوقف الرسائل");
    expect(page.headers.get("Content-Security-Policy")).toContain("form-action 'self'");
    // Mail provider: no Origin, no custom header, form body.
    const r = await call(`/u/${tok}`, {
      method: "POST",
      headers: { Origin: "https://mail.example.net", "X-Requested-With": "", "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    expect(r.status).toBe(200);
    expect(await env.DB.prepare("SELECT email_on FROM notify_prefs WHERE user_id = ?").bind(A).first("email_on")).toBe(0);
  });

  it("forged tokens get 404 and change nothing", async () => {
    const tok = await unsubToken(env, A);
    const forged = `${btoa(B).replace(/=+$/, "")}.${tok.split(".")[1]}`;
    expect((await call(`/u/${forged}`)).status).toBe(404);
    expect((await call(`/u/${forged}`, { method: "POST", body: "" })).status).toBe(404);
    expect((await call(`/u/nonsense`, { method: "POST", body: "" })).status).toBe(404);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM notify_prefs").first("n")).toBe(0);
  });
});

describe("reply notifications", () => {
  let g: FakeGoogle;
  beforeEach(async () => {
    await enablePush();
    await setSetting(env, SETTING.siteOrigin, "https://review.example.test");
    g = mockGoogle();
  });

  it("the parent's author gets a row and one push now; the reply text is stored nowhere in it", async () => {
    await addSubscription(A);
    const parent = await seedNote({ videoId: V, author: A, name: "ليلى", createdAt: 1, body: "ملاحظتي الأصلية" });
    const r = await post(`/api/notes/${parent}/replies`, ed, { body: "نص الرد الخاص جداً" });
    expect(r.status).toBe(201);
    const rs = await rows();
    expect(rs.length).toBe(1);
    expect(rs[0]).toMatchObject({ user_id: A, kind: "reply", note_id: parent, video_id: V, actors: '["المحرر"]', email_state: "none", push_state: "sent" });
    expect(JSON.stringify(rs)).not.toContain("نص الرد");
    expect(g.pushes.length).toBe(1);
    const list = (await (await call("/api/notifications", { jar: a })).json()) as { notifications: { text: string }[] };
    expect(list.notifications[0]!.text).toBe('\u2068المحرر\u2069 ردّ على ملاحظتك: "\u2068ملاحظتي الأصلية\u2069"');
    const latest = (await (await call("/api/notifications/latest", { jar: a })).json()) as { body: string };
    expect(latest.body).not.toContain("نص الرد");
  });

  it("no notification for replying to oneself; no push without a device; a failed push waits for the scan", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const own = await seedNote({ videoId: V, author: E, createdAt: 1 });
    expect((await post(`/api/notes/${own}/replies`, ed, { body: "x" })).status).toBe(201);
    expect(await rows()).toEqual([]);

    const p1 = await seedNote({ videoId: V, author: A, createdAt: 1 });
    await post(`/api/notes/${p1}/replies`, ed, { body: "x" });
    expect((await rows())[0]!.push_state).toBe("none");
    expect(g.pushes.length).toBe(0);

    await addSubscription(A);
    g.pushStatus = () => 500;
    const p2 = await seedNote({ videoId: V, author: A, createdAt: 2 });
    await post(`/api/notes/${p2}/replies`, ed, { body: "x" });
    const row = (await rows()).find((x) => x.note_id === p2)!;
    expect([row.push_state, row.push_tries]).toEqual(["pending", 1]);
  });

  it("a throwing or rejecting hook never fails the stored reply (M3)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const parent = await seedNote({ videoId: V, author: A, createdAt: 1 });
    vi.spyOn(hooks, "onReplyCreated").mockImplementation(() => {
      throw new Error("sync boom");
    });
    expect((await post(`/api/notes/${parent}/replies`, ed, { body: "one" })).status).toBe(201);
    vi.spyOn(hooks, "onReplyCreated").mockImplementation(() => Promise.reject(new Error("async boom")));
    expect((await post(`/api/notes/${parent}/replies`, ed, { body: "two" })).status).toBe(201);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM notes WHERE parent_id = ?").bind(parent).first("n")).toBe(2);
  });
});

describe("delete all my notes on a video (M4)", () => {
  it("also deletes the caller's own replies under other people's notes, nothing else", async () => {
    const mine = await seedNote({ videoId: V, author: A, createdAt: 1 });
    const bobs = await seedNote({ videoId: V, author: B, createdAt: 1 });
    const myReply = await seedNote({ videoId: V, author: A, createdAt: 2, parentId: bobs });
    const bobReply = await seedNote({ videoId: V, author: B, createdAt: 2, parentId: bobs });
    const elsewhere = await seedNote({ videoId: "vidOtherAAAAAAAAAA", author: A, createdAt: 2, parentId: bobs });
    const r = await post("/api/notes/delete", a, { videoId: V, all: true });
    expect(r.status).toBe(200);
    const left = (await env.DB.prepare("SELECT id FROM notes").all<{ id: string }>()).results.map((x) => x.id).sort();
    expect(left).toEqual([bobs, bobReply, elsewhere].sort());
    expect(left).not.toContain(mine);
    expect(left).not.toContain(myReply);
  });
});

describe("guest signs in with Google", () => {
  it("their notifications and device move to the account", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    const created = await post("/api/guest", jar, { name: "زائر" });
    expect(created.status).toBe(201);
    const guestId = ((await created.json()) as { user: { id: string } }).user.id;
    await notif(nid("g"), guestId);
    await addSubscription(guestId, `${PUSH_OK}guestdev`);
    await env.DB.prepare("INSERT INTO notify_prefs (user_id, email_on, push_on, updated_at) VALUES (?, 1, 0, 0)").bind(guestId).run();
    const cb = await signIn(jar, { sub: "sub-merged", email: "merged@example.test", name: "Merged" });
    expect(cb.status).toBe(302);
    expect(await env.DB.prepare("SELECT user_id FROM notifications WHERE id = ?").bind(nid("g")).first("user_id")).toBe("sub-merged");
    expect(await env.DB.prepare("SELECT user_id FROM push_subscriptions").first("user_id")).toBe("sub-merged");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM notify_prefs WHERE user_id = ?").bind(guestId).first("n")).toBe(0);
  });
});

describe("review fixes (API)", () => {
  it("I-2: no folder ID for a row without the session link, nor for reply rows", async () => {
    await notif(nid("a"), A, { kind: "edits_done", actors: "[]", folder_link: 0, video_id: V, created_at: 1000 });
    await notif(nid("b"), A, { kind: "reply", folder_link: 0, folder_id: null, folder_name: null, video_id: V, created_at: 500 });
    await notif(nid("c"), A, { kind: "notes_added", folder_link: 1, video_id: V, created_at: 1 });
    const r = (await (await call("/api/notifications", { jar: a })).json()) as { notifications: any[] };
    expect(r.notifications.map((n) => [n.kind, n.folderId, n.url])).toEqual([
      ["edits_done", null, `/v/${V}`],
      ["reply", null, `/v/${V}`],
      ["notes_added", F, `/f/${F}/notes`],
    ]);
    const latest = (await (await call("/api/notifications/latest", { jar: a })).json()) as { url: string };
    expect(latest.url).toBe(`/v/${V}`);
  });

  it("I-3: status_by / status_at change only when the status really changes (single and bulk)", async () => {
    const id = await seedNote({ videoId: V, author: A, createdAt: 1 });
    const read = () => env.DB.prepare("SELECT status_by, status_at FROM notes WHERE id = ?").bind(id).first<{ status_by: string | null; status_at: number | null }>();
    expect((await read())!.status_by).toBeNull();
    expect((await patch(`/api/notes/${id}`, a, { status: "done" })).status).toBe(200);
    const first = (await read())!;
    expect(first.status_by).toBe(A);
    expect(first.status_at).toBeGreaterThan(0);
    // Same status again, or a text edit: unchanged.
    expect((await patch(`/api/notes/${id}`, ed, { status: "done" })).status).toBe(200);
    expect((await patch(`/api/notes/${id}`, a, { body: "نص جديد" })).status).toBe(200);
    expect((await read())!.status_by).toBe(A);
    expect((await post("/api/notes/status", ed, { ids: [id], status: "done" })).status).toBe(200);
    expect((await read())!.status_by).toBe(A);
    expect((await post("/api/notes/status", ed, { ids: [id], status: "open" })).status).toBe(200);
    expect((await read())!.status_by).toBe(E);
  });

  it("M-6: at most one reply push per recipient per note per 10 minutes; every reply still gets a row", async () => {
    await enablePush();
    const g = mockGoogle();
    await addSubscription(A);
    const p1 = await seedNote({ videoId: V, author: A, createdAt: 1 });
    const p2 = await seedNote({ videoId: V, author: A, createdAt: 1 });
    await post(`/api/notes/${p1}/replies`, ed, { body: "1" });
    await post(`/api/notes/${p1}/replies`, ed, { body: "2" });
    await post(`/api/notes/${p2}/replies`, ed, { body: "3" });
    expect(g.pushes.length).toBe(2);
    const rs = await rows();
    expect(rs.length).toBe(3);
    expect(rs.filter((r) => r.note_id === p1).map((r) => r.push_state).sort()).toEqual(["none", "sent"]);
  });

  it("I-1: the reply hook records the push attempt before sending", async () => {
    await enablePush();
    const g = mockGoogle();
    await addSubscription(A);
    const p = await seedNote({ videoId: V, author: A, createdAt: 1 });
    // The write after the push is lost (the invocation dies): the attempt is already on record.
    vi.spyOn(console, "error").mockImplementation(() => {});
    const realBatch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "batch").mockImplementation(async (stmts) => {
      if (g.pushes.length) throw new Error("killed");
      return realBatch(stmts);
    });
    expect((await post(`/api/notes/${p}/replies`, ed, { body: "x" })).status).toBe(201);
    vi.mocked(env.DB.batch).mockRestore();
    expect(g.pushes.length).toBe(1);
    const row = (await rows())[0]!;
    expect([row.push_state, row.push_tries]).toEqual(["pending", 1]);
  });

  it("M-7: POST /u/:token is rate limited per token, never by IP", async () => {
    const tok = await unsubToken(env, A);
    freezeClock(); // one hourly window for all 11 calls
    await env.DB.prepare("DELETE FROM rate_limits WHERE bucket LIKE 'unsub:%'").run(); // earlier tests' buckets
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await call(`/u/${tok}`, { method: "POST", body: "", headers: { "CF-Connecting-IP": `10.0.0.${i}` } })).status;
    expect(last).toBe(429);
    const buckets = (await env.DB.prepare("SELECT bucket FROM rate_limits WHERE bucket LIKE 'unsub:%'").all<{ bucket: string }>()).results;
    expect(buckets.length).toBe(1);
    expect(buckets[0]!.bucket).not.toContain("10.0.0");
    expect(buckets[0]!.bucket).not.toContain(tok);
    // Another person's token is not affected.
    expect((await call(`/u/${await unsubToken(env, B)}`, { method: "POST", body: "" })).status).toBe(200);
  });

  it("M-4: only the host's requests set the site origin", async () => {
    await enablePush();
    await env.DB.prepare("DELETE FROM settings WHERE key = 'site_origin'").run();
    invalidateSettingsCache();
    await post("/api/push/subscribe", a, { endpoint: `${PUSH_OK}m4` });
    invalidateSettingsCache();
    expect(await getSetting(env, SETTING.siteOrigin)).toBeNull();
    const host = await loginAs({ sub: "sub-nhost", email: "nhost@example.test", role: "host" });
    await post("/api/push/subscribe", host, { endpoint: `${PUSH_OK}m4h` });
    invalidateSettingsCache();
    expect(await getSetting(env, SETTING.siteOrigin)).toBe("https://review.example.test");
  });

  it("M-8: a guest's devices merged into an account are trimmed to 5", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    const guestId = ((await (await post("/api/guest", jar, { name: "زائر" })).json()) as { user: { id: string } }).user.id;
    for (let i = 0; i < 3; i++) await addSubscription(guestId, `${PUSH_OK}g${i}`);
    await loginAs({ sub: "sub-m8", email: "m8@example.test" });
    for (let i = 0; i < 4; i++) await addSubscription("sub-m8", `${PUSH_OK}u${i}`);
    expect((await signIn(jar, { sub: "sub-m8", email: "m8@example.test", name: "M8" })).status).toBe(302);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = 'sub-m8'").first("n")).toBe(5);
  });
});

describe("final review fixes (API)", () => {
  it("M-3: guest merge moves status_by too, so their self-closed notes stay self-closed", async () => {
    await configureOAuth();
    const jar: Jar = new Map();
    const guestId = ((await (await post("/api/guest", jar, { name: "زائر" })).json()) as { user: { id: string } }).user.id;
    const id = await seedNote({ videoId: V, author: guestId, createdAt: 1, status: "done", statusAt: 2, statusBy: guestId });
    expect((await signIn(jar, { sub: "sub-m3", email: "m3@example.test", name: "M3" })).status).toBe(302);
    const row = await env.DB.prepare("SELECT author_id, status_by FROM notes WHERE id = ?").bind(id).first();
    expect(row).toEqual({ author_id: "sub-m3", status_by: "sub-m3" });
  });

  it("I-2: the reply push skips a person with no live session", async () => {
    await enablePush();
    const g = mockGoogle();
    await addSubscription(B, undefined, false);
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(B).run();
    const parent = await seedNote({ videoId: V, author: B, createdAt: 1 });
    expect((await post(`/api/notes/${parent}/replies`, ed, { body: "x" })).status).toBe(201);
    expect(g.pushes.length).toBe(0);
    expect((await rows())[0]!.push_state).toBe("none");
  });
});
