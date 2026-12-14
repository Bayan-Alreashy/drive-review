import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { randomId } from "./crypto";
import { apiError, readJson } from "./http";
import { hit } from "./ratelimit";
import { createSession } from "./session";
import { getBool, SETTING } from "./settings";
import { DAY, now } from "./time";
import { instanceLang, normLang } from "./i18n";

/**
 * Guests write without Google. A guest is an ordinary `users` row
 * (is_guest = 1, id g_<random>, empty email) with a normal session cookie, so
 * it is bound to this browser only: never to an IP address. Signing in with
 * Google later from the same browser moves the guest's notes to the account.
 */
export const guestRoutes = new Hono<AppEnv>();

/** New guests a day for the whole tool (protects D1 writes; never limits writing notes). */
export const GUESTS_PER_DAY = 300;
/** The name of a guest who gave none, in their interface language (same as "mock.guestName"). */
export const DEFAULT_GUEST_NAMES = { ar: "زائر", en: "Guest" } as const;
export const DEFAULT_GUEST_NAME = DEFAULT_GUEST_NAMES.ar;
const MAX_NAME = 40;

export function cleanGuestName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s && [...s].length <= MAX_NAME ? s : null;
}

const guestView = (id: string, name: string) => ({ id, name, email: null, picture: null, role: "member" as const, guest: true });

guestRoutes.post("/guest", async (c) => {
  if (c.get("user")) return apiError(c, 409, "already_signed_in", "Already signed in");
  const b = (await readJson(c)) ?? {};
  // The device's interface language, if sent: the default name and the account's language follow it.
  const sentLang = normLang(b.lang);
  const lang = sentLang ?? (await instanceLang(c.env));
  let name = cleanGuestName(b.name);
  if (!name) {
    if (await getBool(c.env, SETTING.guestNameRequired)) return apiError(c, 422, "name_required", "Name is required");
    name = DEFAULT_GUEST_NAMES[lang];
  }
  if (!(await hit(c.env, "guest-day:all", GUESTS_PER_DAY, DAY))) {
    return apiError(c, 429, "rate_limited", "Too many new visitors today; try again tomorrow");
  }
  const id = `g_${randomId()}`;
  const t = now();
  await c.env.DB.prepare(
    "INSERT INTO users (id, email, name, picture, created_at, last_seen_at, is_guest, lang) VALUES (?, '', ?, NULL, ?, ?, 1, ?)",
  )
    .bind(id, name, t, t, sentLang)
    .run();
  await createSession(c, id);
  return c.json({ user: guestView(id, name) }, 201);
});

guestRoutes.patch("/guest", async (c) => {
  const u = c.get("user");
  if (!u) return apiError(c, 401, "login_required", "Sign in to continue");
  if (!u.guest) return apiError(c, 403, "forbidden", "Only for people without an account");
  const name = cleanGuestName(((await readJson(c)) ?? {}).name);
  if (!name) return apiError(c, 422, "name_required", "Name is required");
  await c.env.DB.prepare("UPDATE users SET name = ? WHERE id = ? AND is_guest = 1").bind(name, u.id).run();
  return c.json({ user: guestView(u.id, name) });
});

/** Gives a guest's notes and uploads to a Google account and removes the guest. */
export async function mergeGuestInto(env: Env, guestId: string, userId: string, name: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE notes SET author_id = ?2, author_name = ?3 WHERE author_id = ?1").bind(guestId, userId, name),
    // Who closed a note follows too, so notes the guest closed themselves stay "self-closed" (no edits_done).
    env.DB.prepare("UPDATE notes SET status_by = ?2 WHERE status_by = ?1").bind(guestId, userId),
    env.DB.prepare("UPDATE audio_uploads SET uploader_id = ?2 WHERE uploader_id = ?1").bind(guestId, userId),
    // Notifications and this browser's push subscription follow (the guest's switches do not).
    env.DB.prepare("UPDATE notifications SET user_id = ?2 WHERE user_id = ?1").bind(guestId, userId),
    env.DB.prepare("UPDATE push_subscriptions SET user_id = ?2 WHERE user_id = ?1").bind(guestId, userId),
    env.DB.prepare("DELETE FROM notify_prefs WHERE user_id = ?1").bind(guestId),
    // Keep the device cap (5, see src/notify/push.ts) after adding the guest's devices.
    env.DB.prepare(
      `DELETE FROM push_subscriptions WHERE user_id = ?1 AND id NOT IN
         (SELECT id FROM push_subscriptions WHERE user_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 5)`,
    ).bind(userId),
    // Sessions go with it (ON DELETE CASCADE).
    env.DB.prepare("DELETE FROM users WHERE id = ?1 AND is_guest = 1").bind(guestId),
  ]);
}
