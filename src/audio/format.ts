/** Audio formats accepted for voice notes, and their content checks. */

export const MAX_AUDIO_BYTES = 5 * 1024 * 1024;
export const MIN_DURATION = 0.3;
export const MAX_DURATION = 180;

export type AudioMime = "audio/mp4" | "audio/webm" | "audio/ogg" | "audio/mpeg";

/** File extension used in the store key and the download file name. */
export const EXT: Record<AudioMime, string> = {
  "audio/mp4": "m4a",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
};

/** "audio/webm;codecs=opus" -> "audio/webm", or null when not accepted. */
export function baseMime(contentType: string | undefined | null): AudioMime | null {
  const base = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  return base in EXT ? (base as AudioMime) : null;
}

/** Do the first bytes look like the declared container? */
export function magicMatches(mime: AudioMime, b: Uint8Array): boolean {
  switch (mime) {
    case "audio/mp4": // ISO BMFF: box size (4 bytes), then "ftyp"
      return b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70;
    case "audio/webm": // EBML header
      return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    case "audio/ogg": // "OggS"
      return b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53;
    case "audio/mpeg": // "ID3" tag, or an MPEG audio frame sync (11 set bits)
      return (
        (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) ||
        (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)
      );
  }
}

/** Parses X-Audio-Duration. Returns seconds, "too_long", or null when invalid. */
export function parseDuration(v: string | undefined | null): number | "too_long" | null {
  if (!v || !/^\d{1,4}(\.\d{1,6})?$/.test(v.trim())) return null;
  const d = Number(v.trim());
  if (!Number.isFinite(d)) return null;
  if (d > MAX_DURATION) return "too_long";
  if (d < MIN_DURATION) return null;
  return Math.round(d * 100) / 100;
}

/**
 * Reads a request body into memory, stopping as soon as it exceeds `max`
 * bytes. Returns null when it is too large.
 */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export type ByteRange = { offset: number; length: number };

/**
 * Parses a single-range `Range: bytes=...` header against a known size.
 * Returns undefined for "no usable range" (serve the whole file), or
 * "unsatisfiable" for 416.
 */
export function parseRange(header: string | undefined | null, size: number): ByteRange | "unsatisfiable" | undefined {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return undefined; // multi-range or malformed: ignore, send everything
  const [, a, b] = m;
  if (a === "" && b === "") return undefined;
  if (a === "") {
    const suffix = Number(b);
    if (suffix === 0 || size === 0) return "unsatisfiable";
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }
  const start = Number(a);
  if (start >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  if (end < start) return "unsatisfiable";
  return { offset: start, length: end - start + 1 };
}
