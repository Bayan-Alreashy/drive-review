import type { Env } from "../core/env";
import { getBool, getSetting, SETTING } from "../core/settings";
import { DAY, now } from "../core/time";
import { DAILY_ROUNDS, deleteNotesWhere, retryDeletionFailures } from "./delete";

/**
 * Daily: auto-delete old notes (if enabled, at most
 * DAILY_ROUNDS rounds of 90; the rest goes on the next days) and retry failed
 * or pending store deletions (at most RETRY_KEYS_PER_RUN keys).
 */
export async function dailyJob(env: Env): Promise<void> {
  if (await getBool(env, SETTING.autoDeleteEnabled)) {
    const days = Number.parseInt((await getSetting(env, SETTING.autoDeleteDays)) ?? "", 10);
    const keepDays = Number.isInteger(days) && days >= 1 && days <= 3650 ? days : 30;
    await deleteNotesWhere(env, "created_at < ?", [now() - keepDays * DAY], DAILY_ROUNDS);
  }
  await retryDeletionFailures(env);
}
