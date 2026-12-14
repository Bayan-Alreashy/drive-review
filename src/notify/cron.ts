import type { Env } from "../core/env";
import { DAY, now } from "../core/time";
import { dayKey } from "./gmail";

/** Notifications are kept this long. */
export const RETENTION_DAYS = 60;

/**
 * Daily: drop old notifications, old daily email counters, and the push devices of people with no live
 * session (signed out everywhere or expired: a push would only show «سجّل الدخول»). One batch.
 */
export async function dailyJob(env: Env, t = now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id NOT IN (SELECT user_id FROM sessions WHERE expires_at > ?)").bind(t),
    env.DB.prepare("DELETE FROM notifications WHERE created_at < ?").bind(t - RETENTION_DAYS * DAY),
    env.DB.prepare("DELETE FROM notify_runs WHERE key LIKE 'gmail_sent:%' AND key < ?").bind(dayKey(t - DAY)),
  ]);
}
