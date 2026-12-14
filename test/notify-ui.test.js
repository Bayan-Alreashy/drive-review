// Unit tests for the notifications UI helpers (pure, no DOM): url safety, iPhone detection,
// push support, badge text, row labels and per-session tags. public/sw.js keeps copies of
// safePath() and sessionTag(); the last block checks the copies did not drift.
import { describe, it, expect } from "vitest";
import { translate, useLang } from "../public/js/i18n.js";
import {
  FALLBACK_PATH,
  safePath,
  isIos,
  iosNeedsInstall,
  pushSupport,
  base64UrlToBytes,
  badgeText,
  bellLabel,
  kindIcon,
  sessionLabel,
  sessionTag,
  pushView,
  pickTab,
  deviceAction,
} from "../public/js/notify-helpers.js";
import { initialNotifications } from "../public/js/mock/fixtures.js";
import swSource from "../public/sw.js?raw";
import helpersSource from "../public/js/notify-helpers.js?raw";
import notificationsViewSource from "../public/js/views/notifications.js?raw";

// These tests check the Arabic copy; the language is per device in the app (public/js/i18n.js).
useLang("ar");

const ORIGIN = "https://review.example.test";
const F = "1FolderDemoAbcdefghij";
const V = "1VideoAlphaAbcdefghij";

describe("safePath", () => {
  it("keeps same-origin paths", () => {
    expect(safePath(`/f/${F}/notes`, ORIGIN)).toBe(`/f/${F}/notes`);
    expect(safePath(`/v/${V}?t=12#x`, ORIGIN)).toBe(`/v/${V}?t=12#x`);
    expect(safePath("/notifications", ORIGIN)).toBe("/notifications");
  });
  it("refuses other origins, schemes and tricks", () => {
    for (const bad of [
      "https://evil.example/f/x",
      "//evil.example/f/x",
      "/\\evil.example",
      "\\\\evil.example",
      "javascript:alert(1)",
      "data:text/html,hi",
      "f/relative",
      "",
      null,
      undefined,
      42,
      { url: "/f/x" },
      "/" + "a".repeat(2001),
    ]) {
      expect(safePath(bad, ORIGIN)).toBe(FALLBACK_PATH);
    }
  });
  it("normalises dot segments without leaving the origin", () => {
    expect(safePath("/f/../../notifications", ORIGIN)).toBe("/notifications");
  });
});

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const IPAD_DESKTOP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

describe("iPhone detection", () => {
  it("knows iPhone, and iPad asking for the desktop site", () => {
    expect(isIos({ userAgent: IPHONE })).toBe(true);
    expect(isIos({ userAgent: IPAD_DESKTOP, maxTouchPoints: 5 })).toBe(true);
    expect(isIos({ userAgent: IPAD_DESKTOP, maxTouchPoints: 0 })).toBe(false); // a Mac
    expect(isIos({ userAgent: ANDROID, maxTouchPoints: 5 })).toBe(false);
    expect(isIos({ userAgent: WINDOWS })).toBe(false);
    expect(isIos({})).toBe(false);
  });
  it("asks to install only when not opened from the Home Screen", () => {
    expect(iosNeedsInstall({ userAgent: IPHONE })).toBe(true);
    expect(iosNeedsInstall({ userAgent: IPHONE, standalone: true })).toBe(false);
    expect(iosNeedsInstall({ userAgent: IPHONE, displayStandalone: true })).toBe(false);
    expect(iosNeedsInstall({ userAgent: ANDROID })).toBe(false);
  });
});

describe("pushSupport", () => {
  const full = { hasServiceWorker: true, hasPushManager: true, hasNotification: true, permission: "default" };
  it("orders the reasons", () => {
    expect(pushSupport({ ...full, userAgent: ANDROID })).toBe("ok");
    expect(pushSupport({ ...full, userAgent: ANDROID, permission: "granted" })).toBe("ok");
    expect(pushSupport({ ...full, userAgent: ANDROID, permission: "denied" })).toBe("denied");
    // Safari in a tab on iPhone has no PushManager; the install hint comes first.
    expect(pushSupport({ userAgent: IPHONE, hasServiceWorker: true, hasPushManager: false, hasNotification: false })).toBe("ios_install");
    expect(pushSupport({ ...full, userAgent: IPHONE, standalone: true })).toBe("ok");
    expect(pushSupport({ ...full, userAgent: WINDOWS, hasPushManager: false })).toBe("unsupported");
    expect(pushSupport({ ...full, userAgent: WINDOWS, hasServiceWorker: false })).toBe("unsupported");
  });
});

describe("base64UrlToBytes", () => {
  it("decodes base64url with and without padding", () => {
    expect([...base64UrlToBytes("AQID")]).toEqual([1, 2, 3]);
    expect([...base64UrlToBytes("-_8")]).toEqual([251, 255]);
    expect(base64UrlToBytes("A".repeat(87)).length).toBe(65); // a P-256 public key
  });
});

describe("badge and labels", () => {
  it("badge text", () => {
    expect(badgeText(0)).toBe("");
    expect(badgeText(-3)).toBe("");
    expect(badgeText(undefined)).toBe("");
    expect(badgeText(7)).toBe("7");
    expect(badgeText(99)).toBe("99");
    expect(badgeText(100)).toBe("99+");
  });
  it("bell label", () => {
    expect(bellLabel(0)).toBe("الإشعارات");
    expect(bellLabel(3)).toBe("الإشعارات، 3 غير مقروءة");
  });
  it("icon per kind", () => {
    expect(kindIcon("notes_added")).toBe("edit");
    expect(kindIcon("edits_done")).toBe("checkCircle");
    expect(kindIcon("reply")).toBe("reply");
    expect(kindIcon("other")).toBe("edit");
  });
  it("session name only when the line does not already say it", () => {
    expect(sessionLabel({ text: 'أضاف ليلى 4 ملاحظات على جلسة "حملة رمضان"', folderName: "حملة رمضان" })).toBe("");
    expect(sessionLabel({ text: 'سامي ردّ على ملاحظتك: "قدّم الشعار"', folderName: "حملة رمضان" })).toBe("جلسة «حملة رمضان»");
    expect(sessionLabel({ text: "x", folderName: null })).toBe("");
    expect(sessionLabel({ text: "x", folderName: "  " })).toBe("");
  });
});

describe("sessionTag", () => {
  it("one tag per session or video", () => {
    expect(sessionTag(`/f/${F}/notes`, "dr-ntf_1")).toBe(`dr-f-${F}`);
    expect(sessionTag(`/v/${V}`, "dr-ntf_2")).toBe(`dr-v-${V}`);
    expect(sessionTag(`/v/${V}?t=3`, null)).toBe(`dr-v-${V}`);
  });
  it("falls back to the server tag, then a shared one", () => {
    expect(sessionTag("/notifications", "dr-notifications")).toBe("dr-notifications");
    expect(sessionTag("/notifications", "dr-ntf_000000000000000000001")).toBe("dr-ntf_000000000000000000001");
    expect(sessionTag("/notifications", "<script>")).toBe("dr-notifications");
    expect(sessionTag("/notifications", undefined)).toBe("dr-notifications");
  });
});

describe("public/sw.js copies", () => {
  /** The body of `function name(` up to the first line that is just "}". */
  const body = (raw, name) => {
    const src = raw.replace(/\r\n/g, "\n") + "\n";
    const start = src.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = src.indexOf("\n}\n", start);
    return src.slice(src.indexOf("{", start), end).replace(/\s+/g, " ");
  };
  it("sessionTag is the same", () => {
    expect(body(swSource, "sessionTag")).toBe(body(helpersSource, "sessionTag"));
  });
  it("safePath has the same checks", () => {
    const sw = body(swSource, "safePath");
    const first = (s) => s.slice(0, s.indexOf("try"));
    expect(first(sw)).toBe(first(body(helpersSource, "safePath")));
    expect(sw).toContain("u.origin !== self.location.origin");
  });
  it("private paths and push handlers are there", () => {
    expect(swSource).toMatch(/url\.pathname\.startsWith\("\/u\/"\)/);
    expect(swSource).toContain('fetch("/api/notifications/latest", { credentials: "same-origin"');
    expect(swSource).toContain('"لديك إشعار جديد"');
    expect(swSource).toContain('addEventListener("notificationclick"');
    for (const f of ["/js/notify.js", "/js/notify-helpers.js", "/js/views/notifications.js"]) expect(swSource).toContain(`"${f}"`);
  });
});

describe("final review fixes", () => {
  it("M-1: safePath refuses anything that normalises to a protocol-relative path, and is idempotent", () => {
    for (const bad of ["/.//evil.com", "/%2e//evil.com", "/x/..//evil.com", "/a/../..//evil.com/x"]) {
      expect(safePath(bad, ORIGIN), bad).toBe(FALLBACK_PATH);
    }
    for (const x of [`/f/${F}/notes`, "/f/../../notifications", "/.//evil.com", "/a/./b?c=1#d", "/x/%2e%2e/y"]) {
      const once = safePath(x, ORIGIN);
      expect(safePath(once, ORIGIN), x).toBe(once);
      expect(once.startsWith("//")).toBe(false);
    }
  });

  it("I-2: a push for a signed-out device says so and asks the SW to unsubscribe", () => {
    expect(pushView(401, null)).toEqual({ title: "أداة المراجعة", body: "سجّل الدخول لترى إشعاراتك", url: FALLBACK_PATH, signedOut: true });
    expect(pushView(0, null)).toMatchObject({ body: "لديك إشعار جديد", url: FALLBACK_PATH, signedOut: false });
    expect(pushView(200, { title: "شركة", body: "نص", url: `/v/${V}` })).toEqual({ title: "شركة", body: "نص", url: `/v/${V}`, signedOut: false });
  });

  it("I-2: the device subscription follows the signed-in person", () => {
    expect(deviceAction({ signedIn: true, endpoint: "https://fcm.googleapis.com/x" })).toBe("claim");
    expect(deviceAction({ signedIn: false, endpoint: "https://fcm.googleapis.com/x" })).toBe("clear");
    expect(deviceAction({ signedIn: true, endpoint: null })).toBe("none");
    expect(deviceAction({ signedIn: false, endpoint: null })).toBe("none");
  });

  it("M-2: a click never lands on an admin tab; with none left it opens a window", () => {
    const t = (path, focused = false) => ({ url: ORIGIN + path, focused });
    expect(pickTab([t("/admin/", true)], ORIGIN + "/notifications", ORIGIN)).toBeNull();
    expect(pickTab([t("/admin/", true), t("/f/x")], ORIGIN + "/notifications", ORIGIN)).toEqual({ tab: t("/f/x"), exact: false });
    expect(pickTab([t("/f/x"), t("/notifications")], ORIGIN + "/notifications", ORIGIN)).toEqual({ tab: t("/notifications"), exact: true });
    expect(pickTab([t("/a"), t("/b", true)], ORIGIN + "/c", ORIGIN)).toEqual({ tab: t("/b", true), exact: false });
    expect(pickTab([{ url: "https://other.example/", focused: true }], ORIGIN + "/c", ORIGIN)).toBeNull();
  });

  it("the service worker keeps the same copies", () => {
    const body = (raw, name) => {
      const src = raw.replace(/\r\n/g, "\n") + "\n";
      const start = src.indexOf(`function ${name}(`);
      expect(start).toBeGreaterThanOrEqual(0);
      return src.slice(src.indexOf("{", start), src.indexOf("\n}\n", start)).replace(/\s+/g, " ");
    };
    for (const f of ["pushView", "pickTab"]) expect(body(swSource, f), f).toBe(body(helpersSource, f));
    expect(body(swSource, "safePath")).toContain('if (path.startsWith("//")');
    expect(swSource).toContain("pushManager.getSubscription()");
    expect(swSource).toMatch(/dr-shell-v1[2-9]/);
  });

  it("M-4: mock notifications look like the real API", () => {
    const list = initialNotifications();
    for (const n of list) {
      if (n.kind === "reply") expect([n.folderId, n.folderName], n.id).toEqual([null, null]);
      else expect(n.videoId, n.id).toBeTruthy();
      if (n.kind === "edits_done") expect(n.count).toBe(1);
      if (n.folderId === null) expect(n.url.startsWith("/v/"), n.id).toBe(true);
    }
    expect(list.some((n) => n.kind === "edits_done" && n.folderId === null && n.url.startsWith("/v/"))).toBe(true);
  });

  it("mock notification lines isolate names and folder names like the server (FSI … PDI)", () => {
    const iso = (s) => `\u2068${s}\u2069`;
    for (const n of initialNotifications()) {
      for (const a of n.actors) expect(n.text, n.id).toContain(iso(a));
      if (n.folderName) expect(n.text, n.id).toContain(iso(n.folderName));
    }
  });

  it("the notification sentence takes the interface direction, not dir=auto", () => {
    const line = /h\("span", \{ class: "ntf__line", dir: ([^}]+?) \}/.exec(notificationsViewSource);
    expect(line?.[1]).toBe("getDir()");
  });
});

describe("one push control per device", () => {
  it("the page has no account-wide push switch, only the device button (and the email switch)", () => {
    expect(notificationsViewSource).not.toContain('"ntf-push"');
    expect(notificationsViewSource).toContain('tr("ntf.deviceTurnOn")');
    expect(notificationsViewSource).toContain('tr("ntf.deviceTurnOff")');
    expect(notificationsViewSource).toContain('"ntf-email"');
  });
  it("uses the approved wording", () => {
    expect(translate("ar", "ntf.deviceTurnOn")).toBe("تفعيل الإشعارات على هذا الجهاز");
    expect(translate("ar", "ntf.deviceTurnOff")).toBe("إيقاف الإشعارات على هذا الجهاز");
    expect(translate("en", "ntf.deviceTurnOn")).toBe("Turn on notifications on this device");
    expect(translate("en", "ntf.deviceTurnOff")).toBe("Turn off notifications on this device");
  });
});
