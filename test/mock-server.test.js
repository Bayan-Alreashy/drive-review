// The dev mock API (public/js/mock/server.js) behaves like the Worker where screenshots and demos show it:
// the service-account email in a not_shared answer goes to the host only.
import { beforeAll, describe, expect, it } from "vitest";

const store = new Map();
beforeAll(() => {
  globalThis.sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.localStorage ??= globalThis.sessionStorage;
  globalThis.location ??= { origin: "https://review.example.test", href: "https://review.example.test/" };
});

async function notSharedAs(mode) {
  store.set("dr.mock", mode);
  const { handle } = await import("../public/js/mock/server.js");
  try {
    await handle("/api/folders/1NotSharedFolderAbcd");
  } catch (e) {
    return e;
  }
  throw new Error("expected not_shared");
}

describe("mock not_shared", () => {
  it("carries the service-account email for the host only", async () => {
    const host = await notSharedAs("1");
    expect(host.code).toBe("not_shared");
    expect(JSON.stringify(host.data)).toContain("iam.gserviceaccount.com");
    for (const mode of ["editor", "member", "guest", "anon"]) {
      const e = await notSharedAs(mode);
      expect(e.code, mode).toBe("not_shared");
      expect(JSON.stringify(e.data ?? null), mode).not.toContain("iam.gserviceaccount.com");
    }
  }, 20000);
});
