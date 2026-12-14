// Open from Drive: the manifest's share target and the admin's bookmarklet (pure, no DOM).
import { describe, expect, it } from "vitest";
import manifestText from "../public/manifest.webmanifest?raw";
import { bookmarkletHref } from "../public/admin/bookmarklet.js";

const F = "1FolderShareAAAAAAAAAA";
const V = "1VideoShareAAAAAAAAAAA";

describe("manifest share_target", () => {
  it("is a GET to /share with url, text and title", () => {
    const m = JSON.parse(manifestText);
    expect(m.share_target).toEqual({ action: "/share", method: "GET", params: { title: "title", text: "text", url: "url" } });
  });
});

describe("bookmarklet", () => {
  const run = (href, origin = "https://tool.example") => {
    const code = decodeURIComponent(bookmarkletHref(origin).replace(/^javascript:/, ""));
    const loc = { href };
    new Function("location", code)(loc);
    return loc.href;
  };
  it("swaps drive.google.com and docs.google.com for the tool's domain", () => {
    expect(run(`https://drive.google.com/drive/folders/${F}?usp=sharing`)).toBe(`https://tool.example/drive/folders/${F}?usp=sharing`);
    expect(run(`https://drive.google.com/file/d/${V}/view`)).toBe(`https://tool.example/file/d/${V}/view`);
    expect(run(`https://docs.google.com/file/d/${V}/edit`)).toBe(`https://tool.example/file/d/${V}/edit`);
  });
  it("opens the tool's home anywhere else", () => {
    expect(run("https://evil.test/drive/folders/x")).toBe("https://tool.example/");
    expect(run("https://drive.google.com.evil.test/drive/folders/x")).toBe("https://tool.example/");
  });
  it("only accepts an https origin", () => {
    expect(() => bookmarkletHref("javascript:alert(1)")).toThrow();
    expect(bookmarkletHref("http://localhost:8787")).toMatch(/^javascript:/);
  });
});
