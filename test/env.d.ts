declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    AUDIO_KV: KVNamespace;
    AUDIO: import("../src/core/audio-store").AudioStore;
    AI: Ai;
    ASSETS: Fetcher;
    ENCRYPTION_KEY: string;
    SETUP_TOKEN: string;
    VAPID_PUBLIC?: string;
    VAPID_PRIVATE?: string;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}

/** Vite raw imports (file contents as a string), used by a few tests. */
declare module "*?raw" {
  const text: string;
  export default text;
}
