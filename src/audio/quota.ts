/**
 * Account-wide guards for the free-plan quotas that voice notes spend:
 * KV writes/deletes/storage (one write per upload) and Workers AI neurons
 * (Whisper ~46.6 neurons per audio minute, 10,000 a day).
 *
 * Two kinds of counting, both required:
 * - Rolling 24 h counts on `audio_uploads` (what is stored right now).
 * - Fixed UTC-day counters in `rate_limits`, which survive row deletion. Rows
 *   leave `audio_uploads` when an unattached upload is replaced or a note is
 *   deleted, so the rolling counts alone could be reset by upload/delete loops.
 */
import type { Env } from "../core/env";
import { hit } from "../core/ratelimit";
import { DAY, now } from "../core/time";

export const GLOBAL_DAILY_UPLOADS = 400;
export const USER_DAILY_UPLOADS = 100;
export const MAX_UNATTACHED_PER_USER = 5;
/** Seconds of audio sent to Whisper per 24 h (150 min ≈ 7,000 neurons). */
export const TRANSCRIBE_DAILY_SECONDS = 150 * 60;

export interface UsageSnapshot {
  total: number;
  mine: number;
  transcribedSeconds: number;
}

/** One scan of the last 24 h of uploads. */
export async function usageLast24h(env: Env, userId: string): Promise<UsageSnapshot> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            COALESCE(SUM(uploader_id = ?1), 0) AS mine,
            COALESCE(SUM(CASE WHEN transcript_status IN ('pending', 'done', 'failed') THEN duration END), 0) AS transcribed
     FROM audio_uploads WHERE created_at > ?2`,
  )
    .bind(userId, now() - DAY)
    .first<{ total: number; mine: number; transcribed: number }>();
  return { total: row?.total ?? 0, mine: row?.mine ?? 0, transcribedSeconds: row?.transcribed ?? 0 };
}

/**
 * Counts this upload against the per-user and global daily counters.
 * Returns false (nothing more to do, answer 429) when either is over.
 * The global counter is only spent once the per-user one passes.
 */
export async function spendUploadSlot(env: Env, userId: string): Promise<boolean> {
  if (!(await hit(env, `audio-day:${userId}`, USER_DAILY_UPLOADS, DAY))) return false;
  return hit(env, "audio-day:all", GLOBAL_DAILY_UPLOADS, DAY);
}

/**
 * Adds `seconds` to today's transcription counter. Returns true when the
 * counter was under budget before this upload (so it may be transcribed).
 */
export async function spendTranscriptionSeconds(env: Env, seconds: number): Promise<boolean> {
  const t = now();
  const start = t - (t % DAY);
  const amount = Math.max(1, Math.ceil(seconds));
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (bucket, count, expires_at) VALUES (?1, ?2, ?3)
     ON CONFLICT (bucket) DO UPDATE SET count = count + ?2
     RETURNING count`,
  )
    .bind(`audio-ai-sec:${start}`, amount, start + DAY)
    .first<{ count: number }>();
  const after = row?.count ?? amount;
  return after - amount < TRANSCRIBE_DAILY_SECONDS;
}

/**
 * Keeps at most MAX_UNATTACHED_PER_USER - 1 unattached uploads for this user,
 * deleting the oldest rows (only while still unattached) and returning their
 * keys so the caller can delete the stored objects.
 */
export async function evictOldUnattached(env: Env, userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT key FROM audio_uploads WHERE uploader_id = ? AND note_id IS NULL ORDER BY created_at DESC, key DESC`,
  )
    .bind(userId)
    .all<{ key: string }>();
  const extra = results.slice(MAX_UNATTACHED_PER_USER - 1).map((r) => r.key);
  if (extra.length === 0) return [];
  const deleted = await env.DB.batch(
    extra.map((k) =>
      env.DB.prepare("DELETE FROM audio_uploads WHERE key = ? AND note_id IS NULL RETURNING key").bind(k),
    ),
  );
  return deleted.flatMap((r) => (r.results as { key: string }[]).map((x) => x.key));
}
