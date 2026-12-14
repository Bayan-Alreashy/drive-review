// "Share link" on the folder and watch pages (public/js/ui/share-link.js): pure decision, no DOM.
import { describe, expect, it, vi } from "vitest";
import { shareOrCopy, shareUrl } from "../public/js/share-url.js";
import headerSource from "../public/js/ui/header.js?raw";
import appSource from "../public/js/app.js?raw";
import swSource from "../public/sw.js?raw";
import folderSource from "../public/js/views/folder.js?raw";
import watchSource from "../public/js/views/watch.js?raw";

const ORIGIN = "https://review.example.test";
const V = "1VideoAlphaAbcdefghij";
const F = "1FolderDemoAbcdefghij";

describe("shareUrl", () => {
  it("is the clean tool link: no time, folder or message", () => {
    expect(shareUrl("video", V, ORIGIN)).toBe(`${ORIGIN}/v/${V}`);
    expect(shareUrl("folder", F, ORIGIN)).toBe(`${ORIGIN}/f/${F}`);
  });
});

describe("shareOrCopy", () => {
  const data = { url: `${ORIGIN}/v/${V}`, title: "cut 1" };

  it("uses the share sheet on phones", async () => {
    const share = vi.fn(async () => {});
    const copy = vi.fn(async () => true);
    expect(await shareOrCopy(data, { share, copy, coarse: true })).toBe("shared");
    expect(share).toHaveBeenCalledWith(data);
    expect(copy).not.toHaveBeenCalled();
  });

  it("copies on computers, or where there is no share sheet", async () => {
    const share = vi.fn(async () => {});
    const copy = vi.fn(async () => true);
    expect(await shareOrCopy(data, { share, copy, coarse: false })).toBe("copied");
    expect(await shareOrCopy(data, { share: undefined, copy, coarse: true })).toBe("copied");
    expect(share).not.toHaveBeenCalled();
    expect(copy).toHaveBeenCalledWith(data.url);
  });

  it("does nothing more when the person closes the share sheet", async () => {
    const abort = Object.assign(new Error("x"), { name: "AbortError" });
    const copy = vi.fn(async () => true);
    expect(await shareOrCopy(data, { share: async () => Promise.reject(abort), copy, coarse: true })).toBe("cancelled");
    expect(copy).not.toHaveBeenCalled();
  });

  it("falls back to copying when sharing fails", async () => {
    const copy = vi.fn(async () => true);
    expect(await shareOrCopy(data, { share: async () => Promise.reject(new TypeError("no")), copy, coarse: true })).toBe("copied");
    expect(await shareOrCopy(data, { share: undefined, copy: async () => false, coarse: false })).toBe("failed");
  });
});

describe("where it is", () => {
  it("is on the folder and watch pages", () => {
    expect(folderSource).toContain("shareLinkButton(");
    expect(watchSource).toContain("shareLinkButton(");
  });
  it("replaces the header's open-the-copied-link control", () => {
    expect(headerSource).not.toContain("clipboard-link");
    expect(appSource).not.toContain("clipboard-link");
    expect(swSource).not.toContain("clipboard-link");
    expect(swSource).toContain("/js/ui/share-link.js");
    expect(swSource).toContain("/js/share-url.js");
  });
});
