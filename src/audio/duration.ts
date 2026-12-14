/**
 * Cheap server-side duration checks for uploaded recordings.
 *
 * Only container headers (first 64 KB) and the tail (last 64 KB) are read, so
 * CPU stays far below the free-plan 10 ms budget. The result is a sanity
 * check against the client's X-Audio-Duration, not a decoder: a hand-crafted
 * file can still hold more audio than its metadata says.
 */
import type { AudioMime } from "./format";

const WINDOW = 64 * 1024;

/** Bits per second below which a declared duration is not believable. */
export const MIN_BITRATE = 12_000;
/** MP3 is not parsed; its lowest common bitrate is higher. */
export const MIN_BITRATE_MP3 = 16_000;

/**
 * Real duration in seconds read from the container, or null when the
 * container does not say (or the bytes do not parse).
 */
export function probeDuration(mime: AudioMime, b: Uint8Array): number | null {
  try {
    switch (mime) {
      case "audio/webm":
        return webmDuration(b);
      case "audio/mp4":
        return mp4Duration(b);
      case "audio/ogg":
        return oggDuration(b);
      case "audio/mpeg":
        return null;
    }
  } catch {
    return null;
  }
}

export type DurationVerdict = { ok: true; duration: number } | { ok: false; code: "too_long" | "invalid_input"; message: string };

/**
 * Checks the declared duration against the file. Refuses when the container's
 * own duration is more than 2 s longer than declared or over the 3-minute cap
 * (1 s grace for the recorder's last frame), and, when the container has no
 * duration, when the implied bitrate is too low to be real.
 * On success returns the duration to store (the larger of the two).
 */
export function checkDuration(mime: AudioMime, bytes: Uint8Array, declared: number, maxSeconds: number): DurationVerdict {
  const real = probeDuration(mime, bytes);
  if (real !== null && Number.isFinite(real) && real >= 0) {
    if (real > declared + 2 || real > maxSeconds + 1) {
      return { ok: false, code: "too_long", message: "Audio is longer than declared or than 3 minutes" };
    }
    return { ok: true, duration: Math.min(maxSeconds, Math.round(Math.max(declared, real) * 100) / 100) };
  }
  const floor = mime === "audio/mpeg" ? MIN_BITRATE_MP3 : MIN_BITRATE;
  if ((bytes.byteLength * 8) / declared < floor) {
    return { ok: false, code: "invalid_input", message: "Declared duration does not match the file size" };
  }
  return { ok: true, duration: declared };
}

// ------------------------------------------------------------------ WebM

const EBML_ID = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMECODE_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const CLUSTER = 0x1f43b675;
const TIMECODE = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;

type Vint = { value: number; len: number; unknown: boolean };

/** EBML element ID (marker bits kept). */
function readId(b: Uint8Array, p: number, end: number): Vint | null {
  if (p >= end) return null;
  const first = b[p]!;
  let len = 1;
  while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 4 || p + len > end) return null;
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + b[p + i]!;
  return { value: v, len, unknown: false };
}

/** EBML data size (marker bit removed); all ones means "unknown". */
function readSize(b: Uint8Array, p: number, end: number): Vint | null {
  if (p >= end) return null;
  const first = b[p]!;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || p + len > end) return null;
  let v = first & (0xff >> len);
  let allOnes = v === 0xff >> len;
  for (let i = 1; i < len; i++) {
    const x = b[p + i]!;
    if (x !== 0xff) allOnes = false;
    v = v * 256 + x;
  }
  return { value: v, len, unknown: allOnes };
}

function readUint(b: Uint8Array, p: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[p + i]!;
  return v;
}

function readFloat(b: Uint8Array, p: number, n: number): number | null {
  const dv = new DataView(b.buffer, b.byteOffset + p, n);
  if (n === 4) return dv.getFloat32(0);
  if (n === 8) return dv.getFloat64(0);
  return null;
}

function webmDuration(b: Uint8Array): number | null {
  const headEnd = Math.min(b.length, WINDOW);
  let p = 0;
  const id0 = readId(b, p, headEnd);
  if (!id0 || id0.value !== EBML_ID) return null;
  const s0 = readSize(b, p + id0.len, headEnd);
  if (!s0 || s0.unknown) return null;
  p += id0.len + s0.len + s0.value;

  const seg = readId(b, p, headEnd);
  if (!seg || seg.value !== SEGMENT) return null;
  const segSize = readSize(b, p + seg.len, headEnd);
  if (!segSize) return null;
  p += seg.len + segSize.len;

  let scale = 1_000_000; // ns per timecode unit (the default)
  let declared: number | null = null;
  // Segment children in the head window, up to the first Cluster.
  while (p < headEnd) {
    const id = readId(b, p, headEnd);
    if (!id) break;
    const sz = readSize(b, p + id.len, headEnd);
    if (!sz) break;
    const data = p + id.len + sz.len;
    if (id.value === CLUSTER) break;
    if (sz.unknown) break;
    if (id.value === INFO) {
      const end = Math.min(data + sz.value, headEnd);
      let q = data;
      let rawDur: number | null = null;
      while (q < end) {
        const cid = readId(b, q, end);
        if (!cid) break;
        const cs = readSize(b, q + cid.len, end);
        if (!cs || cs.unknown) break;
        const cd = q + cid.len + cs.len;
        if (cd + cs.value > end) break;
        if (cid.value === TIMECODE_SCALE && cs.value >= 1 && cs.value <= 8) scale = readUint(b, cd, cs.value) || scale;
        if (cid.value === DURATION) rawDur = readFloat(b, cd, cs.value);
        q = cd + cs.value;
      }
      if (rawDur !== null && Number.isFinite(rawDur) && rawDur > 0) declared = (rawDur * scale) / 1e9;
    }
    p = data + sz.value;
  }

  const fromClusters = lastClusterTime(b, scale);
  if (declared === null) return fromClusters;
  return fromClusters === null ? declared : Math.max(declared, fromClusters);
}

/**
 * Time of the last block in the file, from the last Cluster found in the
 * final 64 KB (MediaRecorder WebM usually has no Duration element, but every
 * Cluster starts with its Timecode). Null when none parses.
 */
function lastClusterTime(b: Uint8Array, scale: number): number | null {
  const end = b.length;
  const start = Math.max(0, end - WINDOW);
  for (let p = end - 4; p >= start; p--) {
    if (b[p] !== 0x1f || b[p + 1] !== 0x43 || b[p + 2] !== 0xb6 || b[p + 3] !== 0x75) continue;
    const t = parseCluster(b, p + 4, end);
    if (t !== null) return (t * scale) / 1e9;
  }
  return null;
}

function parseCluster(b: Uint8Array, p: number, fileEnd: number): number | null {
  const size = readSize(b, p, fileEnd);
  if (!size) return null;
  let q = p + size.len;
  const end = size.unknown ? fileEnd : Math.min(fileEnd, q + size.value);
  const tid = readId(b, q, end);
  if (!tid || tid.value !== TIMECODE) return null;
  const ts = readSize(b, q + tid.len, end);
  if (!ts || ts.unknown || ts.value < 1 || ts.value > 8) return null;
  const td = q + tid.len + ts.len;
  if (td + ts.value > end) return null;
  const clusterTime = readUint(b, td, ts.value);
  q = td + ts.value;
  let maxRel = 0;
  while (q < end) {
    const id = readId(b, q, end);
    if (!id) break;
    const sz = readSize(b, q + id.len, end);
    if (!sz || sz.unknown) break;
    const data = q + id.len + sz.len;
    if (id.value === SIMPLE_BLOCK) {
      maxRel = Math.max(maxRel, blockTime(b, data, end));
    } else if (id.value === BLOCK_GROUP) {
      const gEnd = Math.min(end, data + sz.value);
      let g = data;
      while (g < gEnd) {
        const gid = readId(b, g, gEnd);
        if (!gid) break;
        const gs = readSize(b, g + gid.len, gEnd);
        if (!gs || gs.unknown) break;
        if (gid.value === BLOCK) maxRel = Math.max(maxRel, blockTime(b, g + gid.len + gs.len, gEnd));
        g += gid.len + gs.len + gs.value;
      }
    } else if (id.value === CLUSTER) {
      break;
    }
    q = data + sz.value;
  }
  return clusterTime + maxRel;
}

/** Relative timecode (int16) of a (Simple)Block, after its track number. */
function blockTime(b: Uint8Array, p: number, end: number): number {
  const track = readSize(b, p, end);
  if (!track) return 0;
  const q = p + track.len;
  if (q + 2 > end) return 0;
  const rel = (b[q]! << 8) | b[q + 1]!;
  return rel & 0x8000 ? rel - 0x10000 : rel;
}

// ------------------------------------------------------------------ MP4

function u32(b: Uint8Array, p: number): number {
  return ((b[p]! << 24) >>> 0) + (b[p + 1]! << 16) + (b[p + 2]! << 8) + b[p + 3]!;
}

function u64(b: Uint8Array, p: number): number {
  return u32(b, p) * 0x1_0000_0000 + u32(b, p + 4);
}

function boxType(b: Uint8Array, p: number): string {
  return String.fromCharCode(b[p]!, b[p + 1]!, b[p + 2]!, b[p + 3]!);
}

type Box = { type: string; data: number; end: number };

/** Iterates boxes in [start, end); stops at the first malformed header. */
function* boxes(b: Uint8Array, start: number, end: number, maxBoxes = 10_000): Generator<Box> {
  let p = start;
  for (let n = 0; n < maxBoxes && p + 8 <= end; n++) {
    let size = u32(b, p);
    const type = boxType(b, p + 4);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = u64(b, p + 8);
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header) return;
    const boxEnd = Math.min(end, p + size);
    yield { type, data: p + header, end: boxEnd };
    p += size;
  }
}

function mp4Duration(b: Uint8Array): number | null {
  for (const top of boxes(b, 0, b.length)) {
    if (top.type !== "moov") continue;
    let timescale = 0;
    let duration = 0;
    let fragment = 0;
    for (const box of boxes(b, top.data, top.end, 256)) {
      if (box.type === "mvhd" && box.data + 4 <= box.end) {
        const v = b[box.data];
        if (v === 1 && box.data + 32 <= box.end) {
          timescale = u32(b, box.data + 20);
          duration = u64(b, box.data + 24);
          if (duration === 0xffff_ffff_ffff_ffff) duration = 0;
        } else if (v === 0 && box.data + 20 <= box.end) {
          timescale = u32(b, box.data + 12);
          duration = u32(b, box.data + 16);
          if (duration === 0xffff_ffff) duration = 0;
        }
      } else if (box.type === "mvex") {
        for (const sub of boxes(b, box.data, box.end, 64)) {
          if (sub.type !== "mehd" || sub.data + 8 > sub.end) continue;
          fragment = b[sub.data] === 1 && sub.data + 12 <= sub.end ? u64(b, sub.data + 4) : u32(b, sub.data + 4);
        }
      }
    }
    if (!timescale) return null;
    const units = duration || fragment;
    return units ? units / timescale : null;
  }
  return null;
}

// ------------------------------------------------------------------ Ogg

function isPage(b: Uint8Array, p: number): boolean {
  return b[p] === 0x4f && b[p + 1] === 0x67 && b[p + 2] === 0x67 && b[p + 3] === 0x53 && b[p + 4] === 0;
}

function u32le(b: Uint8Array, p: number): number {
  return (b[p]! | (b[p + 1]! << 8) | (b[p + 2]! << 16) | (b[p + 3]! << 24)) >>> 0;
}

function oggDuration(b: Uint8Array): number | null {
  if (b.length < 28 || !isPage(b, 0)) return null;
  const serial = u32le(b, 14);
  const nseg = b[26]!;
  const pkt = 27 + nseg;
  if (pkt + 19 > b.length) return null;
  let rate: number;
  let preSkip = 0;
  const magic = String.fromCharCode(...b.subarray(pkt, pkt + 8));
  if (magic === "OpusHead") {
    rate = 48_000; // Opus granule positions always count 48 kHz samples
    preSkip = b[pkt + 10]! | (b[pkt + 11]! << 8);
  } else if (b[pkt] === 0x01 && magic.slice(1, 7) === "vorbis") {
    rate = u32le(b, pkt + 12);
    if (!rate) return null;
  } else {
    return null;
  }
  const start = Math.max(0, b.length - WINDOW);
  for (let p = b.length - 27; p >= start; p--) {
    if (!isPage(b, p) || u32le(b, p + 14) !== serial) continue;
    const lo = u32le(b, p + 6);
    const hi = u32le(b, p + 10);
    if (lo === 0xffff_ffff && hi === 0xffff_ffff) continue; // no packet ends on this page
    const granule = hi * 0x1_0000_0000 + lo;
    return Math.max(0, granule - preSkip) / rate;
  }
  return null;
}
