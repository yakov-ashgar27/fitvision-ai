/**
 * LandmarkClip codec (T4): a compact, lossless-after-quantization binary format for the pose landmarks of a set.
 * Only landmark coordinates are stored: no video, no image, no audio.
 *
 * Quantization (per landmark, 7 bytes per block):
 *   image x, y: uint16 over [-0.5, 1.5] (normalized image units; step 3.1e-5, ~0.02 px at 640 px)
 *   image z:    int16 over [-2, 2] (MediaPipe's relative depth; step 6.1e-5)
 *   world x, y, z: int16 in units of 0.1 mm over ±3.2767 m
 *   visibility: uint8, step 1/255
 * Values outside a range are clamped. A landmark with a non-finite coordinate (NaN, ±Infinity), or missing from a
 * shorter array, is stored with visibility 0, so it decodes as "not seen" rather than as a point at 0.
 * A frame has an image block and a world block (33 landmarks each); a missing block is stored as zeros with its
 * presence bit cleared.
 * Timestamps: offset from the first frame in units of 0.1 ms (u32, up to ~119 hours), so timing errors stay
 * below 0.05 ms and do not distort velocities (1 ms rounding would be up to 1.5% of a 33 ms frame interval).
 * (The plan said Float16; fixed-step integers give a better, uniform precision, compress better after delta
 * coding, and need no Float16Array, which many phone browsers do not have.)
 *
 * Layout of the encoded bytes:
 *   header (24 bytes, little-endian): "FVLC", version u8 = 1, flags u8 (bit 1 = payload gzip-compressed),
 *     reserved u16, frame count u32, payload length before compression u32, CRC-32 of that payload u32,
 *     bytes per frame u32
 *   payload: per frame time offset from the first frame (u32, 0.1 ms units), per frame presence (u8: bit 0 image, bit 1
 *     world), then the frame records byte-column by byte-column, each column delta-coded along time (mod 256).
 *     Neighbouring frames are nearly identical, so the deltas are mostly small and compress well.
 *
 * Integrity: the CRC-32 is checked on every decode; any mismatch, truncation or bad header is reported as corrupt
 * and nothing is returned. (CRC-32 detects accidental damage, not deliberate tampering; the data never leaves the
 * device, so that is the relevant threat.)
 */
import type { Lm } from "../engine/geometry";

export const N_LANDMARKS = 33;
const LM_BYTES = 7;
const BLOCK = N_LANDMARKS * LM_BYTES; // 231
export const FRAME_BYTES = 2 * BLOCK; // 462
const HEADER = 24;
const MAGIC = [0x46, 0x56, 0x4c, 0x43]; // "FVLC"
export const CODEC_VERSION = 1;

export interface ClipFrame {
  /** ms; stored relative to the first frame, to 0.1 ms */
  t: number;
  image: Lm[] | null;
  world: Lm[] | null;
}

/** One quantized frame, as the recorder keeps it in memory while the set runs. */
export interface QFrame {
  t: number;
  present: number; // bit 0 image, bit 1 world
  data: Uint8Array; // FRAME_BYTES
}

export class ClipCorruptError extends Error {}

const clamp = (v: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0);
const qu16 = (v: number, lo: number, hi: number) => Math.round(((clamp(v, lo, hi) - lo) / (hi - lo)) * 65535);
const du16 = (q: number, lo: number, hi: number) => lo + (q / 65535) * (hi - lo);
const qi16 = (v: number, scale: number) => Math.round(clamp(v * scale, -32767, 32767));
const qvis = (v: number | undefined) => Math.round(clamp(v ?? 1, 0, 1) * 255);

function putBlock(dv: DataView, off: number, pts: Lm[], world: boolean) {
  for (let i = 0; i < N_LANDMARKS; i++) {
    const p = pts[i];
    const o = off + i * LM_BYTES;
    if (!p) continue; // stays zero: visibility 0, "not seen"
    if (![p.x, p.y, p.z ?? 0].every(Number.isFinite)) continue; // a broken point is "not seen", not a point at 0
    if (world) {
      dv.setInt16(o, qi16(p.x, 10000), true);
      dv.setInt16(o + 2, qi16(p.y, 10000), true);
      dv.setInt16(o + 4, qi16(p.z ?? 0, 10000), true);
    } else {
      dv.setUint16(o, qu16(p.x, -0.5, 1.5), true);
      dv.setUint16(o + 2, qu16(p.y, -0.5, 1.5), true);
      dv.setInt16(o + 4, qi16(p.z ?? 0, 32767 / 2), true);
    }
    dv.setUint8(o + 6, qvis(p.visibility));
  }
}

function getBlock(dv: DataView, off: number, world: boolean): Lm[] {
  const out: Lm[] = [];
  for (let i = 0; i < N_LANDMARKS; i++) {
    const o = off + i * LM_BYTES;
    const visibility = dv.getUint8(o + 6) / 255;
    if (world) out.push({ x: dv.getInt16(o, true) / 10000, y: dv.getInt16(o + 2, true) / 10000, z: dv.getInt16(o + 4, true) / 10000, visibility });
    else out.push({ x: du16(dv.getUint16(o, true), -0.5, 1.5), y: du16(dv.getUint16(o + 2, true), -0.5, 1.5), z: dv.getInt16(o + 4, true) / (32767 / 2), visibility });
  }
  return out;
}

/** Quantizes one pose frame (cheap: called for every frame while recording). */
export function quantizeFrame(f: ClipFrame): QFrame {
  const data = new Uint8Array(FRAME_BYTES);
  const dv = new DataView(data.buffer);
  let present = 0;
  if (f.image && f.image.length) {
    putBlock(dv, 0, f.image, false);
    present |= 1;
  }
  if (f.world && f.world.length) {
    putBlock(dv, BLOCK, f.world, true);
    present |= 2;
  }
  return { t: f.t, present, data };
}

export function dequantizeFrame(q: QFrame): ClipFrame {
  const dv = new DataView(q.data.buffer, q.data.byteOffset, q.data.byteLength);
  return { t: q.t, image: q.present & 1 ? getBlock(dv, 0, false) : null, world: q.present & 2 ? getBlock(dv, BLOCK, true) : null };
}

// ---------- CRC-32 (IEEE 802.3) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- compression (built into browsers; absent → stored uncompressed) ----------
export const canCompress = () => typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined";

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

// ---------- encode / decode ----------
function payload(frames: QFrame[]): Uint8Array {
  const n = frames.length;
  const buf = new Uint8Array(n * 4 + n + n * FRAME_BYTES);
  const dv = new DataView(buf.buffer);
  const t0 = n ? frames[0].t : 0;
  frames.forEach((f, i) => {
    dv.setUint32(i * 4, Math.max(0, Math.min(0xffffffff, Math.round((f.t - t0) * 10))), true);
    buf[n * 4 + i] = f.present;
  });
  let o = n * 5;
  for (let j = 0; j < FRAME_BYTES; j++) {
    let prev = 0;
    for (let i = 0; i < n; i++) {
      const v = frames[i].data[j];
      buf[o++] = (v - prev) & 0xff;
      prev = v;
    }
  }
  return buf;
}

function unpayload(buf: Uint8Array, n: number): QFrame[] {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const frames: QFrame[] = Array.from({ length: n }, (_, i) => ({ t: dv.getUint32(i * 4, true) / 10, present: buf[n * 4 + i], data: new Uint8Array(FRAME_BYTES) }));
  let o = n * 5;
  for (let j = 0; j < FRAME_BYTES; j++) {
    let prev = 0;
    for (let i = 0; i < n; i++) {
      prev = (prev + buf[o++]) & 0xff;
      frames[i].data[j] = prev;
    }
  }
  return frames;
}

export interface Encoded {
  bytes: Uint8Array;
  crc32: number;
  compressed: boolean;
}

export async function encodeClip(frames: QFrame[], opts: { compress?: boolean } = {}): Promise<Encoded> {
  const raw = payload(frames);
  const crc = crc32(raw);
  const compress = (opts.compress ?? true) && canCompress();
  const body = compress ? await pipe(raw, new CompressionStream("gzip")) : raw;
  const bytes = new Uint8Array(HEADER + body.length);
  const dv = new DataView(bytes.buffer);
  MAGIC.forEach((b, i) => (bytes[i] = b));
  bytes[4] = CODEC_VERSION;
  bytes[5] = compress ? 2 : 0;
  dv.setUint32(8, frames.length, true);
  dv.setUint32(12, raw.length, true);
  dv.setUint32(16, crc, true);
  dv.setUint32(20, FRAME_BYTES, true);
  bytes.set(body, HEADER);
  return { bytes, crc32: crc, compressed: compress };
}

/** Decodes and verifies a clip. Throws ClipCorruptError on any inconsistency. */
export async function decodeClip(bytes: Uint8Array): Promise<QFrame[]> {
  if (bytes.length < HEADER || MAGIC.some((b, i) => bytes[i] !== b)) throw new ClipCorruptError("not a landmark clip");
  if (bytes[4] !== CODEC_VERSION) throw new ClipCorruptError(`unsupported clip version ${bytes[4]}`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(8, true);
  const rawLen = dv.getUint32(12, true);
  const crc = dv.getUint32(16, true);
  if (dv.getUint32(20, true) !== FRAME_BYTES || rawLen !== n * (5 + FRAME_BYTES)) throw new ClipCorruptError("inconsistent header");
  const body = bytes.subarray(HEADER);
  let raw: Uint8Array;
  if (bytes[5] & 2) {
    if (!canCompress()) throw new ClipCorruptError("compressed clip, but this browser cannot decompress");
    try {
      raw = await pipe(body, new DecompressionStream("gzip"));
    } catch {
      throw new ClipCorruptError("damaged compressed data");
    }
  } else raw = body;
  if (raw.length !== rawLen || crc32(raw) !== crc) throw new ClipCorruptError("checksum mismatch");
  return unpayload(raw, n);
}
