import type { Env } from "../core/env";
import { getSetting, SETTING } from "../core/settings";
import { instanceLang, langOr } from "../core/i18n";
import { now } from "../core/time";
import { dayKey, GMAIL_DAILY_CAP, GmailAuthError, gmailSender, gmailUsable, sendGmail, type GmailSender } from "./gmail";
import { buildMessage, composeEmail, isMailAddress, toRaw } from "./mime";
import { pushAll, pushConfigured, pushOutcomeStmts, vapidSubject, type PushOutcome, type Subscription } from "./push";
import { DEFAULT_TITLES, type NotifKind, type NotifView } from "./text";
import { unsubToken, unsubUrl } from "./unsub";

/*
 * Subrequest budget of a scan (≤ 50 on the free plan):
 *   Drive token 1 + files.get ≤ MAX_DRIVE_LOOKUPS (8) [+2 on one rejected token]
 *   + Gmail token refresh 1 + EMAILS_PER_RUN (20) + PUSHES_PER_RUN (15)  =  45, at most 47.
 */
/** Emails per run (each is one subrequest, plus one token refresh). */
export const EMAILS_PER_RUN = 20;
/** Push POSTs per run (one per device). */
export const PUSHES_PER_RUN = 15;
/** Runs a failing email or push is tried before it turns "failed". */
export const MAX_TRIES = 3;
/** Pending rows read per run. */
const MAX_PENDING_ROWS = 1000;

export interface PendingRow {
  id: string;
  user_id: string;
  kind: NotifKind;
  folder_id: string | null;
  folder_name: string | null;
  video_id: string | null;
  folder_link: number;
  actors: string;
  count: number;
  created_at: number;
  email_state: string;
  push_state: string;
  email_tries: number;
  push_tries: number;
}

export interface Recipient {
  id: string;
  email: string;
  name: string;
  is_guest: number;
  email_on: number;
  push_on: number;
  subs: number;
  /** users.lang: "ar" | "en" | null (null: the instance default). */
  lang?: string | null;
}

/** User columns + switches + device count, for `FROM users u LEFT JOIN notify_prefs p ON p.user_id = u.id`. */
export const RECIPIENT_COLS = `u.id, u.email, u.name, u.is_guest, u.lang, COALESCE(p.email_on, 1) AS email_on, COALESCE(p.push_on, 1) AS push_on,
  (SELECT COUNT(*) FROM push_subscriptions s WHERE s.user_id = u.id) AS subs`;

export const parseActors = (s: string): string[] => {
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/**
 * What a row shows. The folder ID is kept only when the recipient may have the session link
 * (folder_link = 1); otherwise it is dropped here, so neither the link nor the field carries it.
 */
export function viewOf(r: Pick<PendingRow, "kind" | "folder_id" | "folder_name" | "video_id" | "folder_link" | "actors" | "count">): NotifView {
  return {
    kind: r.kind,
    folderId: r.folder_link === 1 && r.kind !== "reply" ? r.folder_id : null,
    folderName: r.folder_name,
    videoId: r.video_id,
    actors: parseActors(r.actors),
    count: r.count,
  };
}

/** Whether a new row for this person should wait for an email / a push. */
export function emailWanted(r: Recipient, kind: NotifKind, gmailConnected: boolean): boolean {
  return gmailConnected && kind !== "reply" && !r.is_guest && r.email_on === 1 && isMailAddress(r.email);
}
export function pushWanted(env: Env, r: Pick<Recipient, "push_on" | "subs">): boolean {
  return pushConfigured(env) && r.push_on === 1 && r.subs > 0;
}

export interface DeliverReport {
  emailsSent: number;
  emailsFailed: number;
  pushes: number;
  pushUsers: number;
  /** Pending rows left untouched by this run (over the budget or the daily cap): they go next run. */
  carried: number;
}

const json = (ids: string[]) => JSON.stringify(ids);
const COLS = "id, user_id, kind, folder_id, folder_name, video_id, folder_link, actors, count, created_at, email_state, push_state, email_tries, push_tries";

/**
 * Sends what is pending: per person one email (all their pending email rows) and one push to each
 * of their devices (all their pending push rows), oldest first, within the per-run budgets.
 *
 * The attempt is written BEFORE sending (tries + 1, and the daily email count), so a run that dies
 * after sending cannot send the same thing again and again: a row is sent at most MAX_TRIES times,
 * and a row already at MAX_TRIES turns "failed" without another send. After sending, only states.
 * D1: one read batch, one attempt batch, one state batch. Subrequests: ≤ 1 + EMAILS_PER_RUN + PUSHES_PER_RUN.
 */
export async function deliver(env: Env, t = now()): Promise<DeliverReport> {
  const report: DeliverReport = { emailsSent: 0, emailsFailed: 0, pushes: 0, pushUsers: 0, carried: 0 };
  const today = dayKey(t);
  const [rowsRes, usersRes, subsRes, dayRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT ${COLS} FROM notifications WHERE email_state = 'pending'
       UNION SELECT ${COLS} FROM notifications WHERE push_state = 'pending'
       ORDER BY created_at, id LIMIT ${MAX_PENDING_ROWS}`,
    ),
    env.DB.prepare(
      `SELECT ${RECIPIENT_COLS} FROM users u LEFT JOIN notify_prefs p ON p.user_id = u.id
       WHERE u.id IN (SELECT user_id FROM notifications WHERE email_state = 'pending' UNION SELECT user_id FROM notifications WHERE push_state = 'pending')`,
    ),
    // Only people with a live session: a signed-out device could only show «سجّل الدخول».
    env.DB.prepare(
      `SELECT id, user_id, endpoint FROM push_subscriptions
       WHERE user_id IN (SELECT user_id FROM notifications WHERE push_state = 'pending')
         AND user_id IN (SELECT user_id FROM sessions WHERE expires_at > ?)
       ORDER BY created_at DESC, rowid DESC`,
    ).bind(t),
    env.DB.prepare("SELECT value FROM notify_runs WHERE key = ?").bind(today),
  ]);
  const rows = (rowsRes?.results ?? []) as PendingRow[];
  if (!rows.length) return report;
  const users = new Map(((usersRes?.results ?? []) as Recipient[]).map((u) => [u.id, u]));
  const subsByUser = new Map<string, Subscription[]>();
  for (const s of (subsRes?.results ?? []) as Subscription[]) {
    const list = subsByUser.get(s.user_id) ?? [];
    list.push(s);
    subsByUser.set(s.user_id, list);
  }
  const sentToday = Number((dayRes?.results?.[0] as { value?: string } | undefined)?.value ?? 0) || 0;

  // Oldest pending row first decides the order of people.
  const order: string[] = [];
  const emailRows = new Map<string, PendingRow[]>();
  const pushRows = new Map<string, PendingRow[]>();
  for (const r of rows) {
    if (!order.includes(r.user_id)) order.push(r.user_id);
    if (r.email_state === "pending") emailRows.set(r.user_id, [...(emailRows.get(r.user_id) ?? []), r]);
    if (r.push_state === "pending") pushRows.set(r.user_id, [...(pushRows.get(r.user_id) ?? []), r]);
  }

  const emailSent: string[] = [];
  const emailNone: string[] = [];
  const emailFail: string[] = []; // tries already counted
  const emailGaveUp: string[] = []; // at MAX_TRIES before this run: failed, not sent again
  const pushSent: string[] = [];
  const pushNone: string[] = [];
  const pushFail: string[] = [];
  const pushGaveUp: string[] = [];
  const origin = await getSetting(env, SETTING.siteOrigin);
  // Disconnected, or Google refused the token: no email for these rows (not kept pending for days).
  const gmailOn = !!origin && (await gmailUsable(env));

  // ---- Plan email ----
  const planned: string[] = [];
  for (const uid of order) {
    let list = emailRows.get(uid);
    if (!list) continue;
    const u = users.get(uid);
    if (!gmailOn || !u || u.is_guest || u.email_on !== 1 || !isMailAddress(u.email)) {
      emailNone.push(...list.map((r) => r.id));
      emailRows.delete(uid);
      continue;
    }
    emailGaveUp.push(...list.filter((r) => r.email_tries >= MAX_TRIES).map((r) => r.id));
    list = list.filter((r) => r.email_tries < MAX_TRIES);
    emailRows.set(uid, list);
    if (!list.length) continue;
    if (planned.length < EMAILS_PER_RUN && sentToday + planned.length < GMAIL_DAILY_CAP) planned.push(uid);
  }

  // ---- Plan push ----
  let used = 0;
  const pushUsers: string[] = [];
  for (const uid of order) {
    let list = pushRows.get(uid);
    if (!list) continue;
    const u = users.get(uid);
    const subs = subsByUser.get(uid) ?? [];
    if (!pushConfigured(env) || !u || u.push_on !== 1 || !subs.length) {
      pushNone.push(...list.map((r) => r.id));
      continue;
    }
    pushGaveUp.push(...list.filter((r) => r.push_tries >= MAX_TRIES).map((r) => r.id));
    list = list.filter((r) => r.push_tries < MAX_TRIES);
    pushRows.set(uid, list);
    if (!list.length) continue;
    if (used + subs.length > PUSHES_PER_RUN) continue; // next run
    used += subs.length;
    pushUsers.push(uid);
  }

  // ---- Record the attempts first (one batch) ----
  const emailTry = planned.flatMap((uid) => emailRows.get(uid)!.map((r) => r.id));
  const pushTry = pushUsers.flatMap((uid) => pushRows.get(uid)!.map((r) => r.id));
  const pre: D1PreparedStatement[] = [];
  if (emailTry.length) {
    pre.push(env.DB.prepare("UPDATE notifications SET email_tries = email_tries + 1 WHERE id IN (SELECT value FROM json_each(?))").bind(json(emailTry)));
    // The daily cap counts attempts (the conservative choice).
    pre.push(
      env.DB.prepare(
        `INSERT INTO notify_runs (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + CAST(?2 AS INTEGER) AS TEXT)`,
      ).bind(today, String(planned.length)),
    );
  }
  if (pushTry.length) {
    pre.push(env.DB.prepare("UPDATE notifications SET push_tries = push_tries + 1 WHERE id IN (SELECT value FROM json_each(?))").bind(json(pushTry)));
  }
  if (pre.length) await env.DB.batch(pre);

  // ---- Email ----
  if (planned.length) {
    let gmail: GmailSender | null = null;
    let refused = false;
    try {
      gmail = await gmailSender(env);
    } catch (err) {
      refused = err instanceof GmailAuthError && err.invalidGrant;
      console.error(err instanceof Error ? err.message : "gmail token", err instanceof GmailAuthError ? "" : err);
    }
    if (!gmail) {
      // Refused token: nothing is pending any more (the host reconnects). Other errors: retried.
      for (const uid of planned) (refused ? emailNone : emailFail).push(...emailRows.get(uid)!.map((r) => r.id));
    } else {
      const company = (await getSetting(env, SETTING.companyName)) ?? "";
      // Each email in its recipient's language (users.lang), else the instance default.
      const fallbackLang = await instanceLang(env);
      for (const uid of planned) {
        const list = emailRows.get(uid)!;
        const u = users.get(uid)!;
        const ids = list.map((r) => r.id);
        let ok = false;
        try {
          const link = unsubUrl(origin!, await unsubToken(env, uid));
          const lang = langOr(u.lang, fallbackLang);
          const content = composeEmail(list.map(viewOf), origin!, link, company, lang);
          const raw = toRaw(buildMessage({ fromName: company || DEFAULT_TITLES[lang], fromAddress: gmail.sender, to: u.email, unsubscribeUrl: link, ...content }));
          ok = await sendGmail(gmail.accessToken, raw);
        } catch (err) {
          console.error("email build failed", err instanceof Error ? err.message : String(err));
        }
        if (ok) {
          report.emailsSent++;
          emailSent.push(...ids);
        } else {
          report.emailsFailed++;
          emailFail.push(...ids);
        }
      }
    }
  }

  // ---- Push ----
  const outcome: PushOutcome = { ok: [], gone: [], failed: [] };
  const subject = vapidSubject(origin);
  await Promise.all(
    pushUsers.map(async (uid) => {
      const subs = subsByUser.get(uid)!;
      const o = await pushAll(env, subs, subject);
      outcome.ok.push(...o.ok);
      outcome.gone.push(...o.gone);
      outcome.failed.push(...o.failed);
      const ids = pushRows.get(uid)!.map((r) => r.id);
      if (o.ok.length) pushSent.push(...ids);
      else if (o.gone.length === subs.length) pushNone.push(...ids);
      else pushFail.push(...ids);
    }),
  );
  report.pushes = used;
  report.pushUsers = pushUsers.length;

  // ---- States (one batch) ----
  const stmts: D1PreparedStatement[] = [];
  const set = (col: "email" | "push", state: string, ids: string[]) => {
    if (ids.length) {
      stmts.push(env.DB.prepare(`UPDATE notifications SET ${col}_state = ? WHERE id IN (SELECT value FROM json_each(?))`).bind(state, json(ids)));
    }
  };
  const failed = (col: "email" | "push", ids: string[]) => {
    if (ids.length) {
      stmts.push(
        env.DB.prepare(
          `UPDATE notifications SET ${col}_state = CASE WHEN ${col}_tries >= ? THEN 'failed' ELSE 'pending' END
           WHERE id IN (SELECT value FROM json_each(?))`,
        ).bind(MAX_TRIES, json(ids)),
      );
    }
  };
  set("email", "sent", emailSent);
  set("email", "none", emailNone);
  set("email", "failed", emailGaveUp);
  failed("email", emailFail);
  set("push", "sent", pushSent);
  set("push", "none", pushNone);
  set("push", "failed", pushGaveUp);
  failed("push", pushFail);
  stmts.push(...pushOutcomeStmts(env, outcome));
  if (stmts.length) await env.DB.batch(stmts);

  const touched = new Set([...emailSent, ...emailNone, ...emailFail, ...emailGaveUp, ...pushSent, ...pushNone, ...pushFail, ...pushGaveUp]);
  report.carried = rows.filter((r) => !touched.has(r.id)).length;
  return report;
}
