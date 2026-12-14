// freezeClock() (test/helpers.ts) makes rate-limit tests independent of when they run: the whole test sits
// at the start of a fresh hour, so a fixed window (60 s, 10 min, 1 h) never rolls over mid-loop.
import { afterEach, describe, expect, it, vi } from "vitest";
import { now } from "../src/core/time";
import { freezeClock } from "./helpers";

afterEach(() => vi.restoreAllMocks());

describe("freezeClock", () => {
  it("stops time at the start of the next hour (+5 s), in the future, for every window size", async () => {
    const before = Date.now();
    const t = freezeClock();
    expect(t).toBeGreaterThan(before);
    expect(t - before).toBeLessThanOrEqual(3_600_000 + 5_000);
    const s = now();
    await new Promise((r) => setTimeout(r, 20));
    expect(now()).toBe(s);
    for (const w of [60, 600, 3600]) expect(s % w).toBe(5);
  });
});
