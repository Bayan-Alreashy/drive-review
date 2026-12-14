import type { Context } from "hono";
import type { AppEnv } from "./core/env";
import { getSetting, SETTING } from "./core/settings";
import { FOLDER_MIME, isVideoMime, listFolderFiles, toVideo } from "./drive/api";
import { getTrustedFile, keepTrusted, TrustChecker } from "./drive/trust";
import { isDriveId } from "./drive/links";
import { previewNote } from "./links/model";
import { instanceLang, type Lang } from "./core/i18n";

/**
 * Link previews (WhatsApp, Telegram, iMessage…). Crawlers get the app shell
 * with the file's name and a frame from the video; people get the plain
 * shell, so opening a link never waits on Drive. Notes never appear here.
 * A link made on the /links page carries ?m=<code>; when that code was made
 * for this very file or folder, its message replaces the default description.
 * The default description and the title suffix use the instance language set in admin.
 */
const BOT_RE =
  /WhatsApp|facebookexternalhit|Facebot|TelegramBot|Twitterbot|Slackbot|Discordbot|LinkedInBot|SkypeUriPreview|Pinterest|redditbot|Applebot|Googlebot|bingbot|vkShare|Viber|Snapchat/i;

export const isPreviewBot = (ua: string | undefined | null) => !!ua && BOT_RE.test(ua);

/** Same as "app.name" in public/js/lang/*.js. */
export const APP_TITLES: Record<Lang, string> = { ar: "مراجعة الفيديو", en: "Video review" };
const REVIEW: Record<Lang, string> = { ar: "مراجعة فيديو", en: "Video review" };

/** og:description when no /links message applies. */
export function previewDescription(lang: Lang, company: string): string {
  return company ? `${REVIEW[lang]} · ${company}` : REVIEW[lang];
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function shell(c: Context<AppEnv>): Promise<Response> {
  const res = await c.env.ASSETS.fetch(new Request(new URL("/", c.req.url)));
  // Asset responses can have read-only headers; copy so the security headers can be added.
  return new Response(res.body, res);
}

async function describeLink(c: Context<AppEnv>, kind: "folder" | "video", id: string) {
  const check = new TrustChecker(c.env); // one trust budget for the item and a folder's listing
  const f = await getTrustedFile(c.env, id, check); // untrusted: throws, and the page gets no preview
  if (kind === "video") {
    if (!isVideoMime(f.mimeType)) return null;
    return { title: f.name, imageVideoId: f.hasThumbnail ? f.id : null };
  }
  if (f.mimeType !== FOLDER_MIME) return null;
  const videos = (await keepTrusted(c.env, f, await listFolderFiles(c.env, f.id), check)).map(toVideo); // newest first
  return { title: f.name, imageVideoId: (videos.find((v) => v.hasThumbnail) ?? null)?.id ?? null };
}

/** The shell for /f/:id and /v/:id: with preview tags for crawlers, untouched for people. */
export async function linkPage(c: Context<AppEnv>, kind: "folder" | "video"): Promise<Response> {
  const id = c.req.param("id") ?? "";
  if (!isPreviewBot(c.req.header("User-Agent")) || !isDriveId(id)) return shell(c);
  let info: { title: string; imageVideoId: string | null } | null = null;
  try {
    info = await describeLink(c, kind, id);
  } catch {
    info = null;
  }
  const page = await shell(c);
  if (!info || !page.ok) return page;

  const code = c.req.query("m");
  const note = await previewNote(c.env, code, id).catch(() => null);
  const company = (await getSetting(c.env, SETTING.companyName)) ?? "";
  const lang = await instanceLang(c.env);
  const description = note ?? previewDescription(lang, company);
  const origin = new URL(c.req.url).origin;
  const pageUrl = new URL(c.req.path, origin);
  if (note) pageUrl.searchParams.set("m", code!);
  const tags: [string, string][] = [
    ["og:title", info.title],
    ["og:description", description],
    ["og:type", "website"],
    ["og:url", pageUrl.toString()],
  ];
  if (info.imageVideoId) tags.push(["og:image", `${origin}/api/videos/${info.imageVideoId}/thumbnail?large=1`]);
  const head = tags.map(([p, v]) => `<meta property="${p}" content="${esc(v)}">`).join("") +
    `<meta name="twitter:card" content="${info.imageVideoId ? "summary_large_image" : "summary"}">`;

  const out = new HTMLRewriter()
    .on('meta[property^="og:"]', { element: (el) => { el.remove(); } })
    .on('meta[name^="twitter:"]', { element: (el) => { el.remove(); } })
    .on("title", { element: (el) => { el.setInnerContent(`${info.title} · ${APP_TITLES[lang]}`); } })
    .on("head", { element: (el) => { el.append(head, { html: true }); } })
    .transform(page);
  const headers = new Headers(out.headers);
  headers.set("Cache-Control", "public, max-age=600");
  return new Response(out.body, { status: 200, headers });
}
