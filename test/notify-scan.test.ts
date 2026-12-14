import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { MAX_DRIVE_LOOKUPS, MAX_WINDOW_SEC, runScan, SCAN_CRON, SCAN_LAG, SETTLE_SEC } from "../src/notify/scan";
import wranglerConfig from "../wrangler.jsonc?raw";
import { EMAILS_PER_RUN, MAX_TRIES, PUSHES_PER_RUN } from "../src/notify/deliver";
import { dailyJob } from "../src/notify/cron";
import { gmailStatus } from "../src/notify/gmail";
import {
  addFolder,
  addSubscription,
  addVideo,
  configureGoogle,
  connectGmail,
  countQueries,
  decodeRaw,
  disablePush,
  enablePush,
  mimeParts,
  MIN,
  mockGoogle,
  resetNotify,
  rows,
  seedNote,
  seedUser,
  T0,
  type FakeGoogle,
} from "./notify-helpers";

const H = "u-host";
const E1 = "u-ed1";
const E2 = "u-ed2";
const A = "u-alice";
const B = "u-bob";
const O = "u-owner";
const G = "g_guest1";
const F1 = "folderOneAAAAAAAAAAA";
const F2 = "folderTwoAAAAAAAAAAA";
const V1 = "vidOneAAAAAAAAAAAA";
const V2 = "vidTwoAAAAAAAAAAAA";
const V3 = "vidThreeAAAAAAAAAA";

let g: FakeGoogle;

async function setLast(t: number) {
  await env.DB.prepare("INSERT INTO notify_runs (key, value) VALUES ('last_scan_at', ?1) ON CONFLICT (key) DO UPDATE SET value = ?1")
    .bind(String(t))
    .run();
}
async function lastScan(): Promise<number> {
  return Number((await env.DB.prepare("SELECT value FROM notify_runs WHERE key = 'last_scan_at'").first<{ value: string }>())!.value);
}
const actors = (r: { actors: string }) => (JSON.parse(r.actors) as string[]).sort();

beforeEach(async () => {
  await resetNotify();
  await configureGoogle();
  await setSetting(env, SETTING.notesVisibility, "editors");
  disablePush();
  for (const k of [SETTING.gmailToken, SETTING.gmailSender, SETTING.gmailError]) await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(k).run();
  invalidateSettingsCache();
  await seedUser(H, "host@example.test", "المضيف", { role: "host" });
  await seedUser(E1, "ed1@example.test", "محرر1", { role: "editor" });
  await seedUser(E2, "ed2@example.test", "محرر2", { role: "editor" });
  await seedUser(A, "alice@example.test", "ليلى");
  await seedUser(B, "bob@example.test", "سامي");
  await seedUser(O, "owner@example.test", "المالك");
  await seedUser(G, "", "زائر", { guest: true });
  // Listed but never signed in: no users row, so nobody to notify.
  await env.DB.prepare("INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES ('never@example.test', 'editor', NULL, 0)").run();
  g = mockGoogle();
  addFolder(g, F1, "جلسة أ");
  addFolder(g, F2, "جلسة ب");
  addVideo(g, V1, F1, ["owner@example.test"]);
  addVideo(g, V2, F1, ["other@example.test"]);
  addVideo(g, V3, F2, ["owner@example.test"]);
});
afterEach(() => {
  vi.restoreAllMocks();
  invalidateSettingsCache();
  clearDriveTokenCache();
});

describe("scan window and settling", () => {
  it("waits until the session's newest note is 30 minutes old, then one row per staff member, minus the authors", async () => {
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, name: "ليلى", createdAt: T0 - 40 * MIN });
    await seedNote({ videoId: V1, author: A, name: "ليلى", createdAt: T0 - 39 * MIN });
    await seedNote({ videoId: V2, author: B, name: "سامي", createdAt: T0 - 35 * MIN });
    await seedNote({ videoId: V1, author: E1, name: "محرر1", createdAt: T0 - 20 * MIN });
    // A reply is not a new note.
    const parent = await seedNote({ videoId: V1, author: A, createdAt: T0 - 6 * 3600 });
    await seedNote({ videoId: V1, author: B, createdAt: T0 - 30 * MIN, parentId: parent });

    const r1 = await runScan(env, T0);
    expect(r1.heldFolders).toBe(1);
    expect(await rows()).toEqual([]);
    expect(await lastScan()).toBe(T0 - 40 * MIN - 1); // stays just before the oldest waiting note

    const r2 = await runScan(env, T0 - 20 * MIN + SETTLE_SEC);
    expect(r2.notesAdded).toBe(3);
    const rs = await rows();
    expect(rs.map((r) => [r.user_id, r.kind, r.folder_id, r.folder_name, r.count])).toEqual([
      [E1, "notes_added", F1, "جلسة أ", 3],
      [E2, "notes_added", F1, "جلسة أ", 4],
      [H, "notes_added", F1, "جلسة أ", 4],
    ]);
    expect(actors(rs[0]!)).toEqual(["سامي", "ليلى"]);
    expect(actors(rs[1]!)).toEqual(["سامي", "ليلى", "محرر1"]);
    // No note text anywhere in a notification.
    expect(JSON.stringify(rs)).not.toContain("نص سري");

    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).length).toBe(3);
  });

  it("a held window never counts a note twice", async () => {
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await seedNote({ videoId: V3, author: A, createdAt: T0 - 10 * MIN }); // F2 not settled
    await runScan(env, T0);
    expect((await rows()).filter((r) => r.user_id === E1).map((r) => r.folder_id)).toEqual([F1]);
    expect(await lastScan()).toBe(T0 - 10 * MIN - 1);
    // One more note in F1 after the scan: only it is counted next time.
    await seedNote({ videoId: V2, author: B, createdAt: T0 + 5 * MIN });
    await runScan(env, T0 + 5 * 3600);
    const e1 = (await rows()).filter((r) => r.user_id === E1);
    expect(e1.map((r) => [r.folder_id, r.count]).sort()).toEqual([
      [F1, 1],
      [F1, 1],
      [F2, 1],
    ]);
    expect(await lastScan()).toBe(T0 + 5 * 3600 - SCAN_LAG);
  });

  it("ignores notes from before the last scan and looks back only 6 hours on the first run", async () => {
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 7 * 3600 });
    await seedNote({ videoId: V2, author: A, createdAt: T0 - 5 * 3600 });
    await runScan(env, T0);
    expect((await rows()).find((r) => r.user_id === E1)!.count).toBe(1);
  });
});

describe("recipients per visibility mode", () => {
  beforeEach(async () => {
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, name: "ليلى", createdAt: T0 - 2 * 3600 });
    await seedNote({ videoId: V2, author: A, name: "ليلى", createdAt: T0 - 2 * 3600 });
  });

  it("editors: every editor who signed in and the host", async () => {
    await runScan(env, T0);
    expect((await rows()).map((r) => r.user_id).sort()).toEqual([E1, E2, H].sort());
  });

  it("a stored \"owner\" (removed mode) notifies like editors; the file's owner gets nothing", async () => {
    await setSetting(env, SETTING.notesVisibility, "owner");
    await runScan(env, T0);
    expect((await rows()).map((r) => r.user_id).sort()).toEqual([E1, E2, H].sort());
  });

  it("folder: editors assigned to that folder and the host", async () => {
    await setSetting(env, SETTING.notesVisibility, "folder");
    await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, 'ed1@example.test', 'x', 0)").bind(F1).run();
    await env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, 'ed2@example.test', 'x', 0)").bind(F2).run();
    await runScan(env, T0);
    expect((await rows()).map((r) => r.user_id).sort()).toEqual([E1, H].sort());
  });

  it("the author is never told about their own notes", async () => {
    await seedNote({ videoId: V1, author: H, createdAt: T0 - 2 * 3600 });
    await seedNote({ videoId: V3, author: H, createdAt: T0 - 2 * 3600 });
    await runScan(env, T0);
    const host = (await rows()).filter((r) => r.user_id === H);
    expect(host.map((r) => [r.folder_id, r.count])).toEqual([[F1, 2]]);
  });
});

describe("edits_done", () => {
  it("once per (author, session) after the author's newest note, only when nothing is left open", async () => {
    await setLast(T0 - 5 * 3600);
    const n1 = await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    await seedNote({ videoId: V2, author: A, createdAt: T0 - 29 * 3600, status: "done", statusAt: T0 - 3500, statusBy: E1 });
    // Bob still has an open note in F1: no row for him.
    await seedNote({ videoId: V1, author: B, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    await seedNote({ videoId: V2, author: B, createdAt: T0 - 30 * 3600, status: "open" });
    await runScan(env, T0);
    let done = (await rows()).filter((r) => r.kind === "edits_done");
    expect(done.map((r) => [r.user_id, r.folder_id, r.folder_name])).toEqual([[A, F1, "جلسة أ"]]);

    // Set done again later (reopened and closed): no second row.
    await env.DB.prepare("UPDATE notes SET status_at = ? WHERE id = ?").bind(T0 + 3600, n1).run();
    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).filter((r) => r.kind === "edits_done").length).toBe(1);

    // A new note, later done: a new row.
    await seedNote({ videoId: V1, author: A, createdAt: T0 + 6 * 3600, status: "done", statusAt: T0 + 8 * 3600, statusBy: E1 });
    await runScan(env, T0 + 10 * 3600);
    done = (await rows()).filter((r) => r.kind === "edits_done");
    expect(done.length).toBe(2);
  });

  it("waits while the author has an open note on a video whose folder is not known yet", async () => {
    await setLast(T0 - 5 * 3600);
    await env.DB.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, owner_emails, resolved_at) VALUES (?, ?, 'جلسة أ', '[]', ?)")
      .bind(V1, F1, T0)
      .run();
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    await seedNote({ videoId: V2, author: A, createdAt: T0 - 30 * 3600, status: "open" }); // V2 is in F1 too
    g.driveStatus = (id) => (id === V2 ? 0 : 200); // network failure: Drive unreachable
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runScan(env, T0);
    expect((await rows()).filter((r) => r.kind === "edits_done")).toEqual([]);
    expect(await lastScan()).toBe(T0 - 3600 - 1);
    // Once Drive answers, V2's folder is known and the open note there counts: still nothing.
    g.driveStatus = () => 200;
    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).filter((r) => r.kind === "edits_done")).toEqual([]);
  });

  it("guests get it in the app and by push, never by email", async () => {
    await connectGmail();
    await enablePush();
    await addSubscription(G);
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V3, author: G, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    await runScan(env, T0);
    const r = (await rows()).find((x) => x.user_id === G)!;
    expect(r.kind).toBe("edits_done");
    expect(r.email_state).toBe("none");
    expect(r.push_state).toBe("sent");
    expect(g.emails.length).toBe(0);
  });
});

describe("Drive lookups", () => {
  it("resolves at most MAX_DRIVE_LOOKUPS files a run; the rest wait and nothing is lost", async () => {
    await setLast(T0 - 5 * 3600);
    for (let i = 0; i < 12; i++) {
      const f = `folderMany${String(i).padStart(10, "0")}`;
      const vid = `vidMany${String(i).padStart(11, "0")}`;
      addFolder(g, f, `جلسة ${i}`);
      addVideo(g, vid, f);
      await seedNote({ videoId: vid, author: A, createdAt: T0 - 3 * 3600 + i });
    }
    const r1 = await runScan(env, T0);
    expect(r1.driveLookups).toBeLessThanOrEqual(MAX_DRIVE_LOOKUPS);
    expect(g.drive.length).toBeLessThanOrEqual(MAX_DRIVE_LOOKUPS);
    const firstBatch = new Set((await rows()).map((r) => r.folder_id)).size;
    expect(firstBatch).toBeGreaterThan(0);
    expect(firstBatch).toBeLessThan(12);
    expect(await lastScan()).toBeLessThan(T0);
    for (let i = 0; i < 5; i++) await runScan(env, T0 + (i + 1) * 5 * 3600);
    const folders = new Set((await rows()).filter((r) => r.user_id === E1).map((r) => r.folder_id));
    expect(folders.size).toBe(12);
    expect((await rows()).filter((r) => r.user_id === E1).every((r) => r.count === 1)).toBe(true);
  });

  it("a Drive outage stops the lookups for this run and the notes wait", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    g.driveStatus = () => 0; // network failure: Drive unreachable
    await runScan(env, T0);
    expect(await rows()).toEqual([]);
    expect(await lastScan()).toBe(T0 - 3 * 3600 - 1);
    g.driveStatus = () => 200;
    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).length).toBe(3);
  });

  it("a video Drive does not share is dropped, not retried every run", async () => {
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: "vidGoneAAAAAAAAAAA", author: A, createdAt: T0 - 3 * 3600 });
    await runScan(env, T0);
    expect(await rows()).toEqual([]);
    expect(await lastScan()).toBe(T0 - SCAN_LAG);
    const vf = await env.DB.prepare("SELECT folder_id FROM video_folders WHERE video_id = 'vidGoneAAAAAAAAAAA'").first<{ folder_id: string | null }>();
    expect(vf!.folder_id).toBeNull();
  });
});

describe("delivery", () => {
  beforeEach(async () => {
    await connectGmail();
    await enablePush();
    await setLast(T0 - 5 * 3600);
  });

  it("one email and one push per person summarising all their sessions; no note text in the email", async () => {
    await addSubscription(E1);
    await seedNote({ videoId: V1, author: A, name: "ليلى", createdAt: T0 - 3 * 3600, body: "نص سري جداً" });
    await seedNote({ videoId: V3, author: B, name: "سامي", createdAt: T0 - 3 * 3600, body: "نص سري جداً" });
    await env.DB.prepare("UPDATE notify_prefs SET email_on = 1").run();
    await env.DB.batch(
      [H, E2].map((u) => env.DB.prepare("INSERT INTO notify_prefs (user_id, email_on, push_on, updated_at) VALUES (?, 0, 1, 0)").bind(u)),
    );
    await runScan(env, T0);
    expect(g.emails.length).toBe(1); // only E1 has email on
    const msg = decodeRaw(g.emails[0]!);
    expect(msg).toMatch(/^To: <ed1@example\.test>$/m);
    expect(msg).toContain("List-Unsubscribe: <https://review.example.test/u/");
    const subject = /^Subject: (.+(?:\r\n .+)*)$/m.exec(msg)![1]!;
    const decoded = subject
      .split("\r\n ")
      .map((w) => /=\?UTF-8\?B\?(.+)\?=/.exec(w)![1]!)
      .map((b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)));
    expect(new TextDecoder().decode(new Uint8Array(decoded.flatMap((d) => [...d])))).toBe("أُضيفت ملاحظات على جلستين");
    const [text, html] = mimeParts(msg);
    expect(text!.body).toContain('أضاف \u2068ليلى\u2069 ملاحظة واحدة على جلسة "\u2068جلسة أ\u2069"');
    expect(html!.body).toContain("https://review.example.test/f/folderOneAAAAAAAAAAA/notes");
    expect(msg + text!.body + html!.body).not.toContain("نص سري");
    expect(g.pushes.length).toBe(1);
    const e1 = (await rows()).filter((r) => r.user_id === E1);
    expect(e1.every((r) => r.email_state === "sent" && r.push_state === "sent")).toBe(true);
    expect((await rows()).filter((r) => r.user_id === H).every((r) => r.email_state === "none")).toBe(true);
    const day = await env.DB.prepare("SELECT value FROM notify_runs WHERE key LIKE 'gmail_sent:%'").first<{ value: string }>();
    expect(day!.value).toBe("1");
  });

  it("budgets: at most 20 emails and 15 pushes a run, the rest next run", async () => {
    for (let i = 0; i < 24; i++) {
      const id = `u-extra${i}`;
      await seedUser(id, `extra${i}@example.test`, `محرر ${i}`, { role: "editor" });
      await addSubscription(id);
    }
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    const r1 = await runScan(env, T0);
    expect(g.emails.length).toBe(EMAILS_PER_RUN);
    expect(g.pushes.length).toBe(PUSHES_PER_RUN);
    expect(r1.delivery.carried).toBeGreaterThan(0);
    let rs = await rows();
    expect(rs.length).toBe(27); // 26 editors (2 + 24) and the host
    expect(rs.filter((r) => r.email_state === "pending").length).toBe(27 - EMAILS_PER_RUN);
    await runScan(env, T0 + 5 * 3600);
    rs = await rows();
    expect(rs.filter((r) => r.email_state === "sent").length).toBe(27);
    expect(rs.filter((r) => r.push_state === "sent").length).toBe(24);
    expect(rs.filter((r) => r.push_state === "none").length).toBe(3); // no device
    expect(g.emails.length).toBe(27);
  });

  it("stops at the daily cap of 400 and keeps the rest pending", async () => {
    await env.DB.prepare("INSERT INTO notify_runs (key, value) VALUES (?, '399')").bind(`gmail_sent:${new Date(T0 * 1000).toISOString().slice(0, 10)}`).run();
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await runScan(env, T0);
    expect(g.emails.length).toBe(1);
    expect((await rows()).filter((r) => r.email_state === "pending").length).toBe(2);
  });

  it("retries a failing email or push for 3 runs, then marks it failed; 410 drops the device", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const gone = await addSubscription(E2);
    await addSubscription(E1);
    g.gmailStatus = 500;
    g.pushStatus = (url) => (url === gone ? 410 : 500);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    for (let i = 0; i < MAX_TRIES + 1; i++) await runScan(env, T0 + i * 5 * 3600);
    const rs = await rows();
    expect(rs.every((r) => r.email_state === "failed" && r.email_tries === MAX_TRIES)).toBe(true);
    expect(g.emails.length).toBe(3 * MAX_TRIES);
    const e1 = rs.find((r) => r.user_id === E1)!;
    expect([e1.push_state, e1.push_tries]).toEqual(["failed", MAX_TRIES]);
    expect(rs.find((r) => r.user_id === E2)!.push_state).toBe("none");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE endpoint = ?").bind(gone).first("n")).toBe(0);
    const fails = await env.DB.prepare("SELECT failures FROM push_subscriptions WHERE user_id = ?").bind(E1).first<{ failures: number }>();
    expect(fails!.failures).toBe(MAX_TRIES);
  });

  it("a token refresh that fails for another reason (not a refusal) is retried", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    g.refreshError = "server_error";
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await runScan(env, T0);
    expect((await rows()).every((r) => r.email_state === "pending" && r.email_tries === 1)).toBe(true);
    expect(g.emails.length).toBe(0);
  });

  it("without Gmail, rows get email 'none'; push off or no device → push 'none'", async () => {
    await env.DB.prepare("DELETE FROM settings WHERE key IN ('gmail', 'gmail_sender')").run();
    invalidateSettingsCache();
    await addSubscription(E1);
    await env.DB.prepare("INSERT INTO notify_prefs (user_id, email_on, push_on, updated_at) VALUES (?, 1, 0, 0)").bind(E1).run();
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await runScan(env, T0);
    expect((await rows()).every((r) => r.email_state === "none" && r.push_state === "none")).toBe(true);
    expect(g.pushes.length + g.emails.length).toBe(0);
  });
});

describe("limits per invocation", () => {
  it("worst case stays under 50 subrequests and 50 D1 queries", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connectGmail();
    await enablePush();
    await setSetting(env, SETTING.notesVisibility, "folder");
    await setLast(T0 - 5 * 3600);
    // 40 editors with email and 3 devices each, assigned to 30 folders; 30 unresolved videos plus 60 resolved ones.
    for (let i = 0; i < 40; i++) {
      const id = `u-w${i}`;
      await seedUser(id, `w${i}@example.test`, `محرر ${i}`, { role: "editor" });
      for (let k = 0; k < 3; k++) await addSubscription(id);
    }
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 30; i++) {
      const f = `folderWorst${String(i).padStart(9, "0")}`;
      addFolder(g, f, `جلسة ${i}`);
      for (let k = 0; k < 40; k++) {
        stmts.push(env.DB.prepare("INSERT INTO folder_editors (folder_id, email, folder_name, added_at) VALUES (?, ?, 'x', 0)").bind(f, `w${k}@example.test`));
      }
      const fresh = `vidWorstNew${String(i).padStart(7, "0")}`;
      addVideo(g, fresh, f);
      await seedNote({ videoId: fresh, author: A, createdAt: T0 - 3 * 3600 });
      for (let k = 0; k < 2; k++) {
        const known = `vidWorstOld${i}x${k}AAAAAA`;
        stmts.push(
          env.DB.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, owner_emails, resolved_at) VALUES (?, ?, ?, '[]', ?)").bind(
            known,
            f,
            `جلسة ${i}`,
            T0 - 3600,
          ),
        );
        for (let n = 0; n < 5; n++) {
          stmts.push(
            env.DB.prepare(
              "INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at, status_at, status_by) VALUES (?1, ?2, 1, 'text', 'x', 'done', ?3, 'n', ?4, ?5, ?5, 'u-w0')",
            ).bind(`n${i}x${k}x${n}AAAAAAAAAAAAAAAAA`.slice(0, 22), known, n % 2 ? A : B, T0 - 4 * 3600, T0 - 2 * 3600),
          );
        }
      }
    }
    await env.DB.batch(stmts);
    const queries = countQueries();
    const r = await runScan(env, T0);
    const d1 = queries();
    expect(r.notesAdded).toBeGreaterThan(40);
    expect(g.emails.length).toBe(EMAILS_PER_RUN);
    expect(g.pushes.length).toBeLessThanOrEqual(PUSHES_PER_RUN);
    expect(g.drive.length).toBeLessThanOrEqual(MAX_DRIVE_LOOKUPS);
    // Drive token + ≤10 files.get + Gmail token + 20 emails + ≤15 pushes.
    expect(g.total()).toBeLessThanOrEqual(1 + MAX_DRIVE_LOOKUPS + 1 + EMAILS_PER_RUN + PUSHES_PER_RUN);
    expect(g.total()).toBeLessThan(50);
    // Measured: 9 D1 queries; 44 fetches = 1 + 7 Drive, 1 + 20 Gmail, 15 push.
    expect(d1).toBeLessThanOrEqual(10);
    // Lookups that could not happen leave the window open for the next run.
    expect(r.nextScanAt).toBeLessThan(T0);
  });
});

describe("cron wiring and retention", () => {
  it("the scan runs every hour, and wrangler.jsonc schedules it", () => {
    expect(SCAN_CRON).toBe("0 * * * *");
    expect(wranglerConfig).toContain(`"${SCAN_CRON}"`);
    expect(wranglerConfig).not.toContain("0 */5 * * *");
  });

  it("the hourly trigger runs the scan; the daily one does not", async () => {
    const run = async (cron: string) => {
      const ctx = createExecutionContext();
      await worker.scheduled(createScheduledController({ cron, scheduledTime: Date.now() }), env, ctx);
      await waitOnExecutionContext(ctx);
    };
    await run("17 3 * * *");
    expect(await env.DB.prepare("SELECT 1 FROM notify_runs WHERE key = 'last_scan_at'").first()).toBeNull();
    await run(SCAN_CRON);
    expect(await env.DB.prepare("SELECT 1 FROM notify_runs WHERE key = 'last_scan_at'").first()).not.toBeNull();
  });

  it("keeps 60 days of notifications", async () => {
    const t = Math.floor(Date.now() / 1000);
    await env.DB.batch(
      [
        ["nOldAAAAAAAAAAAAAAAAAA", t - 61 * 86400],
        ["nNewAAAAAAAAAAAAAAAAAA", t - 59 * 86400],
      ].map(([id, at]) =>
        env.DB.prepare("INSERT INTO notifications (id, user_id, kind, created_at) VALUES (?, ?, 'reply', ?)").bind(id, A, at),
      ),
    );
    await env.DB.prepare("INSERT INTO notify_runs (key, value) VALUES ('gmail_sent:2020-01-01', '5')").run();
    await dailyJob(env, t);
    expect((await env.DB.prepare("SELECT id FROM notifications").all<{ id: string }>()).results.map((r) => r.id)).toEqual(["nNewAAAAAAAAAAAAAAAAAA"]);
    expect(await env.DB.prepare("SELECT 1 FROM notify_runs WHERE key = 'gmail_sent:2020-01-01'").first()).toBeNull();
  });
});

describe("review fixes", () => {
  it("I-3: no edits_done when the author closed their own last note; yes when someone else did", async () => {
    await setLast(T0 - 5 * 3600);
    // Alice closes her own note.
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: A });
    // Bob's note closed by the editor.
    await seedNote({ videoId: V3, author: B, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    // Legacy row (status_by NULL) counts as someone else.
    await seedNote({ videoId: V3, author: O, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: null });
    await runScan(env, T0);
    expect((await rows()).filter((r) => r.kind === "edits_done").map((r) => r.user_id).sort()).toEqual([B, O].sort());
  });

  it("I-3: editor closes two, the author closes the last one: nothing", async () => {
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3 * 3600, statusBy: E1 });
    await seedNote({ videoId: V2, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 2 * 3600, statusBy: E1 });
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: A });
    await runScan(env, T0);
    expect((await rows()).filter((r) => r.kind === "edits_done")).toEqual([]);
  });

  it("I-3: editing the text of a done note (updated_at moves, status_at does not) does not trigger", async () => {
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 20 * 3600, statusBy: E1, updatedAt: T0 - 3600 });
    await runScan(env, T0);
    expect((await rows()).filter((r) => r.kind === "edits_done")).toEqual([]);
  });

  it("I-2: edits_done to a non-staff author links the video of their last closed note, never the folder", async () => {
    await connectGmail();
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 2 * 3600, statusBy: E1 });
    await seedNote({ videoId: V2, author: A, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    // An editor author is staff for the folder: the session link.
    await seedNote({ videoId: V3, author: E2, createdAt: T0 - 30 * 3600, status: "done", statusAt: T0 - 3600, statusBy: E1 });
    await runScan(env, T0);
    const a = (await rows()).find((r) => r.user_id === A)!;
    expect([a.kind, a.folder_link, a.video_id]).toEqual(["edits_done", 0, V2]);
    const e2 = (await rows()).find((r) => r.user_id === E2 && r.kind === "edits_done")!;
    expect(e2.folder_link).toBe(1);
    const toAlice = g.emails.map(decodeRaw).find((m) => /^To: <alice@example\.test>$/m.test(m))!;
    const body = mimeParts(toAlice).map((p) => p.body).join("\n");
    expect(body).toContain(`/v/${V2}`);
    expect(toAlice + body).not.toContain(F1);
    expect(toAlice + body).not.toContain("/f/");
  });

  it("I-4: a file Drive keeps failing on is saved without a folder and the others still resolve", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: "vidBrokenAAAAAAAAA", author: A, createdAt: T0 - 4 * 3600 });
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    g.driveStatus = (id) => (id === "vidBrokenAAAAAAAAA" ? 400 : 200);
    await runScan(env, T0);
    expect((await rows()).filter((r) => r.user_id === E1).map((r) => r.folder_id)).toEqual([F1]);
    const broken = await env.DB.prepare("SELECT folder_id FROM video_folders WHERE video_id = 'vidBrokenAAAAAAAAA'").first<{ folder_id: string | null }>();
    expect(broken).not.toBeNull();
    expect(broken!.folder_id).toBeNull();
    expect(await lastScan()).toBe(T0 - SCAN_LAG);
  });

  it("final I-1: a 5xx/429/401 stops the lookups and saves nothing; the window waits", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const status of [503, 429, 401]) {
      await env.DB.prepare("DELETE FROM video_folders").run();
      await env.DB.prepare("DELETE FROM notes").run();
      g.drive.length = 0;
      clearDriveTokenCache();
      await setLast(T0 - 5 * 3600);
      await seedNote({ videoId: V1, author: A, createdAt: T0 - 4 * 3600 });
      await seedNote({ videoId: V3, author: A, createdAt: T0 - 3 * 3600 });
      g.driveStatus = () => status;
      await runScan(env, T0);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM video_folders").first("n"), String(status)).toBe(0);
      expect(g.drive.filter((d) => d === V3), String(status)).toEqual([]); // stopped after the first
      expect(await lastScan(), String(status)).toBe(T0 - 4 * 3600 - 1);
      expect(await rows()).toEqual([]);
    }
    // Next run Drive answers: nothing was lost.
    g.driveStatus = () => 200;
    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).filter((r) => r.user_id === E1).map((r) => r.folder_id).sort()).toEqual([F1, F2].sort());
  });

  it("final I-1: a transient error on a stale video keeps its known folder and its notes are announced", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setLast(T0 - 5 * 3600);
    const old = T0 - 40 * 86400;
    await env.DB.prepare("INSERT INTO video_folders (video_id, folder_id, folder_name, owner_emails, resolved_at) VALUES (?, ?, 'جلسة أ', '[]', ?)")
      .bind(V1, F1, old)
      .run();
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    g.driveStatus = () => 503;
    await runScan(env, T0);
    const vf = await env.DB.prepare("SELECT folder_id, resolved_at FROM video_folders WHERE video_id = ?").bind(V1).first<{ folder_id: string; resolved_at: number }>();
    expect(vf).toEqual({ folder_id: F1, resolved_at: old });
    expect((await rows()).filter((r) => r.user_id === E1).map((r) => r.folder_id)).toEqual([F1]);
  });

  it("final I-1: a video that has kept the window waiting for a day is given up (saved without a folder)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await setLast(T0 - 30 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 25 * 3600 });
    g.driveStatus = () => 503;
    await runScan(env, T0);
    const vf = await env.DB.prepare("SELECT folder_id FROM video_folders WHERE video_id = ?").bind(V1).first<{ folder_id: string | null }>();
    expect(vf).not.toBeNull();
    expect(vf!.folder_id).toBeNull();
    expect(await lastScan()).toBe(T0 - SCAN_LAG);
  });

  it("final I-2: devices of people with no live session are not pushed, and the daily job drops them", async () => {
    await enablePush();
    await setLast(T0 - 5 * 3600);
    await addSubscription(E1, undefined, false); // signed out everywhere
    await addSubscription(E2);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await runScan(env, T0);
    expect(g.pushes.length).toBe(1);
    expect((await rows()).find((r) => r.user_id === E1)!.push_state).toBe("none");
    await dailyJob(env, T0);
    const left = (await env.DB.prepare("SELECT user_id FROM push_subscriptions").all<{ user_id: string }>()).results.map((r) => r.user_id);
    expect(left).toEqual([E2]);
  });

  it("I-4: the 7-day cut is logged and recorded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await setLast(T0 - 9 * 86400);
    await runScan(env, T0);
    expect(warn).toHaveBeenCalled();
    const cut = await env.DB.prepare("SELECT value FROM notify_runs WHERE key = 'window_cut'").first<{ value: string }>();
    expect(JSON.parse(cut!.value)).toEqual({ at: T0, from: T0 - 9 * 86400, to: T0 - MAX_WINDOW_SEC });
  });

  it("M-1: notes from the last 2 minutes wait for the next run", async () => {
    await setLast(T0 - 5 * 3600);
    // Settled session, plus a note in another session written seconds ago.
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await runScan(env, T0);
    expect(await lastScan()).toBe(T0 - SCAN_LAG);
    expect((await rows()).every((r) => r.created_at === T0 - SCAN_LAG)).toBe(true);
    await seedNote({ videoId: V3, author: A, createdAt: T0 - 60 });
    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).filter((r) => r.user_id === E1).map((r) => r.folder_id).sort()).toEqual([F1, F2].sort());
  });

  it("M-2: a refused Gmail token means emails are not queued, and the status asks to reconnect", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connectGmail();
    g.refreshError = "invalid_grant";
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    await setLast(T0 - 5 * 3600);
    await runScan(env, T0);
    expect((await rows()).every((r) => r.email_state === "none")).toBe(true);
    invalidateSettingsCache();
    expect((await gmailStatus(env, "https://review.example.test/")).needsReconnect).toBe(true);
    // Later rows are not queued at all while the error stands, and no token refresh is tried.
    const calls = g.calls.length;
    await seedNote({ videoId: V3, author: A, createdAt: T0 + 3600 });
    await runScan(env, T0 + 5 * 3600);
    expect((await rows()).every((r) => r.email_state === "none")).toBe(true);
    expect(g.calls.slice(calls).filter((u) => u.includes("oauth2")).length).toBe(0);
  });

  it("I-1: the attempt is recorded before sending, so a run that dies after sending cannot resend forever", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connectGmail();
    await setLast(T0 - 5 * 3600);
    await seedNote({ videoId: V1, author: A, createdAt: T0 - 3 * 3600 });
    const realBatch = env.DB.batch.bind(env.DB);
    // The write-back after sending always fails (as if the invocation were killed).
    let sentBefore = 0;
    vi.spyOn(env.DB, "batch").mockImplementation(async (stmts) => {
      // Any write after this run's emails went out is lost.
      if (g.emails.length > sentBefore) throw new Error("killed");
      return realBatch(stmts);
    });
    for (let i = 0; i < 5; i++) {
      sentBefore = g.emails.length;
      try {
        await runScan(env, T0 + i * 5 * 3600);
      } catch {
        // the run dies
      }
    }
    // 3 recipients (host, 2 editors), at most MAX_TRIES emails each.
    expect(g.emails.length).toBeLessThanOrEqual(3 * MAX_TRIES);
    vi.mocked(env.DB.batch).mockRestore();
    const rs = await rows();
    expect(rs.every((r) => r.email_tries === MAX_TRIES && r.email_state === "failed")).toBe(true);
  });

  it("M-5: at most 8 Drive lookups a run", () => {
    expect(MAX_DRIVE_LOOKUPS).toBe(8);
  });
});
