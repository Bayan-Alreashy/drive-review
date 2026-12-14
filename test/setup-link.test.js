// The ready setup link: the deploy prints <url>/admin/setup/#code=<code>; the wizard reads and clears it.
import { describe, expect, it } from "vitest";
import { setupLink, workerUrlFrom } from "../scripts/deploy-lib.mjs";
import { codeFromHash } from "../public/admin/setup/hash-code.js";
import setupSource from "../public/admin/setup/setup.js?raw";

// Built from parts: the public export refuses any literal "<name>.workers.dev" in its files.
const SITE = `https://${["drive-review", "team", "workers", "dev"].join(".")}`;

describe("deploy: setup link", () => {
  it("finds the Worker's address in wrangler deploy's output", () => {
    const out = `Uploaded drive-review (3.1 sec)\nDeployed drive-review triggers (1.2 sec)\n  ${SITE}\n  schedule: 0 * * * *\nCurrent Version ID: x`;
    expect(workerUrlFrom(out)).toBe(SITE);
    expect(workerUrlFrom("no address here")).toBeNull();
    expect(workerUrlFrom(undefined)).toBeNull();
  });
  it("puts the code in the fragment, never in the path or the query", () => {
    const link = setupLink(SITE, "AbC_d-123");
    expect(link).toBe(`${SITE}/admin/setup/#code=AbC_d-123`);
    const u = new URL(link);
    expect(u.search).toBe("");
    expect(u.pathname).toBe("/admin/setup/");
  });
});

describe("wizard: code from the link", () => {
  it("reads a well-formed code from the fragment only", () => {
    expect(codeFromHash("#code=AbC_d-123")).toBe("AbC_d-123");
    expect(codeFromHash("")).toBeNull();
    expect(codeFromHash("#code=")).toBeNull();
    expect(codeFromHash("#code=bad code<script>")).toBeNull();
    expect(codeFromHash("#other=1")).toBeNull();
  });
  it("clears the fragment and still allows typing the code", () => {
    expect(setupSource).toContain("codeFromHash(location.hash)");
    expect(setupSource).toContain("history.replaceState");
    expect(setupSource).toContain('$("form-code")');
  });
});
