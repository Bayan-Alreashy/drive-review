// Shared fixtures for the notification tests.
import { env } from "cloudflare:test";
import { vi } from "vitest";
import { b64urlEncode, randomId } from "../src/core/crypto";
import { invalidateSettingsCache, setSetting, SETTING } from "../src/core/settings";
import { clearDriveTokenCache } from "../src/drive/token";
import { GMAIL_SEND_URL, GOOGLE_REVOKE_URL } from "../src/notify/gmail";
import { CLIENT_ID, testServiceAccountKey } from "./helpers";

export const T0 = 1_800_000_000; // fixed "now" for scans
export const MIN = 60;

export async function vapidKeys(): Promise<{ pub: string; priv: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer;
  const pk = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  return { pub: b64urlEncode(raw), priv: b64urlEncode(pk), publicKey: pair.publicKey };
}

let keys: { pub: string; priv: string; publicKey: CryptoKey } | null = null;
export async function enablePush(): Promise<{ pub: string; priv: string; publicKey: CryptoKey }> {
  keys ??= await vapidKeys();
  env.VAPID_PUBLIC = keys.pub;
  env.VAPID_PRIVATE = keys.priv;
  return keys;
}
export function disablePush(): void {
  delete env.VAPID_PUBLIC;
  delete env.VAPID_PRIVATE;
}

export async function configureGoogle(): Promise<void> {
  await setSetting(env, SETTING.oauthClientId, CLIENT_ID);
  await setSetting(env, SETTING.oauthClientSecret, "secret_value_0123456789");
  await setSetting(env, SETTING.serviceAccountKey, await testServiceAccountKey());
  await setSetting(env, SETTING.serviceAccountEmail, "sa-test@proj.iam.gserviceaccount.com");
  await setSetting(env, SETTING.siteOrigin, "https://review.example.test");
  invalidateSettingsCache();
  clearDriveTokenCache();
}

export async function connectGmail(sender = "host@example.test"): Promise<void> {
  await setSetting(env, SETTING.gmailToken, "refresh-token-secret");
  await setSetting(env, SETTING.gmailSender, sender);
}

export const PUSH_OK = "https://fcm.googleapis.com/fcm/send/";

export interface FakeGoogle {
  calls: string[];
  drive: string[];
  emails: string[];
  pushes: string[];
  /** Drive files by ID (videos, shortcuts and folders). */
  files: Map<string, Record<string, unknown>>;
  gmailStatus: number;
  pushStatus: (endpoint: string) => number;
  /** HTTP status for a Drive file; 0 = the request fails (network). */
  driveStatus: (id: string) => number;
  refreshError: string | null;
  total(): number;
}

/** Fake Google + push services. Every fetch is recorded; anything unknown throws. */
export function mockGoogle(): FakeGoogle {
  const g: FakeGoogle = {
    calls: [],
    drive: [],
    emails: [],
    pushes: [],
    files: new Map(),
    gmailStatus: 200,
    pushStatus: () => 201,
    driveStatus: () => 200,
    refreshError: null,
    total() {
      return this.calls.length;
    },
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    g.calls.push(url.href);
    if (url.href === "https://oauth2.googleapis.com/token") {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (body.get("grant_type") === "refresh_token") {
        if (g.refreshError) return Response.json({ error: g.refreshError }, { status: 400 });
        return Response.json({ access_token: "gmail-access", expires_in: 3600 });
      }
      return Response.json({ access_token: "drive-access", expires_in: 3600 });
    }
    if (url.href === GOOGLE_REVOKE_URL) return new Response("", { status: 200 });
    if (url.href === GMAIL_SEND_URL) {
      const { raw } = JSON.parse(String(init?.body)) as { raw: string };
      g.emails.push(raw);
      return new Response("{}", { status: g.gmailStatus });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (url.origin === "https://www.googleapis.com" && m) {
      const id = decodeURIComponent(m[1]!);
      g.drive.push(id);
      const status = g.driveStatus(id);
      if (status === 0) throw new TypeError("network connection lost");
      if (status !== 200) return Response.json({ error: { code: status, errors: [{ reason: "backendError" }] } }, { status });
      const f = g.files.get(id);
      if (!f) return Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });
      return Response.json(f);
    }
    if (url.origin === "https://fcm.googleapis.com" || url.hostname.endsWith(".push.services.mozilla.com")) {
      g.pushes.push(url.href);
      return new Response(null, { status: g.pushStatus(url.href) });
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });
  return g;
}

export function addVideo(g: FakeGoogle, id: string, folderId: string, owners: string[] = []): void {
  g.files.set(id, { id, name: `${id}.mp4`, mimeType: "video/mp4", owners: owners.map((e) => ({ emailAddress: e })), parents: [folderId] });
}
export function addFolder(g: FakeGoogle, id: string, name: string): void {
  g.files.set(id, { id, name, mimeType: "application/vnd.google-apps.folder" });
}

export async function seedUser(id: string, email: string, name: string, opts: { guest?: boolean; role?: "host" | "editor" } = {}) {
  await env.DB.prepare(
    "INSERT INTO users (id, email, name, picture, created_at, last_seen_at, is_guest) VALUES (?1, ?2, ?3, NULL, 0, 0, ?4) ON CONFLICT (id) DO NOTHING",
  )
    .bind(id, email, name, opts.guest ? 1 : 0)
    .run();
  if (opts.role === "host") await env.DB.prepare("DELETE FROM hosts_editors WHERE role = 'host'").run();
  if (opts.role) {
    await env.DB.prepare("INSERT INTO hosts_editors (email, role, google_sub, added_at) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING")
      .bind(email, opts.role, opts.role === "host" ? id : null)
      .run();
  }
}

export async function seedNote(o: {
  videoId: string;
  author: string;
  name?: string;
  createdAt: number;
  status?: "open" | "done";
  updatedAt?: number;
  body?: string;
  parentId?: string;
  /** When the status last changed, and by whom (null = legacy row, counts as someone else). */
  statusAt?: number;
  statusBy?: string | null;
}): Promise<string> {
  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO notes (id, video_id, at_seconds, kind, body, status, author_id, author_name, created_at, updated_at, parent_id, status_at, status_by)
     VALUES (?, ?, 1, 'text', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      o.videoId,
      o.body ?? "نص سري",
      o.status ?? "open",
      o.author,
      o.name ?? o.author,
      o.createdAt,
      o.updatedAt ?? o.statusAt ?? o.createdAt,
      o.parentId ?? null,
      o.statusAt ?? null,
      o.statusBy === undefined ? null : o.statusBy,
    )
    .run();
  return id;
}

/** A push subscription, plus a live session for that person (devices of people with none are dropped). */
export async function addSubscription(userId: string, endpoint = PUSH_OK + randomId(), live = true): Promise<string> {
  await env.DB.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, created_at, failures) VALUES (?, ?, ?, 0, 0)")
    .bind(randomId(), userId, endpoint)
    .run();
  if (live) {
    await env.DB.prepare("INSERT INTO sessions (id_hash, user_id, created_at, last_used_at, expires_at) VALUES (?, ?, 0, 0, ?)")
      .bind(randomId(), userId, 4_000_000_000)
      .run();
  }
  return endpoint;
}

export async function resetNotify(): Promise<void> {
  await env.DB.batch(
    ["notes", "notifications", "notify_runs", "notify_prefs", "push_subscriptions", "video_folders", "folder_editors", "hosts_editors", "sessions", "users"].map(
      (t) => env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
  invalidateSettingsCache();
}

export interface NRow {
  id: string;
  user_id: string;
  kind: string;
  folder_id: string | null;
  folder_name: string | null;
  actors: string;
  count: number;
  email_state: string;
  push_state: string;
  email_tries: number;
  push_tries: number;
  note_id: string | null;
  video_id: string | null;
  folder_link: number;
  created_at: number;
}
export async function rows(): Promise<NRow[]> {
  return (await env.DB.prepare("SELECT * FROM notifications ORDER BY user_id, kind, folder_id").all<NRow>()).results;
}

/** Counts D1 queries the way the project does: each statement run alone, plus one per batch. */
export function countQueries(): () => number {
  const n = { prepared: 0, batched: 0, batches: 0 };
  const prep = env.DB.prepare.bind(env.DB);
  const batch = env.DB.batch.bind(env.DB);
  vi.spyOn(env.DB, "prepare").mockImplementation((q: string) => {
    n.prepared++;
    return prep(q);
  });
  vi.spyOn(env.DB, "batch").mockImplementation(async (stmts) => {
    n.batches++;
    n.batched += stmts.length;
    return batch(stmts);
  });
  return () => n.prepared - n.batched + n.batches;
}

/** Decodes a Gmail `raw` back to the message text. */
export function decodeRaw(raw: string): string {
  const b64 = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** The decoded text of each base64 MIME part. */
export function mimeParts(message: string): { type: string; body: string }[] {
  const boundary = /boundary="([^"]+)"/.exec(message)![1]!;
  return message
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((p) => {
      const [head, ...rest] = p.split("\r\n\r\n");
      const type = /Content-Type: ([^;\r\n]+)/.exec(head!)![1]!;
      const bin = atob(rest.join("").replace(/\s+/g, ""));
      return { type, body: new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))) };
    });
}
