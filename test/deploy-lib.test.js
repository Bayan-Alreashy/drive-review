// Unit tests for the deploy script's pure helpers (scripts/deploy-lib.mjs).
import { describe, expect, it } from "vitest";
import { findKvNamespace, isMissingWorker, kvTitleFor, workerNameConflict } from "../scripts/deploy-lib.mjs";

describe("deploy: KV namespace", () => {
  it("is named after the Worker", () => {
    expect(kvTitleFor("drive-review")).toBe("drive-review-audio");
    expect(kvTitleFor("team-b")).toBe("team-b-audio");
  });

  it("matches the exact title, or the older <worker>-<title> form only", () => {
    const list = [
      { id: "1", title: "other-project-drive-review-audio" },
      { id: "2", title: "drive-review-audio-old" },
    ];
    expect(findKvNamespace(list, "drive-review")).toBeUndefined();
    expect(findKvNamespace([...list, { id: "3", title: "drive-review-drive-review-audio" }], "drive-review")?.id).toBe("3");
    expect(findKvNamespace([...list, { id: "4", title: "drive-review-audio" }], "drive-review")?.id).toBe("4");
    // The exact title wins over the older form.
    expect(
      findKvNamespace([{ id: "5", title: "drive-review-drive-review-audio" }, { id: "6", title: "drive-review-audio" }], "drive-review")?.id,
    ).toBe("6");
  });
});

describe("deploy: an existing Worker with the same name", () => {
  const base = { workerName: "drive-review", dbName: "drive-review-db" };

  it("recognises wrangler's 'Worker does not exist' error", () => {
    expect(isMissingWorker("✘ [ERROR] A request to the Cloudflare API failed.\n  This Worker does not exist on your account. [code: 10007]")).toBe(true);
    expect(isMissingWorker("fetch failed")).toBe(false);
    expect(isMissingWorker(undefined)).toBe(false);
  });

  it("goes on for a first install and for an update of the same install", () => {
    expect(workerNameConflict({ ...base, workerExists: false, dbExists: false })).toBeNull();
    expect(workerNameConflict({ ...base, workerExists: false, dbExists: true })).toBeNull();
    expect(workerNameConflict({ ...base, workerExists: true, dbExists: true })).toBeNull();
  });

  it("stops when the Worker exists but this install's database does not, and explains `name`", () => {
    const msg = workerNameConflict({ ...base, workerExists: true, dbExists: false });
    expect(msg).toContain('A Worker named "drive-review" already exists');
    expect(msg).toContain('change "name"');
    expect(msg).toContain("wrangler.jsonc");
    expect(msg).toContain('"database_name"');
  });
});
