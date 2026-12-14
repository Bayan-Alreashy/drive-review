import type { Env } from "../core/env";

export const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";

/** A valid 1-second, 16 kHz, mono, 16-bit PCM WAV file of silence. */
export function silentWav(seconds = 1, sampleRate = 16_000): Uint8Array {
  const dataLen = seconds * sampleRate * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  v.setUint32(4, 36 + dataLen, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  ascii(36, "data");
  v.setUint32(40, dataLen, true);
  return new Uint8Array(buf);
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Runs Whisper on a short silent clip to confirm Workers AI works.
 * Called through `aiCheck.run` so tests can replace it.
 */
async function runWhisperCheck(env: Env): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = (await env.AI.run(WHISPER_MODEL, { audio: toBase64(silentWav()) })) as unknown;
    if (!res || typeof res !== "object") return { ok: false, error: "Unexpected response from Workers AI" };
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.slice(0, 200) };
  }
}

export const aiCheck = { run: runWhisperCheck };
