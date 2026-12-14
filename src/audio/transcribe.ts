import type { Env } from "../core/env";

export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
export const MAX_TRANSCRIPT_CHARS = 10_000;
/** Above this, Whisper itself thinks a segment is not speech. */
const NO_SPEECH = 0.6;

export interface WhisperSegment {
  text?: string;
  no_speech_prob?: number;
  avg_logprob?: number;
}
export interface WhisperResult {
  text?: string;
  segments?: WhisperSegment[];
}

/**
 * The only place that calls Workers AI. Tests replace `whisper.run` with
 * `vi.spyOn(whisper, "run")` because Workers AI is not reachable from tests.
 */
export const whisper = {
  async run(env: Env, audioBase64: string): Promise<WhisperResult> {
    return (await env.AI.run(WHISPER_MODEL, {
      audio: audioBase64,
      language: "ar",
      vad_filter: true,
      condition_on_previous_text: false,
    })) as WhisperResult;
  },
};

/** Base64 in 32 KB slices (fromCharCode.apply), joined once, one btoa call. */
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]));
  }
  return btoa(parts.join(""));
}

/**
 * Turns a Whisper response into the text to store, or null for "no speech".
 *
 * Whisper invents text on silence (typically "اشتركوا في القناة" or
 * "ترجمة نانسي قنقر"). The response is treated as empty when every segment has
 * a high no-speech probability. Individual segments are also dropped when
 * Whisper's own skip rule holds (high no-speech probability and low
 * confidence), which removes such phrases tacked onto the end of real speech.
 */
export function cleanTranscript(r: WhisperResult): string | null {
  const segs = Array.isArray(r.segments) ? r.segments : [];
  let text: string;
  if (segs.length > 0) {
    if (segs.every((s) => (s.no_speech_prob ?? 0) > NO_SPEECH)) return null;
    text = segs
      .filter((s) => !((s.no_speech_prob ?? 0) > NO_SPEECH && (s.avg_logprob ?? 0) < -1))
      .map((s) => (s.text ?? "").trim())
      .filter(Boolean)
      .join(" ");
    if (!text) text = typeof r.text === "string" ? r.text : "";
  } else {
    text = typeof r.text === "string" ? r.text : "";
  }
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > MAX_TRANSCRIPT_CHARS ? text.slice(0, MAX_TRANSCRIPT_CHARS) : text;
}

/** Transcribes an upload and records the result. Never throws. */
export async function transcribeUpload(env: Env, key: string, bytes: Uint8Array): Promise<void> {
  try {
    const result = await whisper.run(env, toBase64(bytes));
    const text = cleanTranscript(result ?? {});
    await env.DB.prepare(
      "UPDATE audio_uploads SET transcript = ?1, transcript_status = 'done' WHERE key = ?2 AND transcript_status = 'pending'",
    )
      .bind(text, key)
      .run();
  } catch (err) {
    console.error("transcription failed", key, err instanceof Error ? err.message : String(err));
    try {
      await env.DB.prepare(
        "UPDATE audio_uploads SET transcript_status = 'failed' WHERE key = ? AND transcript_status = 'pending'",
      )
        .bind(key)
        .run();
    } catch (e) {
      console.error("could not mark transcription failed", key, e);
    }
  }
}
