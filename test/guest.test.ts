import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { call, configureOAuth, loginAs, signIn, type Jar } from "./helpers";

afterEach(() => invalidateSettingsCache());

describe("guest flag (task 1)", () => {
  it("/me marks guests and gives them the member role", async () => {
    const jar = await loginAs({ sub: "g_test1", email: "", name: "سارة", guest: true });
    const me = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(me.user).toMatchObject({ id: "g_test1", name: "سارة", role: "member", guest: true });
  });

  it("Google users are not guests", async () => {
    const jar = await loginAs({ sub: "sub-g1", email: "g1@example.test", name: "G" });
    const me = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(me.user.guest).toBe(false);
  });

  it("a guest never matches an editor row, even one with an empty email", async () => {
    await env.DB.prepare("INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES ('', 'editor', NULL, 0) ON CONFLICT DO NOTHING").run();
    const jar = await loginAs({ sub: "g_test2", email: "", name: "x", guest: true });
    const me = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(me.user.role).toBe("member");
    await env.DB.prepare("DELETE FROM hosts_editors WHERE email = ''").run();
  });

  it("/config reports guestNameRequired, true by default", async () => {
    let cfg = (await (await call("/api/config")).json()) as Record<string, unknown>;
    expect(cfg.guestNameRequired).toBe(true);
    await setSetting(env, SETTING.guestNameRequired, "0");
    invalidateSettingsCache();
    cfg = (await (await call("/api/config")).json()) as Record<string, unknown>;
    expect(cfg.guestNameRequired).toBe(false);
    await setSetting(env, SETTING.guestNameRequired, "1");
  });
});

// ------------------------------------------------------------------ task 2

const DAY_S = 86_400;
const dayStart = () => {
  const t = Math.floor(Date.now() / 1000);
  return t - (t % DAY_S);
};
async function setGuestCounter(count: number) {
  await env.DB.prepare("INSERT OR REPLACE INTO rate_limits (bucket, count, expires_at) VALUES (?, ?, ?)")
    .bind(`guest-day:all:${dayStart()}`, count, dayStart() + DAY_S)
    .run();
}
async function newGuest(name?: unknown) {
  const jar: Jar = new Map();
  const res = await call("/api/guest", { method: "POST", jar, body: JSON.stringify(name === undefined ? {} : { name }) });
  return { jar, res };
}

describe("guests (task 2)", () => {
  afterEach(async () => {
    await env.DB.prepare("DELETE FROM rate_limits WHERE bucket LIKE 'guest-day:%'").run();
  });

  it("creates a guest with a cleaned name and a session cookie", async () => {
    const { jar, res } = await newGuest("  مدير   المحتوى‮ ");
    expect(res.status).toBe(201);
    expect(jar.get("__Host-sid")).toBeTruthy();
    const me = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(me.user).toMatchObject({ name: "مدير المحتوى", guest: true, role: "member", email: null });
    expect(String(me.user.id)).toMatch(/^g_/);
  });

  it("requires a name by default", async () => {
    for (const name of [undefined, "", "   ", "x".repeat(41), 5]) {
      const { res } = await newGuest(name);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("name_required");
    }
  });

  it("names the guest «زائر» when no name is required", async () => {
    await setSetting(env, SETTING.guestNameRequired, "0");
    invalidateSettingsCache();
    const { jar, res } = await newGuest();
    expect(res.status).toBe(201);
    const me = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(me.user.name).toBe("زائر");
    await setSetting(env, SETTING.guestNameRequired, "1");
  });

  it("refuses when already signed in", async () => {
    const { jar } = await newGuest("أ");
    const again = await call("/api/guest", { method: "POST", jar, body: JSON.stringify({ name: "ب" }) });
    expect(again.status).toBe(409);
    const google = await loginAs({ sub: "sub-g2", email: "g2@example.test" });
    expect((await call("/api/guest", { method: "POST", jar: google, body: JSON.stringify({ name: "ب" }) })).status).toBe(409);
  });

  it("allows at most 300 new guests a day", async () => {
    await setGuestCounter(300);
    const { res } = await newGuest("متأخر");
    expect(res.status).toBe(429);
  });

  it("lets a guest rename themself, and only guests", async () => {
    const { jar } = await newGuest("قديم");
    const r = await call("/api/guest", { method: "PATCH", jar, body: JSON.stringify({ name: "جديد" }) });
    expect(r.status).toBe(200);
    const me = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(me.user.name).toBe("جديد");
    const google = await loginAs({ sub: "sub-g3", email: "g3@example.test" });
    expect((await call("/api/guest", { method: "PATCH", jar: google, body: JSON.stringify({ name: "x" }) })).status).toBe(403);
    expect((await call("/api/guest", { method: "PATCH", jar: new Map(), body: JSON.stringify({ name: "x" }) })).status).toBe(401);
  });

  it("moves a guest's notes and uploads to the Google account on sign-in", async () => {
    await configureOAuth();
    const { jar } = await newGuest("ضيف");
    const me = (await (await call("/api/me", { jar })).json()) as { user: { id: string } };
    const gid = me.user.id;
    const t = Math.floor(Date.now() / 1000);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at) VALUES ('mergeNote1AAAAAAAAAAAAA', 'vidMerge', 1, 'text', 'a', 'open', ?, 'ضيف', ?, ?)",
      ).bind(gid, t, t),
      env.DB.prepare(
        "INSERT INTO audio_uploads (key, uploader_id, mime, size, duration, created_at) VALUES ('audio/mergeUpload.webm', ?, 'audio/webm', 10, 1, ?)",
      ).bind(gid, t),
    ]);
    const cb = await signIn(jar, { sub: "sub-merge", email: "merge@example.test", name: "Merged Name" });
    expect(cb.status).toBe(302);
    const note = await env.DB.prepare("SELECT author_id, author_name FROM notes WHERE id = 'mergeNote1AAAAAAAAAAAAA'").first<Record<string, string>>();
    expect(note).toEqual({ author_id: "sub-merge", author_name: "Merged Name" });
    const up = await env.DB.prepare("SELECT uploader_id FROM audio_uploads WHERE key = 'audio/mergeUpload.webm'").first<{ uploader_id: string }>();
    expect(up!.uploader_id).toBe("sub-merge");
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(gid).first()).toBeNull();
    const after = (await (await call("/api/me", { jar })).json()) as { user: Record<string, unknown> };
    expect(after.user).toMatchObject({ id: "sub-merge", guest: false });
  });
});
