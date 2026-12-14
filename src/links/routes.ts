import { Hono, type Context } from "hono";
import type { AppEnv, Env } from "../core/env";
import { randomId } from "../core/crypto";
import { apiError, readJson } from "../core/http";
import { requireRole } from "../core/session";
import { now } from "../core/time";
import { DriveNotSharedError, FOLDER_MIME, SHORTCUT_MIME, getFileRaw, isVideoMime, type DriveFile } from "../drive/api";
import { isDriveId } from "../drive/links";
import { driveFailure } from "../drive/routes";
import { DriveNotConfiguredError } from "../drive/token";
import { TrustChecker } from "../drive/trust";
import { writeLimit } from "../notes/routes";
import { instanceLang, langOr, type Lang } from "../core/i18n";
import {
  LINK_CODE_BYTES,
  LINK_CODE_RE,
  LINK_HISTORY,
  MAX_LINK_ITEMS,
  MAX_LINK_NOTE,
  cleanNote,
  linkPath,
  type LinkKind,
  type LinkRow,
} from "./model";

/**
 * The /links page: the host and editors turn Drive links into tool links,
 * optionally with a message that link previews (WhatsApp) show. Mounted under /api.
 * Endpoints: docs/API.md, section "Shared links".
 */
export const routes = new Hono<AppEnv>();

type C = Context<AppEnv>;

const staff = requireRole("host", "editor");
const invalid = (c: C, message: string) => apiError(c, 422, "invalid_input", message);

class InvalidInput extends Error {}

function guard(handler: (c: C) => Promise<Response>) {
  return async (c: C): Promise<Response> => {
    try {
      return await handler(c);
    } catch (err) {
      if (err instanceof InvalidInput) return invalid(c, err.message);
      throw err;
    }
  };
}

/** Drive lookups one request may make (each is one subrequest). */
export const MAX_DRIVE_CALLS = 20;

class OverBudget extends Error {}

/** files.get with a per-request cache and a call budget; follows shortcuts one level like getFile(). */
class Lookup {
  private calls = 0;
  private cache = new Map<string, Promise<DriveFile>>();
  constructor(private env: Env) {}

  raw(id: string): Promise<DriveFile> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    if (this.calls >= MAX_DRIVE_CALLS) throw new OverBudget();
    this.calls++;
    const p = getFileRaw(this.env, id);
    this.cache.set(id, p);
    return p;
  }

  async file(id: string): Promise<DriveFile> {
    const f = await this.raw(id);
    if (f.mimeType !== SHORTCUT_MIME) return f;
    const target = f.shortcutDetails?.targetId;
    if (!target || !isDriveId(target)) throw new DriveNotSharedError("Shortcut has no target");
    const t = await this.raw(target);
    if (t.mimeType === SHORTCUT_MIME) throw new DriveNotSharedError("Shortcut points to a shortcut");
    return t;
  }
}

interface Item {
  id: string;
  wholeFolder: boolean;
}

function parseItems(v: unknown): Item[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LINK_ITEMS) {
    throw new InvalidInput(`items must hold 1 to ${MAX_LINK_ITEMS} links`);
  }
  return v.map((x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) throw new InvalidInput("Each item must be an object");
    const o = x as Record<string, unknown>;
    if (!isDriveId(o.id as string)) throw new InvalidInput("Bad Drive ID");
    // `kind` is only the page's guess; Drive decides.
    if (o.kind !== undefined && o.kind !== "video" && o.kind !== "folder") throw new InvalidInput("kind must be video or folder");
    if (o.wholeFolder !== undefined && typeof o.wholeFolder !== "boolean") throw new InvalidInput("wholeFolder must be true or false");
    return { id: o.id as string, wholeFolder: o.wholeFolder === true };
  });
}

function parseNote(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new InvalidInput("note must be text");
  const s = cleanNote(v);
  if (Array.from(s).length > MAX_LINK_NOTE) throw new InvalidInput(`note is longer than ${MAX_LINK_NOTE} characters`);
  return s || null;
}

type ItemError = { ok: false; id: string; code: string; error: string };
/** Per-link error texts, as "links.err.*" in public/js/lang/*.js (the page prefers its own copy by code). */
const ITEM_ERRORS = {
  ar: {
    not_video_or_folder: "ليس فيديو أو مجلداً",
    not_shared: "تعذّر فتح هذا الرابط. اطلب المساعدة ممن أرسل لك الرابط.",
    no_folder: "لا نستطيع فتح مجلد هذا الفيديو.",
    not_trusted: "هذا الملف خارج المصادر المعتمدة في هذه الأداة. اطلب من المسؤول إضافة مجلده.",
    drive_error: "تعذّر الاتصال بـ Google Drive. حاول مرة أخرى.",
    too_many: "روابط كثيرة في طلب واحد. حوّل هذا الرابط مرة أخرى.",
  },
  en: {
    not_video_or_folder: "Not a video or folder",
    not_shared: "Couldn't open this link. Ask whoever sent you the link.",
    no_folder: "We can't open this video's folder.",
    not_trusted: "This file isn't from a trusted source for this tool. Ask the admin to add its folder.",
    drive_error: "Couldn't reach Google Drive. Try again.",
    too_many: "Too many links in one request. Convert this link again.",
  },
} as const;
type ItemCode = keyof (typeof ITEM_ERRORS)["ar"];
/** The text is filled in per request (inLang), in the caller's language. */
const itemError = (id: string, code: ItemCode): ItemError => ({ ok: false, id, code, error: ITEM_ERRORS.ar[code] });
const inLang = (e: ItemError, lang: Lang): ItemError => ({ ...e, error: ITEM_ERRORS[lang][e.code as ItemCode] ?? e.error });

/** A pasted item and (for a shortcut) its target both come from trusted sources (src/drive/trust.ts). */
async function isTrusted(look: Lookup, check: TrustChecker, id: string, f: DriveFile): Promise<boolean> {
  const raw = await look.raw(id);
  return passes(check, async () => (await check.fileTrusted(raw)) && (raw.id === f.id || (await check.fileTrusted(f))));
}

/** A "no" because the request's trust budget ran out is "too many", not "not trusted". */
async function passes(check: TrustChecker, run: () => Promise<boolean>): Promise<boolean> {
  const before = check.refusals;
  const ok = await run();
  if (!ok && check.refusals > before) throw new OverBudget();
  return ok;
}

/** What one pasted link points to, after shortcuts and the whole-folder switch. */
async function target(look: Lookup, check: TrustChecker, item: Item): Promise<{ kind: LinkKind; id: string; title: string } | ItemError> {
  let f: DriveFile;
  try {
    f = await look.file(item.id);
  } catch (err) {
    if (err instanceof DriveNotSharedError) return itemError(item.id, "not_shared");
    throw err;
  }
  if (f.mimeType !== FOLDER_MIME && !isVideoMime(f.mimeType)) return itemError(item.id, "not_video_or_folder");
  if (!(await isTrusted(look, check, item.id, f))) return itemError(item.id, "not_trusted");
  if (f.mimeType === FOLDER_MIME) return { kind: "folder", id: f.id, title: f.name };
  if (!item.wholeFolder) return { kind: "video", id: f.id, title: f.name };
  const parent = f.parents?.[0];
  if (!parent || !isDriveId(parent)) return itemError(item.id, "no_folder");
  try {
    const p = await look.file(parent);
    if (p.mimeType !== FOLDER_MIME) return itemError(item.id, "no_folder");
    if (!(await passes(check, () => check.fileTrusted(p)))) return itemError(item.id, "not_trusted");
    return { kind: "folder", id: p.id, title: p.name };
  } catch (err) {
    if (err instanceof DriveNotSharedError) return itemError(item.id, "no_folder");
    throw err;
  }
}

routes.post(
  "/links",
  staff,
  writeLimit,
  guard(async (c) => {
    const b = await readJson(c);
    if (!b) throw new InvalidInput("Expected a JSON object body");
    const items = parseItems(b.items);
    const note = parseNote(b.note);
    const user = c.get("user")!;
    const look = new Lookup(c.env);
    const check = new TrustChecker(c.env, MAX_DRIVE_CALLS);
    const t = now();

    const results: ({ ok: true; id: string; url: string; title: string; kind: LinkKind; code: string } | ItemError)[] = [];
    const rows: LinkRow[] = [];
    // One at a time, so the Drive budget is spent in the order the links were pasted.
    for (const item of items) {
      let got: Awaited<ReturnType<typeof target>>;
      try {
        got = await target(look, check, item);
      } catch (err) {
        if (err instanceof OverBudget) got = itemError(item.id, "too_many");
        else if (err instanceof DriveNotConfiguredError) return driveFailure(c, err);
        else {
          console.error("links: drive error", err instanceof Error ? err.message : err);
          got = itemError(item.id, "drive_error");
        }
      }
      if ("ok" in got) {
        results.push(got);
        continue;
      }
      const code = randomId(LINK_CODE_BYTES);
      rows.push({ code, kind: got.kind, target_id: got.id, title: got.title, note, created_by: user.id, created_at: t });
      results.push({ ok: true, id: item.id, url: linkPath(got.kind, got.id, code), title: got.title, kind: got.kind, code });
    }

    const lang = langOr(user.lang, await instanceLang(c.env));
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      if (!r.ok) results[i] = inLang(r, lang);
    }

    if (rows.length) {
      await c.env.DB.batch(
        rows.map((r) =>
          c.env.DB.prepare(
            "INSERT INTO shared_links (code, kind, target_id, title, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          ).bind(r.code, r.kind, r.target_id, r.title, r.note, r.created_by, r.created_at),
        ),
      );
    }
    return c.json({ results });
  }),
);

routes.get("/links", staff, async (c) => {
  const user = c.get("user")!;
  const { results } = await c.env.DB.prepare(
    `SELECT code, kind, target_id, title, note, created_at FROM shared_links
     WHERE created_by = ? ORDER BY created_at DESC, rowid DESC LIMIT ${LINK_HISTORY}`,
  )
    .bind(user.id)
    .all<Omit<LinkRow, "created_by">>();
  return c.json({
    links: results.map((r) => ({
      code: r.code,
      kind: r.kind,
      targetId: r.target_id,
      title: r.title,
      note: r.note,
      url: linkPath(r.kind, r.target_id, r.code),
      createdAt: r.created_at,
    })),
  });
});

routes.delete(
  "/links/:code",
  staff,
  writeLimit,
  guard(async (c) => {
    const code = c.req.param("code") ?? "";
    if (!LINK_CODE_RE.test(code)) return invalid(c, "Bad link code");
    const user = c.get("user")!;
    const res =
      user.role === "host"
        ? await c.env.DB.prepare("DELETE FROM shared_links WHERE code = ?").bind(code).run()
        : await c.env.DB.prepare("DELETE FROM shared_links WHERE code = ? AND created_by = ?").bind(code, user.id).run();
    if (!res.meta.changes) return apiError(c, 404, "not_found", "No such link");
    return c.json({ deleted: 1 });
  }),
);
