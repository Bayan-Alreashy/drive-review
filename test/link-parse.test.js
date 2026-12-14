// Unit tests for the /links page parser (pure, no DOM).
import { describe, it, expect } from "vitest";
import { extractDriveId, parseLinks, MAX_ITEMS } from "../public/js/link-parse.js";
import { extractDriveId as serverExtract } from "../src/drive/links";

const ORIGIN = "https://review.example.test";
const F = "1AbCdEfGhIjKlMnOp";
const V = "1ZyXwVuTsRqPoNm_-9";

describe("extractDriveId (browser copy)", () => {
  const cases = [
    `https://drive.google.com/drive/folders/${F}`,
    `https://drive.google.com/drive/folders/${F}?usp=sharing`,
    `https://drive.google.com/drive/u/1/folders/${F}`,
    `https://drive.google.com/file/d/${V}/view?usp=drive_link`,
    `drive.google.com/file/d/${V}`,
    `https://drive.google.com/open?id=${V}`,
    `https://drive.google.com/uc?id=${V}&export=download`,
    `https://docs.google.com/a/example.com/file/d/${V}/edit`,
    `https://drive.google.com/drive/mobile/folders/${F}`,
    `https://drive.google.com/drive/u/0/mobile/folders/${F}?usp=sharing`,
    `https://drive.google.com/file/u/0/d/${V}/view`,
    V,
    "https://example.com/file/d/1ZyXwVuTsRqPoNm",
    "https://drive.google.com/file/d/short/view",
    "ftp://drive.google.com/file/d/1ZyXwVuTsRqPoNm",
    "not a link",
    "",
  ];
  it.each(cases)("matches the server for %s", (input) => {
    expect(extractDriveId(input)).toBe(serverExtract(input));
  });
});

describe("parseLinks", () => {
  it("accepts Drive links with the domain swapped for the tool's own", () => {
    const r = parseLinks(`${ORIGIN}/drive/folders/${F}?usp=sharing\n${ORIGIN}/file/d/${V}/view\n${ORIGIN}/open?id=1Opened0000000000\nhttps://other.example/drive/folders/1Other00000000000`, ORIGIN);
    expect(r.items).toEqual([
      { id: F, kind: "folder" },
      { id: V, kind: "video" },
      { id: "1Opened0000000000", kind: null },
    ]);
    expect(r.bad).toEqual(["https://other.example/drive/folders/1Other00000000000"]);
  });

  it("finds links on separate lines, with any separators", () => {
    const text = `https://drive.google.com/drive/folders/${F}\n\nhttps://drive.google.com/file/d/${V}/view , https://drive.google.com/file/d/1Another000000000/view،https://drive.google.com/open?id=1Opened0000000000`;
    const r = parseLinks(text, ORIGIN);
    expect(r.items).toEqual([
      { id: F, kind: "folder" },
      { id: V, kind: "video" },
      { id: "1Another000000000", kind: "video" },
      { id: "1Opened0000000000", kind: null },
    ]);
    expect(r.bad).toEqual([]);
  });

  it("lists lines without a Drive link", () => {
    const r = parseLinks(`مرحبا\nhttps://example.com/x\nشوف هذا https://drive.google.com/file/d/${V}/view`, ORIGIN);
    expect(r.items).toEqual([{ id: V, kind: "video" }]);
    expect(r.bad).toEqual(["مرحبا", "https://example.com/x"]);
  });

  it("does not take English words inside a sentence for IDs", () => {
    const r = parseLinks("please_check_this_montage now", ORIGIN);
    expect(r.items).toEqual([]);
    expect(r.bad).toEqual(["please_check_this_montage now"]);
  });

  it("accepts a bare ID on its own line", () => {
    expect(parseLinks(`  ${V}  `, ORIGIN).items).toEqual([{ id: V, kind: null }]);
  });

  it("accepts this tool's own links", () => {
    const r = parseLinks(`${ORIGIN}/v/${V}?t=12&m=abcdefghij\n${ORIGIN}/f/${F}/notes\nhttps://other.example/v/${V}`, ORIGIN);
    expect(r.items).toEqual([
      { id: V, kind: "video" },
      { id: F, kind: "folder" },
    ]);
    expect(r.bad).toEqual([`https://other.example/v/${V}`]);
  });

  it("strips brackets and quotes around links", () => {
    expect(parseLinks(`(https://drive.google.com/file/d/${V}/view) «https://drive.google.com/drive/folders/${F}»`, ORIGIN).items).toEqual([
      { id: V, kind: "video" },
      { id: F, kind: "folder" },
    ]);
  });

  it("drops repeats", () => {
    const r = parseLinks(`https://drive.google.com/file/d/${V}/view\nhttps://drive.google.com/open?id=${V}`, ORIGIN);
    expect(r.items).toEqual([{ id: V, kind: "video" }]);
  });

  it("handles empty input", () => {
    expect(parseLinks("", ORIGIN)).toEqual({ items: [], bad: [] });
    expect(parseLinks("  \n \n", ORIGIN)).toEqual({ items: [], bad: [] });
  });

  it("caps at 20 per request", () => {
    expect(MAX_ITEMS).toBe(20);
  });
});

import { BUILT_IN, MAX_TEMPLATES, TEMPLATES_KEY, readTemplates, removeTemplate, saveTemplate } from "../public/js/link-templates.js";

function memoryStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), m };
}

describe("link message templates", () => {
  it("saves, lists newest first and removes", () => {
    const s = memoryStore();
    expect(saveTemplate("  وصلت   النسخة  ", s)).toBe("saved");
    expect(saveTemplate("ثانية", s)).toBe("saved");
    expect(readTemplates(s)).toEqual(["ثانية", "وصلت النسخة"]);
    removeTemplate("ثانية", s);
    expect(readTemplates(s)).toEqual(["وصلت النسخة"]);
    expect(JSON.parse(s.m.get(TEMPLATES_KEY))).toEqual(["وصلت النسخة"]);
  });

  it("refuses empty, too long, repeated and built-in text", () => {
    const s = memoryStore();
    expect(saveTemplate("   ", s)).toBe("empty");
    expect(saveTemplate("x".repeat(121), s)).toBe("empty");
    expect(saveTemplate(BUILT_IN[0], s)).toBe("exists");
    saveTemplate("مرة", s);
    expect(saveTemplate("مرة", s)).toBe("exists");
  });

  it("keeps at most 10", () => {
    const s = memoryStore();
    for (let i = 0; i < MAX_TEMPLATES; i++) expect(saveTemplate(`قالب ${i}`, s)).toBe("saved");
    expect(saveTemplate("واحد زيادة", s)).toBe("full");
    expect(readTemplates(s)).toHaveLength(10);
  });

  it("ignores broken storage", () => {
    const s = memoryStore();
    s.setItem(TEMPLATES_KEY, "{oops");
    expect(readTemplates(s)).toEqual([]);
    s.setItem(TEMPLATES_KEY, JSON.stringify(["ok", 5, "", null]));
    expect(readTemplates(s)).toEqual(["ok"]);
  });
});
