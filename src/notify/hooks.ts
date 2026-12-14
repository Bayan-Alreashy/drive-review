import type { Env } from "../core/env";
import { randomId } from "../core/crypto";
import { getSetting, SETTING } from "../core/settings";
import { MAX_SUBSCRIPTIONS_PER_USER, pushAll, pushConfigured, pushOutcomeStmts, vapidSubject, type Subscription } from "./push";
import { cleanText } from "./text";

/** What a new reply hook gets. The parent's body is for the parent's author only (the push text). */
export interface ReplyCreated {
  parent: { id: string; videoId: string; authorId: string; body: string | null };
  reply: { id: string; noteId: string; body: string; author: { id: string; name: string }; createdAt: number };
}

/** At most one reply push per recipient per parent note in this time; later replies only get a row. */
export const REPLY_PUSH_GAP = 10 * 60;

/**
 * Called after a reply is stored (through `ctx.waitUntil` when the request has an execution context).
 * Writes a `reply` notification for the parent's author (never for a reply to oneself) and pushes to
 * their devices right away; no email. The row keeps the parent note's ID and the video, not any text
 * and no folder: the start of the parent (the recipient's own words) is read when the notification is
 * shown. The reply text is never stored or sent.
 *
 * Pushes are collapsed: if this person already got (or is getting) a push for a reply on the same note
 * in the last REPLY_PUSH_GAP, the new row is written with push "none". The attempt is recorded in the
 * insert (push_tries = 1) before sending; a failed push stays pending for the hourly scan.
 * D1: 2 batches. Subrequests: ≤ MAX_SUBSCRIPTIONS_PER_USER pushes.
 */
export async function onReplyCreated(env: Env, _ctx: ExecutionContext | null, event: ReplyCreated): Promise<void> {
  const recipient = event.parent.authorId;
  if (!recipient || recipient === event.reply.author.id) return;
  const id = randomId();
  const canPush = pushConfigured(env) ? 1 : 0;
  const [ins, subsRes] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO notifications (id, user_id, kind, video_id, note_id, actors, count, created_at, email_state, push_state, push_tries)
       SELECT ?1, ?2, 'reply', ?3, ?4, ?5, 1, ?6, 'none', s.state, CASE WHEN s.state = 'pending' THEN 1 ELSE 0 END
       FROM (SELECT CASE WHEN ?7 = 1 AND COALESCE((SELECT push_on FROM notify_prefs WHERE user_id = ?2), 1) = 1
                          AND EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = ?2)
                          AND EXISTS (SELECT 1 FROM sessions WHERE user_id = ?2 AND expires_at > ?6)
                          AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.user_id = ?2 AND x.kind = 'reply' AND x.note_id = ?4
                                          AND x.created_at > ?6 - ?8 AND x.push_state IN ('sent', 'pending'))
                     THEN 'pending' ELSE 'none' END AS state) s
       WHERE EXISTS (SELECT 1 FROM users WHERE id = ?2)
       RETURNING push_state`,
    ).bind(
      id,
      recipient,
      event.parent.videoId,
      event.parent.id,
      JSON.stringify([cleanText(event.reply.author.name, 40)]),
      event.reply.createdAt,
      canPush,
      REPLY_PUSH_GAP,
    ),
    env.DB.prepare(`SELECT id, user_id, endpoint FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ${MAX_SUBSCRIPTIONS_PER_USER}`).bind(
      recipient,
    ),
  ]);
  const state = (ins?.results?.[0] as { push_state?: string } | undefined)?.push_state;
  const subs = (subsRes?.results ?? []) as Subscription[];
  if (state !== "pending" || !subs.length) return;

  const outcome = await pushAll(env, subs, vapidSubject(await getSetting(env, SETTING.siteOrigin)));
  const next = outcome.ok.length ? "sent" : outcome.gone.length === subs.length ? "none" : "pending";
  await env.DB.batch([
    env.DB.prepare("UPDATE notifications SET push_state = ? WHERE id = ?").bind(next, id),
    ...pushOutcomeStmts(env, outcome),
  ]);
}

/** Routes call the hooks through this object, so tests can spy on them. */
export const hooks = { onReplyCreated };
