import { applyD1Migrations, env } from "cloudflare:test";

import { kvAudioStore } from "../src/core/audio-store";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
// The Worker builds this from AUDIO_KV; tests share one object so they can spy on it.
env.AUDIO = kvAudioStore(env.AUDIO_KV);
