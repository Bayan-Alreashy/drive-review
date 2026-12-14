// Open from Drive: the PWA share target (GET /share). The bookmarklet: test/bookmarklet.test.js.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, ORIGIN } from "./helpers";

const F = "1FolderShareAAAAAAAAAA";
const V = "1VideoShareAAAAAAAAAAA";

afterEach(() => vi.restoreAllMocks());

const share = (q: Record<string, string>) => call(`/share?${new URLSearchParams(q)}`);

describe("GET /share (Web Share Target)", () => {
  it.each([
    [{ url: `https://drive.google.com/file/d/${V}/view?usp=drivesdk` }, `/v/${V}`],
    [{ url: `https://drive.google.com/drive/folders/${F}?usp=sharing` }, `/f/${F}`],
    [{ title: "cut-1.mp4", text: `https://drive.google.com/file/d/${V}/view?usp=drivesdk` }, `/v/${V}`],
    [{ text: `شوف هذا: https://drive.google.com/drive/u/0/folders/${F}.` }, `/f/${F}`],
    [{ url: `https://docs.google.com/a/example.com/file/d/${V}/edit` }, `/v/${V}`],
    [{ url: `${ORIGIN}/v/${V}?t=12` }, `/v/${V}`],
    [{ url: `${ORIGIN}/drive/folders/${F}` }, `/f/${F}`],
  ])("%j redirects to %s", async (q, to) => {
    const r = await share(q);
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe(to);
  });

  it("without a Drive or tool link it shows the not-found page (no redirect)", async () => {
    vi.spyOn(env.ASSETS, "fetch").mockImplementation(async () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }));
    for (const q of [{}, { text: "hello" }, { url: "" }] as Record<string, string>[]) {
      const r0 = await share(q);
      expect(r0.headers.get("Location"), JSON.stringify(q)).toBeNull();
    }
    for (const q of [{ text: "hello" }, { url: `https://evil.test/file/d/${V}/view` }, { url: "javascript:alert(1)" }] as Record<string, string>[]) {
      const r = await share(q);
      expect(r.headers.get("Location"), JSON.stringify(q)).toBeNull();
    }
  });

  it("changes nothing on POST", async () => {
    const r = await call("/share", { method: "POST", body: `url=https://drive.google.com/file/d/${V}/view`, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(r.headers.get("Location")).toBeNull();
  });
});
