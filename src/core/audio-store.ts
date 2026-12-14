/**
 * Voice-recording storage on Workers KV (free plan, no payment card needed),
 * exposed through a small bucket-like API (put, get with range, head, delete), so
 * the rest of the code does not care where bytes live.
 *
 * Free-plan KV limits that matter here: 1 GB stored, 1,000 writes and 1,000
 * deletes a day, 25 MB per value (recordings are capped at 5 MB). New keys can
 * take up to ~60 s to be readable in other locations.
 */
export interface AudioObject {
  body: ReadableStream;
  size: number;
  httpEtag: string;
  httpMetadata: { contentType?: string };
}

export interface AudioStore {
  put(key: string, bytes: Uint8Array | ArrayBuffer, opts?: { httpMetadata?: { contentType?: string } }): Promise<void>;
  /** Whole object, or a byte range of it. Null when missing. */
  get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<AudioObject | null>;
  head(key: string): Promise<{ size: number; httpMetadata: { contentType?: string } } | null>;
  /** One key or many; missing keys are ignored. */
  delete(keys: string | string[]): Promise<void>;
}

interface Meta {
  contentType?: string;
  size: number;
  etag: string;
}

function streamOf(bytes: Uint8Array): ReadableStream {
  return new Response(bytes).body!;
}

export function kvAudioStore(kv: KVNamespace): AudioStore {
  return {
    async put(key, bytes, opts) {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      // No content hash (CPU): keys are never reused, so size + write time is unique enough.
      const etag = `${u8.byteLength.toString(16)}-${Date.now().toString(36)}`;
      const meta: Meta = { contentType: opts?.httpMetadata?.contentType, size: u8.byteLength, etag };
      await kv.put(key, u8, { metadata: meta });
    },

    async get(key, opts) {
      if (!opts?.range) {
        // Whole object: stream it straight from KV, no buffering.
        const { value, metadata } = await kv.getWithMetadata<Meta>(key, "stream");
        if (!value) return null;
        if (typeof metadata?.size === "number") {
          return {
            body: value,
            size: metadata.size,
            httpEtag: `"${metadata.etag ?? metadata.size}"`,
            httpMetadata: { contentType: metadata.contentType },
          };
        }
        // Old object without size metadata: fall back to reading it.
        const all = new Uint8Array(await new Response(value).arrayBuffer());
        return { body: streamOf(all), size: all.byteLength, httpEtag: `"${all.byteLength}"`, httpMetadata: { contentType: metadata?.contentType } };
      }
      // KV has no range reads: read the value, send the slice.
      const { value, metadata } = await kv.getWithMetadata<Meta>(key, "arrayBuffer");
      if (!value) return null;
      const all = new Uint8Array(value);
      const r = opts?.range;
      const part = r ? all.subarray(r.offset, r.offset + r.length) : all;
      return {
        body: streamOf(part),
        size: all.byteLength,
        httpEtag: `"${metadata?.etag ?? all.byteLength}"`,
        httpMetadata: { contentType: metadata?.contentType },
      };
    },

    async head(key) {
      // Metadata only: open the value as a stream and cancel it unread.
      const { value, metadata } = await kv.getWithMetadata<Meta>(key, "stream");
      if (!value) return null;
      if (typeof metadata?.size === "number") {
        await value.cancel().catch(() => {});
        return { size: metadata.size, httpMetadata: { contentType: metadata.contentType } };
      }
      const size = (await new Response(value).arrayBuffer()).byteLength; // old object without size metadata
      return { size, httpMetadata: { contentType: metadata?.contentType } };
    },

    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      // Sequential in small groups to stay well inside per-request subrequest limits.
      for (let i = 0; i < list.length; i += 25) {
        await Promise.all(list.slice(i, i + 25).map((k) => kv.delete(k)));
      }
    },
  };
}

/** Adds `AUDIO` (the store) to an env that only has the KV binding. */
export function withAudioStore<E extends { AUDIO_KV: KVNamespace; AUDIO?: AudioStore }>(env: E): E & { AUDIO: AudioStore } {
  if (env.AUDIO) return env as E & { AUDIO: AudioStore };
  return { ...env, AUDIO: kvAudioStore(env.AUDIO_KV) };
}
