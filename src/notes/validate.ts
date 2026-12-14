import { ID_PATTERN } from "../core/crypto";

/** Drive file IDs. */
export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{10,100}$/;
/** Tag IDs: random 22-char IDs, plus the seeded ones such as `tag_urgent_000000000000`. */
export const TAG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Recording keys written by the audio routes: `audio/<randomId>.<ext>`. */
export const AUDIO_KEY_RE = /^audio\/[A-Za-z0-9_-]{10,64}\.[a-z0-9]{1,8}$/;

export const URGENT_TAG_ID = "tag_urgent_000000000000";
export const COLORS = ["red", "orange", "amber", "green", "teal", "blue", "indigo", "purple", "pink", "gray"] as const;
export type Color = (typeof COLORS)[number];

export const MAX_AT = 86_400;
export const MAX_BODY = 5000;
export const MAX_REPLY = 2000;
export const MAX_TAG_NAME = 40;
export const MAX_TAGS_PER_NOTE = 20;
export const MAX_BULK_IDS = 500;
export const MAX_SUMMARY_IDS = 100;
export const OLDER_THAN_DAYS = [30, 60, 90] as const;

/** Thrown by the parsers below; routes turn it into 422 `invalid_input`. */
export class InvalidInput extends Error {}

const fail = (msg: string): never => {
  throw new InvalidInput(msg);
};

export const isNoteId = (v: unknown): v is string => typeof v === "string" && ID_PATTERN.test(v);
export const isVideoId = (v: unknown): v is string => typeof v === "string" && VIDEO_ID_RE.test(v);
export const isTagId = (v: unknown): v is string => typeof v === "string" && TAG_ID_RE.test(v);

export function parseAt(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_AT) fail("at must be a number of seconds (0..86400)");
  return v as number;
}

/** Trimmed text body, 1..5000 chars. */
export function parseBody(v: unknown): string {
  if (typeof v !== "string") fail("body must be a string");
  const s = (v as string).trim();
  if (s.length < 1 || s.length > MAX_BODY) fail(`body must be 1..${MAX_BODY} characters`);
  return s;
}

/** Trimmed reply body, 1..2000 chars. */
export function parseReplyBody(v: unknown): string {
  if (typeof v !== "string") fail("body must be a string");
  const s = (v as string).trim();
  if (s.length < 1 || s.length > MAX_REPLY) fail(`body must be 1..${MAX_REPLY} characters`);
  return s;
}

/** Optional caption for audio notes: null / "" clear it. */
export function parseCaption(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") fail("body must be a string");
  const s = (v as string).trim();
  if (s.length > MAX_BODY) fail(`body must be at most ${MAX_BODY} characters`);
  return s.length ? s : null;
}

export function parseTagIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > MAX_TAGS_PER_NOTE || !v.every(isTagId)) {
    fail(`tagIds must be an array of at most ${MAX_TAGS_PER_NOTE} tag IDs`);
  }
  return [...new Set(v as string[])];
}

export function parseTagName(v: unknown): string {
  if (typeof v !== "string") fail("name must be a string");
  const s = (v as string).trim();
  if (s.length < 1 || s.length > MAX_TAG_NAME) fail(`name must be 1..${MAX_TAG_NAME} characters`);
  return s;
}

export function parseColor(v: unknown): Color {
  if (typeof v !== "string" || !(COLORS as readonly string[]).includes(v)) fail("color must be a palette key");
  return v as Color;
}

export function parseStatus(v: unknown): "open" | "done" {
  if (v !== "open" && v !== "done") fail("status must be open or done");
  return v as "open" | "done";
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** "?, ?, ?" for n bound parameters. */
export const placeholders = (n: number): string => Array(n).fill("?").join(", ");
