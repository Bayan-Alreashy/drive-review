import type { Env } from "../core/env";
import { DAY, now } from "../core/time";

const BATCH = 500;
const MAX_BATCHES = 20;
/** A transcription still pending after this long never finished. */
export const STALE_PENDING_SECONDS = 15 * 60;

/**
 * Daily: remove audio uploads never attached to a note (older than 1 day).
 * Rows are deleted first in one statement (so an upload attached at the same
 * moment is never removed), then their stored recordings. A failed delete is
 * retried once, then recorded in deletion_failures for the notes daily job.
 * Also marks transcriptions stuck in `pending` (worker killed mid-call) as
 * `failed`, so the UI stops waiting for them.
 */
export async function dailyJob(env: Env): Promise<void> {
  await env.DB.prepare(
    "UPDATE audio_uploads SET transcript_status = 'failed' WHERE transcript_status = 'pending' AND created_at < ?",
  )
    .bind(now() - STALE_PENDING_SECONDS)
    .run();

  const cutoff = now() - DAY;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { results } = await env.DB.prepare(
      `DELETE FROM audio_uploads
       WHERE note_id IS NULL AND key IN (
         SELECT key FROM audio_uploads WHERE note_id IS NULL AND created_at < ?1 LIMIT ?2
       )
       RETURNING key`,
    )
      .bind(cutoff, BATCH)
      .all<{ key: string }>();
    const keys = results.map((r) => r.key);
    if (keys.length === 0) break;
    await deleteObjects(env, keys);
    if (keys.length < BATCH) break;
  }
}

/** Deletes stored objects; failures go to deletion_failures. Never throws for store errors. */
export async function deleteObjects(env: Env, keys: string[]): Promise<void> {
  try {
    await env.AUDIO.delete(keys);
    return;
  } catch {
    /* retry once */
  }
  try {
    await env.AUDIO.delete(keys);
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const t = now();
    await env.DB.batch(
      keys.map((k) =>
        env.DB.prepare(
          "INSERT INTO deletion_failures (audio_key, error, attempts, created_at, last_attempt_at) VALUES (?, ?, 2, ?, ?)",
        ).bind(k, msg, t, t),
      ),
    );
  }
}
