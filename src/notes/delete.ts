import type { Env } from "../core/env";
import { ID_PATTERN } from "../core/crypto";
import { now } from "../core/time";
import { chunk, placeholders } from "./validate";

/** D1 allows 100 bound parameters per statement; stay below it. */
export const ID_CHUNK = 90;
/** Keys per store delete call (the KV adapter deletes them in small groups). */
const R2_CHUNK = 1000;
/** Rounds of ID_CHUNK notes per HTTP request for the bulk "where" deletes. */
export const REQUEST_ROUNDS = 3;
/** Rounds of ID_CHUNK notes for the daily job. */
// 6 rounds x 90 + up to 200 retries stays under the free KV limit of 1,000 deletes a day.
export const DAILY_ROUNDS = 6;
/** Store keys retried per daily run (free KV allows 1,000 deletes a day). */
export const RETRY_KEYS_PER_RUN = 200;

/** Outbox value of `deletion_failures.error` before the first delete attempt. */
const PENDING = "pending";

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

/** A `deletion_failures` row: the outbox entry for one store key. */
interface OutboxEntry {
  id: number;
  audio_key: string;
}

/**
 * Deletes stored recordings (env.AUDIO). On failure retries once, then records every key of the
 * failed call in `deletion_failures` for the daily job.
 */
export async function deleteAudioObjects(env: Env, keys: string[]): Promise<void> {
  for (const part of chunk(keys, R2_CHUNK)) {
    const err = await deleteWithRetry(env, part);
    if (err === null) continue;
    console.error("audio delete failed; queued for retry", err);
    const t = now();
    const error = errText(err);
    await env.DB.batch(
      part.map((key) =>
        env.DB.prepare(
          "INSERT INTO deletion_failures (audio_key, error, attempts, created_at, last_attempt_at) VALUES (?, ?, 2, ?, ?)",
        ).bind(key, error, t, t),
      ),
    );
  }
}

/** Tries a store delete twice. Returns null on success, else the last error. */
async function deleteWithRetry(env: Env, keys: string[], tries = 2): Promise<unknown> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      await env.AUDIO.delete(keys);
      return null;
    } catch (err) {
      lastErr = err ?? new Error("delete failed");
    }
  }
  return lastErr;
}

/**
 * Deletes the store objects of outbox entries, then their outbox rows (one D1
 * batch). On failure the rows stay for the daily retry with `attempts`
 * increased by the number of tries (one statement per 90 rows, one batch).
 */
async function flushOutbox(env: Env, entries: OutboxEntry[], tries = 2, group = R2_CHUNK): Promise<void> {
  if (!entries.length) return;
  const ok: number[] = [];
  const failed: { ids: number[]; error: string }[] = [];
  for (const part of chunk(entries, group)) {
    const err = await deleteWithRetry(env, [...new Set(part.map((e) => e.audio_key))], tries);
    if (err === null) ok.push(...part.map((e) => e.id));
    else failed.push({ ids: part.map((e) => e.id), error: errText(err) });
  }
  const t = now();
  const stmts: D1PreparedStatement[] = [];
  for (const ids of chunk(ok, ID_CHUNK)) {
    stmts.push(env.DB.prepare(`DELETE FROM deletion_failures WHERE id IN (${placeholders(ids.length)})`).bind(...ids));
  }
  for (const f of failed) {
    console.error("audio delete failed; left for the daily retry", f.error);
    for (const ids of chunk(f.ids, ID_CHUNK)) {
      stmts.push(
        env.DB.prepare(
          `UPDATE deletion_failures SET attempts = attempts + ?, error = ?, last_attempt_at = ?
           WHERE id IN (${placeholders(ids.length)})`,
        ).bind(tries, f.error, t, ...ids),
      );
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
}

/**
 * Deletes the rows of up to ID_CHUNK notes (their replies, notes, note_tags,
 * the attached audio_uploads row) and, in the same D1 batch, queues their audio
 * keys in the `deletion_failures` outbox. Reply IDs in `part` are skipped
 * (replies are deleted only with their note or by their own route).
 * Returns the count of notes and the queued entries.
 */
async function deleteChunkRows(env: Env, part: string[]): Promise<{ deleted: number; outbox: OutboxEntry[] }> {
  const ph = placeholders(part.length);
  const t = now();
  const [queued, , , notesRes] = await env.DB.batch([
    // Before the notes go, so the keys can be read from them.
    env.DB.prepare(
      `INSERT INTO deletion_failures (audio_key, error, attempts, created_at, last_attempt_at)
       SELECT audio_key, '${PENDING}', 0, ?, ? FROM notes WHERE id IN (${ph}) AND parent_id IS NULL AND audio_key IS NOT NULL
       RETURNING id, audio_key`,
    ).bind(t, t, ...part),
    env.DB.prepare(`DELETE FROM note_tags WHERE note_id IN (${ph})`).bind(...part),
    // Replies first (text only: no tags, no audio). The foreign key cascades too; this does not rely on it.
    env.DB.prepare(`DELETE FROM notes WHERE parent_id IN (${ph})`).bind(...part),
    env.DB.prepare(`DELETE FROM notes WHERE id IN (${ph}) AND parent_id IS NULL`).bind(...part),
    // After the notes, because notes.audio_key references audio_uploads.key.
    env.DB.prepare(`DELETE FROM audio_uploads WHERE note_id IN (${ph})`).bind(...part),
  ]);
  return { deleted: notesRes?.meta.changes ?? 0, outbox: (queued?.results ?? []) as OutboxEntry[] };
}

/**
 * Deletes notes by ID: the rows in one D1 batch per chunk of 90 (which also
 * queues the audio keys in the outbox), then the store objects, then the
 * outbox rows. No permission checks: callers decide which IDs the user may
 * delete. Unknown IDs are ignored. Returns the number of notes deleted.
 */
export async function deleteNotes(env: Env, ids: string[]): Promise<number> {
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && ID_PATTERN.test(id)))];
  let deleted = 0;
  const outbox: OutboxEntry[] = [];
  for (const part of chunk(unique, ID_CHUNK)) {
    const r = await deleteChunkRows(env, part);
    deleted += r.deleted;
    outbox.push(...r.outbox);
  }
  await flushOutbox(env, outbox);
  return deleted;
}

/**
 * Deletes notes matching a WHERE clause (fixed SQL, bound params) in rounds of
 * ID_CHUNK, at most `maxRounds` rounds (2 D1 calls each, plus one final batch),
 * so a single invocation stays within D1's per-invocation query budget.
 * `more` is true when matching notes are left.
 */
export async function deleteNotesWhere(
  env: Env,
  where: string,
  params: (string | number)[],
  maxRounds = REQUEST_ROUNDS,
): Promise<{ deleted: number; more: boolean }> {
  let deleted = 0;
  let more = false;
  const outbox: OutboxEntry[] = [];
  for (let round = 0; round < maxRounds; round++) {
    // Notes only: their replies go with them.
    const { results } = await env.DB.prepare(`SELECT id FROM notes WHERE parent_id IS NULL AND (${where}) LIMIT ${ID_CHUNK + 1}`)
      .bind(...params)
      .all<{ id: string }>();
    if (!results.length) {
      more = false;
      break;
    }
    const r = await deleteChunkRows(env, results.slice(0, ID_CHUNK).map((x) => x.id));
    deleted += r.deleted;
    outbox.push(...r.outbox);
    more = results.length > ID_CHUNK;
    if (!more || r.deleted === 0) break;
  }
  await flushOutbox(env, outbox);
  return { deleted, more };
}

/**
 * Retries store deletions recorded in `deletion_failures` (failed or still
 * pending outbox rows), at most `limit` keys per run: one SELECT, the store
 * deletes, then one D1 batch that drops the done rows and bumps the rest.
 */
export async function retryDeletionFailures(env: Env, limit = RETRY_KEYS_PER_RUN): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, audio_key FROM deletion_failures ORDER BY last_attempt_at, id LIMIT ?",
  )
    .bind(Math.min(limit, RETRY_KEYS_PER_RUN))
    .all<OutboxEntry>();
  // Groups of 50 keys so one bad group does not hold back the others; one try each.
  await flushOutbox(env, results, 1, 50);
}
