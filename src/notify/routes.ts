import { Hono, type Context } from "hono";
import type { AppEnv } from "../core/env";
import { ID_PATTERN, randomId } from "../core/crypto";
import { apiError, readJson } from "../core/http";
import { rateLimit } from "../core/ratelimit";
import { requireRole, requireUser } from "../core/session";
import { getSetting, setSetting, SETTING } from "../core/settings";
import { now } from "../core/time";
import { writeLimit } from "../notes/routes";
import { viewOf } from "./deliver";
import { disconnectGmail, gmailStatus, gmailUsable } from "./gmail";
import { isAllowedEndpoint, MAX_SUBSCRIPTIONS_PER_USER, pushConfigured } from "./push";
import { DEFAULT_TITLES, FALLBACK_BODIES, lineFor, snippetOf, summaryOf, urlFor, type NotifKind, type NotifView } from "./text";
import { instanceLang, langOr, type Lang } from "../core/i18n";

/**
 * Notifications API. Mounted under /api; endpoints in docs/API.md, "Notifications".
 * Every route reads or writes only the caller's own rows. Guests (device-bound accounts) use
 * notifications and push, never email.
 */
export const routes = new Hono<AppEnv>();
type C = Context<AppEnv>;

const invalid = (c: C, message: string) => apiError(c, 422, "invalid_input", message);
const LIST_LIMIT = 50;
const MAX_READ_IDS = 100;

interface Row {
  id: string;
  kind: NotifKind;
  folder_id: string | null;
  folder_name: string | null;
  video_id: string | null;
  folder_link: number;
  actors: string;
  count: number;
  created_at: number;
  read_at: number | null;
  parent_body: string | null;
}

/** Reply rows: the start of the recipient's OWN note (checked by author), read now, never stored. */
const SELECT_ROW = `SELECT n.id, n.kind, n.folder_id, n.folder_name, n.video_id, n.folder_link, n.actors, n.count, n.created_at, n.read_at,
  CASE WHEN n.kind = 'reply' THEN (SELECT p.body FROM notes p WHERE p.id = n.note_id AND p.author_id = n.user_id) END AS parent_body
  FROM notifications n`;

/** The folder ID only reaches people who may have the session link (see viewOf in deliver.ts). */
function view(r: Row): NotifView {
  return { ...viewOf(r), snippet: r.kind === "reply" ? snippetOf(r.parent_body) : null };
}

function toJson(r: Row, lang: Lang) {
  const v = view(r);
  return {
    id: r.id,
    kind: r.kind,
    folderId: v.folderId,
    folderName: r.kind === "reply" ? null : r.folder_name,
    videoId: r.video_id,
    actors: v.actors,
    count: r.count,
    createdAt: r.created_at,
    readAt: r.read_at,
    text: lineFor(v, lang),
    url: urlFor(v),
  };
}

const unreadStmt = (c: C, userId: string) =>
  c.env.DB.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL").bind(userId);

/** The caller's language for server-made text: users.lang, else the instance default. */
async function langOf(c: C): Promise<Lang> {
  const saved = c.get("user")?.lang;
  return saved ? langOr(saved, "ar") : instanceLang(c.env);
}

routes.get("/notifications", requireUser, async (c) => {
  const u = c.get("user")!;
  const lang = await langOf(c);
  const [list, unread] = await c.env.DB.batch([
    c.env.DB.prepare(`${SELECT_ROW} WHERE n.user_id = ? ORDER BY n.created_at DESC, n.id DESC LIMIT ${LIST_LIMIT}`).bind(u.id),
    unreadStmt(c, u.id),
  ]);
  return c.json({
    notifications: ((list?.results ?? []) as Row[]).map((r) => toJson(r, lang)),
    unread: (unread?.results?.[0] as { n?: number } | undefined)?.n ?? 0,
  });
});

/**
 * For the service worker's `push` handler (pushes carry no payload): what to show. Sums up the newest
 * unread notifications (those within a minute of the newest one, i.e. the same scan or the same reply).
 */
routes.get("/notifications/latest", requireUser, async (c) => {
  const u = c.get("user")!;
  const [list, unread] = await c.env.DB.batch([
    c.env.DB.prepare(
      `${SELECT_ROW} WHERE n.user_id = ?1 AND n.read_at IS NULL
         AND n.created_at >= (SELECT MAX(created_at) FROM notifications WHERE user_id = ?1 AND read_at IS NULL) - 60
       ORDER BY n.created_at DESC, n.id DESC LIMIT 20`,
    ).bind(u.id),
    unreadStmt(c, u.id),
  ]);
  const rows = (list?.results ?? []) as Row[];
  const lang = await langOf(c);
  const company = (await getSetting(c.env, SETTING.companyName)) || DEFAULT_TITLES[lang];
  const s = rows.length ? summaryOf(rows.map(view), lang) : { text: FALLBACK_BODIES[lang], url: "/notifications" };
  return c.json({
    title: company,
    body: s.text,
    url: s.url,
    tag: rows.length === 1 ? `dr-${rows[0]!.id}` : "dr-notifications",
    unread: (unread?.results?.[0] as { n?: number } | undefined)?.n ?? 0,
  });
});

routes.post("/notifications/read", requireUser, writeLimit, async (c) => {
  const u = c.get("user")!;
  const b = await readJson(c);
  if (!b) return invalid(c, "Expected a JSON object body");
  let stmt: D1PreparedStatement;
  const t = now();
  if (b.all === true && b.ids === undefined) {
    stmt = c.env.DB.prepare("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL").bind(t, u.id);
  } else if (Array.isArray(b.ids) && b.all === undefined) {
    const ids = b.ids;
    if (!ids.length || ids.length > MAX_READ_IDS || !ids.every((x) => typeof x === "string" && ID_PATTERN.test(x))) {
      return invalid(c, `ids must be 1 to ${MAX_READ_IDS} notification IDs`);
    }
    stmt = c.env.DB.prepare(
      "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (SELECT value FROM json_each(?))",
    ).bind(t, u.id, JSON.stringify([...new Set(ids)]));
  } else {
    return invalid(c, "Send { ids } or { all: true }");
  }
  const [res, unread] = await c.env.DB.batch([stmt, unreadStmt(c, u.id)]);
  return c.json({ updated: res?.meta.changes ?? 0, unread: (unread?.results?.[0] as { n?: number } | undefined)?.n ?? 0 });
});

// ---- Switches ----

async function prefsView(c: C) {
  const u = c.get("user")!;
  const [p, subs] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT email_on, push_on FROM notify_prefs WHERE user_id = ?").bind(u.id),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(u.id),
  ]);
  const row = p?.results?.[0] as { email_on: number; push_on: number } | undefined;
  const gmail = await gmailUsable(c.env);
  return {
    emailOn: !u.guest && (row?.email_on ?? 1) === 1,
    pushOn: (row?.push_on ?? 1) === 1,
    /** False for guests: they have no email address. The UI hides the email switch. */
    emailAllowed: !u.guest,
    /** The host connected Gmail; without it no email is sent to anyone. */
    emailAvailable: gmail,
    pushAvailable: pushConfigured(c.env),
    devices: (subs?.results?.[0] as { n?: number } | undefined)?.n ?? 0,
  };
}

routes.get("/notify/prefs", requireUser, async (c) => c.json(await prefsView(c)));

routes.put("/notify/prefs", requireUser, writeLimit, async (c) => {
  const u = c.get("user")!;
  const b = await readJson(c);
  if (!b || !Object.keys(b).length || Object.keys(b).some((k) => k !== "emailOn" && k !== "pushOn")) {
    return invalid(c, "Send emailOn and/or pushOn");
  }
  for (const k of ["emailOn", "pushOn"] as const) {
    if (k in b && typeof b[k] !== "boolean") return invalid(c, `${k} must be a boolean`);
  }
  if ("emailOn" in b && u.guest) return apiError(c, 403, "forbidden", "Email is only for Google accounts");
  const email = "emailOn" in b ? (b.emailOn ? 1 : 0) : null;
  const push = "pushOn" in b ? (b.pushOn ? 1 : 0) : null;
  await c.env.DB.prepare(
    `INSERT INTO notify_prefs (user_id, email_on, push_on, updated_at) VALUES (?1, COALESCE(?2, 1), COALESCE(?3, 1), ?4)
     ON CONFLICT (user_id) DO UPDATE SET email_on = COALESCE(?2, email_on), push_on = COALESCE(?3, push_on), updated_at = ?4`,
  )
    .bind(u.id, email, push, now())
    .run();
  return c.json(await prefsView(c));
});

// ---- Push ----

routes.get("/push/key", (c) => {
  if (!pushConfigured(c.env)) return apiError(c, 503, "push_not_configured", "Push keys are missing; run the deploy script");
  return c.json({ key: c.env.VAPID_PUBLIC });
});

/** `{ endpoint, enable? }`: `enable: true` only from the person's explicit "Turn on" (see POST below). */
async function subscribeBody(c: C): Promise<{ endpoint: string; enable: boolean } | Response> {
  const b = await readJson(c);
  if (!b) return invalid(c, "Expected a JSON object body");
  if (!isAllowedEndpoint(b.endpoint)) return apiError(c, 422, "bad_endpoint", "Not a supported push service");
  return { endpoint: b.endpoint, enable: b.enable === true };
}

async function endpointOf(c: C): Promise<string | Response> {
  const b = await subscribeBody(c);
  return b instanceof Response ? b : b.endpoint;
}

routes.post("/push/subscribe", requireUser, writeLimit, async (c) => {
  if (!pushConfigured(c.env)) return apiError(c, 503, "push_not_configured", "Push keys are missing; run the deploy script");
  const body = await subscribeBody(c);
  if (body instanceof Response) return body;
  const { endpoint, enable } = body;
  const u = c.get("user")!;
  const t = now();
  // An endpoint belongs to one browser: whoever subscribes it last owns it. Keep the newest few per person.
  // Only the explicit "Turn on notifications on this device" (enable: true) also turns receiving on for the
  // account. The page-load re-claim (syncDevice) and the service worker's key renewal never change it.
  const stmts = [
    c.env.DB.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, created_at, failures) VALUES (?1, ?2, ?3, ?4, 0)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = ?2, created_at = ?4, failures = 0`,
    ).bind(randomId(), u.id, endpoint, t),
    c.env.DB.prepare(
      `DELETE FROM push_subscriptions WHERE user_id = ?1 AND id NOT IN
         (SELECT id FROM push_subscriptions WHERE user_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_SUBSCRIPTIONS_PER_USER})`,
    ).bind(u.id),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(u.id),
  ];
  if (enable) {
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO notify_prefs (user_id, email_on, push_on, updated_at) VALUES (?1, 1, 1, ?2)
         ON CONFLICT (user_id) DO UPDATE SET push_on = 1, updated_at = ?2`,
      ).bind(u.id, t),
    );
  }
  const [, , count] = await c.env.DB.batch(stmts);
  // The scan has no request URL: remember where the tool lives (VAPID subject, email links).
  // Only from the host (and Gmail connect), so other people's requests never change it.
  const origin = new URL(c.req.url).origin;
  if (u.role === "host" && origin.startsWith("https://") && (await getSetting(c.env, SETTING.siteOrigin)) !== origin) {
    await setSetting(c.env, SETTING.siteOrigin, origin);
  }
  return c.json({ ok: true, devices: (count?.results?.[0] as { n?: number } | undefined)?.n ?? 1 }, 201);
});

/** Turns this device off. When it was the account's last device, receiving goes off for the account too. */
routes.delete("/push/subscribe", requireUser, writeLimit, async (c) => {
  const endpoint = await endpointOf(c);
  if (endpoint instanceof Response) return endpoint;
  const id = c.get("user")!.id;
  const res = await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?").bind(endpoint, id).run();
  const deleted = res.meta.changes ?? 0;
  const devices = (await c.env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?").bind(id).first<{ n: number }>())?.n ?? 0;
  if (deleted && devices === 0) {
    await c.env.DB.prepare("UPDATE notify_prefs SET push_on = 0, updated_at = ? WHERE user_id = ?").bind(now(), id).run();
  }
  return c.json({ deleted, devices });
});

// ---- Admin: Gmail ----

const hostWrite = [requireRole("host"), rateLimit("admin", 60, 600)] as const;

routes.get("/admin/gmail", requireRole("host"), async (c) => c.json(await gmailStatus(c.env, c.req.url)));

routes.post("/admin/gmail/disconnect", ...hostWrite, async (c) => {
  await disconnectGmail(c.env);
  return c.json(await gmailStatus(c.env, c.req.url));
});
