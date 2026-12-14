// "Swap the domain": Drive link paths on the tool's own domain redirect to /f/<id> or /v/<id>.
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteSetting, invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { driveLinkTarget } from "../src/drive/redirect";
import { call, testServiceAccountKey, trustOwner } from "./helpers";

const ID = "1AbCdEfGhIjKlMnOpQrStUv";
const OWNER = "redirect-owner@example.test";

afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
});

function shellAssets() {
  return vi.spyOn(env.ASSETS, "fetch").mockImplementation(
    async () => new Response("<!doctype html><title>app</title>", { headers: { "Content-Type": "text/html" } }),
  );
}

describe("driveLinkTarget", () => {
  const folder = { kind: "folder", id: ID };
  const video = { kind: "video", id: ID };
  const either = { kind: "either", id: ID };
  it.each([
    [`/drive/folders/${ID}`, folder],
    [`/drive/folders/${ID}/`, folder],
    [`/drive/u/0/folders/${ID}`, folder],
    [`/drive/u/2/folders/${ID}`, folder],
    [`/drive/mobile/folders/${ID}`, folder],
    [`/drive/u/1/mobile/folders/${ID}`, folder],
    [`/a/example.com/drive/folders/${ID}`, folder],
    [`/a/example.com/drive/u/0/folders/${ID}`, folder],
    [`/file/d/${ID}`, video],
    [`/file/d/${ID}/`, video],
    [`/file/d/${ID}/view`, video],
    [`/file/d/${ID}/edit`, video],
    [`/file/d/${ID}/preview`, video],
    [`/file/u/0/d/${ID}/view`, video],
    [`/a/example.com/file/d/${ID}/view`, video],
    [`/open?id=${ID}`, either],
    [`/a/example.com/open?id=${ID}`, either],
    [`/uc?id=${ID}&export=download`, either],
  ])("%s", (path, want) => {
    const u = new URL(path, "https://tool.example");
    expect(driveLinkTarget(u.pathname, u.searchParams)).toEqual(want);
  });

  it.each([
    "/drive/folders/short",
    `/drive/folders/${ID}/extra`,
    `/file/d/${ID}/download`,
    "/file/d/bad$id00000000000",
    "/open",
    "/open?id=bad",
    `/drive/my-drive`,
    `/document/d/${ID}/edit`,
    `/a/x/y/drive/folders/${ID}`,
    `/u/0/open?id=${ID}`, // /u/* is the email unsubscribe route, never a Drive link
  ])("rejects %s", (path) => {
    const u = new URL(path, "https://tool.example");
    expect(driveLinkTarget(u.pathname, u.searchParams)).toBeNull();
  });
});

describe("tool-domain Drive links", () => {
  it.each([
    [`/drive/folders/${ID}?usp=sharing`, `/f/${ID}`],
    [`/drive/u/0/folders/${ID}?resourcekey=0-abc&usp=drive_link`, `/f/${ID}`],
    [`/drive/mobile/folders/${ID}`, `/f/${ID}`],
    [`/a/example.com/drive/folders/${ID}`, `/f/${ID}`],
    [`/file/d/${ID}/view?usp=drive_link`, `/v/${ID}`],
    [`/file/d/${ID}/edit`, `/v/${ID}`],
    [`/file/d/${ID}/preview`, `/v/${ID}`],
    [`/file/d/${ID}`, `/v/${ID}`],
    [`/a/example.com/file/d/${ID}/view`, `/v/${ID}`],
  ])("%s redirects to %s", async (path, to) => {
    const r = await call(path);
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe(to);
  });

  it("unknown shapes keep the not-found page (the app shell, no redirect)", async () => {
    const assets = shellAssets();
    for (const path of ["/drive/folders/short", "/drive/my-drive", `/file/d/${ID}/download`, "/open?id=x", "/a/example.com/nope"]) {
      const r = await call(path);
      expect(r.status, path).not.toBe(302);
      expect(r.headers.get("Location"), path).toBeNull();
    }
    expect(assets).toHaveBeenCalled();
  });

  it("/u/<n>/open stays with the unsubscribe routes (no Drive redirect)", async () => {
    shellAssets();
    const r = await call(`/u/0/open?id=${ID}`);
    expect(r.headers.get("Location")).toBeNull();
    expect(r.status).not.toBe(302);
  });

  it("never redirects to another origin", async () => {
    shellAssets();
    for (const path of [`/drive/folders/${ID}?continue=https://evil.test`, `//evil.test/drive/folders/${ID}`, `/file/d/${ID}/view?next=//evil.test`]) {
      const r = await call(path);
      const loc = r.headers.get("Location");
      if (loc) expect(new URL(loc, "https://review.example.test").origin, path).toBe("https://review.example.test");
    }
  });

  it("/open?id= without a working Drive connection goes to the watch page, which explains the error", async () => {
    await deleteSetting(env, SETTING.serviceAccountKey);
    const r = await call(`/open?id=${ID}&usp=sharing`);
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe(`/v/${ID}`);
  });

  it("/open?id= of a trusted folder goes to the folder page; of a video, to the watch page", async () => {
    clearDriveTokenCache();
    await setSetting(env, SETTING.serviceAccountKey, await testServiceAccountKey());
    await trustOwner(OWNER);
    const VID = "2VideoAAAAAAAAAAAAAAAAA";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "tok", expires_in: 3600 });
      const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
      if (m) {
        const id = decodeURIComponent(m[1]!);
        const mimeType = id === ID ? "application/vnd.google-apps.folder" : "video/mp4";
        return Response.json({ id, name: "x", mimeType, owners: [{ emailAddress: OWNER }], parents: ["rootXXXXXXXXXXXXXXX"] });
      }
      throw new Error(`Unexpected fetch ${url.href}`);
    });
    expect((await call(`/open?id=${ID}`)).headers.get("Location")).toBe(`/f/${ID}`);
    expect((await call(`/open?id=${VID}`)).headers.get("Location")).toBe(`/v/${VID}`);
  });
});
