// Unit tests for the pure front-end module (no DOM). Runs in the same vitest pool as the server tests.
import { describe, it, expect } from "vitest";
import { useLang } from "../public/js/i18n.js";
import {
  SORTS,
  DEFAULT_SORT,
  BULK_IDS,
  BULK_VIDEOS,
  navKey,
  readView,
  writeView,
  noteFiltersActive,
  hasActiveFilters,
  clearFilters,
  effectiveSort,
  dayBounds,
  noteMatches,
  searchableNotes,
  groupByVideo,
  videoMatches,
  filterVideos,
  sortVideos,
  batchIds,
  isDriveIdLike,
  parseNav,
  neighbors,
  noteText,
  quoteText,
  replyLines,
  allNotesText,
} from "../public/js/note-filters.js";

// These tests check the Arabic copy; the language is per device in the app (public/js/i18n.js).
useLang("ar");

const URGENT = "tag_urgent_000000000000";
const EMPTY = { sort: null, has: "", status: "", urgent: false, when: "", kind: "", tag: "" };
// The filters use the device's own day, so build times in local time.
const at = (y, m, d, hh = 12, mm = 0) => Math.floor(new Date(y, m - 1, d, hh, mm).getTime() / 1000);
const NOW = new Date(2026, 11, 8, 15, 0); // 8 Dec 2026, 15:00 local

const note = (o = {}) => ({
  id: "n1",
  videoId: "v1",
  at: 83,
  kind: "text",
  body: "نص",
  status: "open",
  author: { name: "سارة" },
  createdAt: at(2026, 12, 8),
  tags: [],
  audio: null,
  ...o,
});
const video = (id, name, createdTime = "") => ({ id, name, createdTime });

describe("constants", () => {
  it("match the server limits and keys", () => {
    expect(SORTS).toEqual(["name-asc", "name-desc", "notes-new", "notes-old", "added-new", "added-old"]);
    expect(DEFAULT_SORT).toBe("name-asc");
    expect(BULK_IDS).toBe(500); // MAX_BULK_IDS in src/notes/validate.ts
    expect(BULK_VIDEOS).toBe(20); // MAX_BULK_VIDEOS in src/notes/routes.ts
    expect(navKey("abc")).toBe("dr-nav:abc");
  });
});

describe("readView / writeView", () => {
  it("reads every known key", () => {
    expect(readView("?sort=notes-new&has=yes&status=done&urgent=1&when=today&kind=audio&tag=tag_x")).toEqual({
      sort: "notes-new",
      has: "yes",
      status: "done",
      urgent: true,
      when: "today",
      kind: "audio",
      tag: "tag_x",
    });
  });

  it("drops unknown values", () => {
    expect(readView("sort=bogus&has=maybe&status=x&urgent=0&when=later&kind=video&tag=a%20b")).toEqual(EMPTY);
    expect(readView(new URLSearchParams(""))).toEqual(EMPTY);
    expect(readView("")).toEqual(EMPTY);
  });

  it("writes only what is set, in a fixed order, and round-trips", () => {
    const v = { sort: "added-old", has: "", status: "open", urgent: true, when: "", kind: "text", tag: URGENT };
    const q = writeView(v);
    expect(q).toBe(`sort=added-old&status=open&urgent=1&kind=text&tag=${URGENT}`);
    expect(readView(q)).toEqual(v);
    expect(writeView(EMPTY)).toBe("");
  });

  it("knows which filters are on and clears them but keeps the sort", () => {
    expect(noteFiltersActive(EMPTY)).toBe(false);
    expect(noteFiltersActive({ ...EMPTY, has: "yes" })).toBe(false);
    expect(noteFiltersActive({ ...EMPTY, urgent: true })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY, has: "no" })).toBe(true);
    expect(hasActiveFilters({ ...EMPTY, sort: "name-desc" })).toBe(false);
    expect(clearFilters({ sort: "notes-old", has: "yes", status: "done", urgent: true, when: "today", kind: "audio", tag: "t" })).toEqual({
      ...EMPTY,
      sort: "notes-old",
    });
  });

  it("uses the address first, then the saved sort, then name order", () => {
    expect(effectiveSort({ ...EMPTY, sort: "added-new" }, "notes-old")).toBe("added-new");
    expect(effectiveSort(EMPTY, "notes-old")).toBe("notes-old");
    expect(effectiveSort(EMPTY, "garbage")).toBe("name-asc");
    expect(effectiveSort(EMPTY, null)).toBe("name-asc");
  });
});

describe("noteMatches", () => {
  it("uses the device's local day for today and yesterday", () => {
    expect(dayBounds(NOW)).toEqual({ yesterday: at(2026, 12, 7, 0), today: at(2026, 12, 8, 0), tomorrow: at(2026, 12, 9, 0) });
    const today = { ...EMPTY, when: "today" };
    const yesterday = { ...EMPTY, when: "yesterday" };
    expect(noteMatches(note({ createdAt: at(2026, 12, 8, 0) }), today, NOW)).toBe(true);
    expect(noteMatches(note({ createdAt: at(2026, 12, 7, 23, 59) }), today, NOW)).toBe(false);
    expect(noteMatches(note({ createdAt: at(2026, 12, 7, 23, 59) }), yesterday, NOW)).toBe(true);
    expect(noteMatches(note({ createdAt: at(2026, 12, 6, 23, 59) }), yesterday, NOW)).toBe(false);
    expect(noteMatches(note({ createdAt: at(2026, 12, 9, 0) }), today, NOW)).toBe(false);
  });

  it("matches status, urgent, kind and tag, all together", () => {
    const n = note({ status: "done", kind: "audio", tags: [{ id: URGENT }, { id: "tag_cut" }] });
    expect(noteMatches(n, { ...EMPTY, status: "done" }, NOW)).toBe(true);
    expect(noteMatches(n, { ...EMPTY, status: "open" }, NOW)).toBe(false);
    expect(noteMatches(n, { ...EMPTY, urgent: true }, NOW)).toBe(true);
    expect(noteMatches(note(), { ...EMPTY, urgent: true }, NOW)).toBe(false);
    expect(noteMatches(n, { ...EMPTY, kind: "audio" }, NOW)).toBe(true);
    expect(noteMatches(n, { ...EMPTY, kind: "text" }, NOW)).toBe(false);
    expect(noteMatches(n, { ...EMPTY, tag: "tag_cut" }, NOW)).toBe(true);
    expect(noteMatches(n, { ...EMPTY, tag: "tag_other" }, NOW)).toBe(false);
    expect(noteMatches(n, { ...EMPTY, status: "done", urgent: true, kind: "audio", when: "today", tag: "tag_cut" }, NOW)).toBe(true);
    expect(noteMatches(n, { ...EMPTY, status: "done", kind: "text" }, NOW)).toBe(false);
    expect(noteMatches(note({ tags: undefined }), { ...EMPTY, tag: "x" }, NOW)).toBe(false);
  });
});

describe("searchableNotes", () => {
  const list = [note({ id: "a", status: "open" }), note({ id: "b", status: "done" })];
  it("returns every note when no note filter is on", () => {
    expect(searchableNotes(list, EMPTY, NOW)).toEqual(list);
    expect(searchableNotes(list, { ...EMPTY, has: "yes" }, NOW)).toEqual(list);
  });
  it("keeps only notes that pass the active note filters", () => {
    expect(searchableNotes(list, { ...EMPTY, status: "done" }, NOW).map((n) => n.id)).toEqual(["b"]);
  });
});

describe("filterVideos", () => {
  const videos = [video("v1", "أ"), video("v2", "ب"), video("v3", "ج")];
  const notes = [
    note({ id: "a", videoId: "v1", tags: [{ id: URGENT }] }),
    note({ id: "b", videoId: "v2", status: "done", kind: "audio", createdAt: at(2026, 12, 7) }),
  ];
  const by = groupByVideo(notes);
  const ids = (v) => filterVideos(videos, by, v, NOW).map((x) => x.id);

  it("groups notes per video", () => {
    expect([...by.keys()]).toEqual(["v1", "v2"]);
    expect(by.get("v1").map((n) => n.id)).toEqual(["a"]);
  });

  it("with or without notes", () => {
    expect(ids(EMPTY)).toEqual(["v1", "v2", "v3"]);
    expect(ids({ ...EMPTY, has: "yes" })).toEqual(["v1", "v2"]);
    expect(ids({ ...EMPTY, has: "no" })).toEqual(["v3"]);
  });

  it("'without notes' ignores the note filters", () => {
    expect(ids({ ...EMPTY, has: "no", status: "open", urgent: true })).toEqual(["v3"]);
    expect(videoMatches([], { ...EMPTY, has: "no", kind: "audio" }, NOW)).toBe(true);
  });

  it("a video shows when one of its notes matches every note filter", () => {
    expect(ids({ ...EMPTY, status: "done" })).toEqual(["v2"]);
    expect(ids({ ...EMPTY, urgent: true })).toEqual(["v1"]);
    expect(ids({ ...EMPTY, when: "yesterday", kind: "audio" })).toEqual(["v2"]);
    expect(ids({ ...EMPTY, when: "yesterday", kind: "text" })).toEqual([]);
    expect(ids({ ...EMPTY, has: "yes", status: "open" })).toEqual(["v1"]);
  });
});

describe("sortVideos", () => {
  const ids = (list) => list.map((v) => v.id);

  it("sorts names the Arabic way with numbers in order, both directions", () => {
    const vs = [video("x10", "حلقة 10"), video("x2", "حلقة 2"), video("first", "أول")];
    expect(ids(sortVideos(vs, "name-asc", new Map()))).toEqual(["first", "x2", "x10"]);
    expect(ids(sortVideos(vs, "name-desc", new Map()))).toEqual(["x10", "x2", "first"]);
    expect(ids(vs)).toEqual(["x10", "x2", "first"]); // input untouched
  });

  it("by latest note; videos without notes go last both ways", () => {
    const vs = [video("none", "أ"), video("old", "ب"), video("new", "ج")];
    const by = groupByVideo([
      note({ id: "1", videoId: "old", createdAt: 100 }),
      note({ id: "2", videoId: "new", createdAt: 50 }),
      note({ id: "3", videoId: "new", createdAt: 300 }),
    ]);
    expect(ids(sortVideos(vs, "notes-new", by))).toEqual(["new", "old", "none"]);
    expect(ids(sortVideos(vs, "notes-old", by))).toEqual(["old", "new", "none"]);
  });

  it("by date added; unknown dates go last both ways", () => {
    const vs = [video("u", "أ", ""), video("a", "ب", "2026-01-01T00:00:00.000Z"), video("b", "ج", "2026-03-01T00:00:00.000Z")];
    expect(ids(sortVideos(vs, "added-new", new Map()))).toEqual(["b", "a", "u"]);
    expect(ids(sortVideos(vs, "added-old", new Map()))).toEqual(["a", "b", "u"]);
  });

  it("ties fall back to the name; an unknown sort means name order", () => {
    const vs = [video("b", "ب", "2026-01-01T00:00:00.000Z"), video("a", "أ", "2026-01-01T00:00:00.000Z")];
    expect(ids(sortVideos(vs, "added-new", new Map()))).toEqual(["a", "b"]);
    expect(ids(sortVideos(vs, "bogus", new Map()))).toEqual(["a", "b"]);
  });
});

describe("batchIds", () => {
  it("cuts at the ID limit and at the video limit", () => {
    const ns = [
      note({ id: "1", videoId: "v1" }),
      note({ id: "2", videoId: "v1" }),
      note({ id: "3", videoId: "v2" }),
      note({ id: "4", videoId: "v3" }),
      note({ id: "5", videoId: "v3" }),
    ];
    expect(batchIds(ns, 2, 10)).toEqual([["1", "2"], ["3", "4"], ["5"]]);
    expect(batchIds(ns, 10, 2)).toEqual([["1", "2", "3"], ["4", "5"]]);
    expect(batchIds([], 10, 2)).toEqual([]);
  });
});

describe("navigation list", () => {
  it("parses only well-formed saved lists", () => {
    const ok = JSON.stringify({ ids: ["vidAAAAAAAAAA", "vidBBBBBBBBBB"], query: "sort=name-desc", name: "جلسة" });
    expect(parseNav(ok)).toEqual({ ids: ["vidAAAAAAAAAA", "vidBBBBBBBBBB"], query: "sort=name-desc", name: "جلسة" });
    expect(parseNav(JSON.stringify({ ids: ["vidAAAAAAAAAA"] }))).toEqual({ ids: ["vidAAAAAAAAAA"], query: "", name: "" });
    expect(parseNav(null)).toBeNull();
    expect(parseNav("{bad json")).toBeNull();
    expect(parseNav(JSON.stringify({ ids: "x" }))).toBeNull();
    expect(parseNav(JSON.stringify({ ids: ["short"] }))).toBeNull();
    expect(isDriveIdLike("vidAAAAAAAAAA")).toBe(true);
    expect(isDriveIdLike("a/b")).toBe(false);
  });

  it("finds the previous and next video", () => {
    expect(neighbors(["a", "b", "c"], "b")).toEqual({ index: 2, total: 3, prev: "a", next: "c" });
    expect(neighbors(["a", "b", "c"], "a")).toEqual({ index: 1, total: 3, prev: null, next: "b" });
    expect(neighbors(["a", "b", "c"], "c")).toEqual({ index: 3, total: 3, prev: "b", next: null });
    expect(neighbors(["a", "b", "c"], "z")).toBeNull();
  });
});

describe("quote text", () => {
  it("uses the note text, the transcript, or (تسجيل صوتي)", () => {
    expect(noteText(note({ body: "  سطر\nثانٍ  " }))).toBe("سطر ثانٍ");
    expect(noteText(note({ kind: "audio", body: "تعليق", audio: { transcript: "النص المفرغ" } }))).toBe("النص المفرغ");
    expect(noteText(note({ kind: "audio", body: "تعليق", audio: { transcript: null } }))).toBe("تعليق");
    expect(noteText(note({ kind: "audio", body: null, audio: null }))).toBe("(تسجيل صوتي)");
  });

  it("formats a WhatsApp quote per video", () => {
    const groups = [
      [video("vidAAAAAAAAAA", "إعلان.mp4"), [note({ at: 83, body: "قدّم الشعار\nنصف ثانية", author: { name: "ليلى" } })]],
      [video("vidBBBBBBBBBB", "مقابلة"), [note({ at: 5, kind: "audio", body: null, audio: { transcript: null } }), note({ at: 3725 })]],
    ];
    expect(quoteText(groups, "https://review.example", "folderXXXXXXXX")).toBe(
      [
        "*إعلان.mp4*",
        "https://review.example/v/vidAAAAAAAAAA?f=folderXXXXXXXX",
        "> 01:23 — ليلى: قدّم الشعار نصف ثانية",
        "",
        "*مقابلة*",
        "https://review.example/v/vidBBBBBBBBBB?f=folderXXXXXXXX",
        "> 00:05 — سارة: (تسجيل صوتي)",
        "> 1:02:05 — سارة: نص",
      ].join("\n"),
    );
  });
  it("puts replies under their note as «  ↳ name: text»", () => {
    const withReplies = note({
      at: 83,
      body: "قدّم الشعار",
      author: { name: "ليلى" },
      replies: [
        { id: "r1", body: "تم،\nقدّمته", author: { name: "خالد" } },
        { id: "r2", body: "شكراً", author: { name: "ليلى" } },
      ],
    });
    expect(replyLines(withReplies)).toEqual(["  ↳ خالد: تم، قدّمته", "  ↳ ليلى: شكراً"]);
    expect(replyLines(note())).toEqual([]);
    expect(quoteText([[video("vidAAAAAAAAAA", "إعلان.mp4"), [withReplies, note({ at: 5 })]]], "https://review.example", "folderXXXXXXXX")).toBe(
      [
        "*إعلان.mp4*",
        "https://review.example/v/vidAAAAAAAAAA?f=folderXXXXXXXX",
        "> 01:23 — ليلى: قدّم الشعار",
        "  ↳ خالد: تم، قدّمته",
        "  ↳ ليلى: شكراً",
        "> 00:05 — سارة: نص",
      ].join("\n"),
    );
    expect(allNotesText([[video("vidAAAAAAAAAA", "إعلان.mp4"), [withReplies]]])).toBe(
      ["إعلان.mp4", "  01:23 — ليلى: قدّم الشعار", "    ↳ خالد: تم، قدّمته", "    ↳ ليلى: شكراً"].join("\n"),
    );
  });
});
