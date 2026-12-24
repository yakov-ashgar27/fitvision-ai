/**
 * Deterministic perturbations of synthetic landmark streams, for tests and the offline evaluation runner.
 * Real MediaPipe output jitters and loses visibility; clean synthetic curves do neither. Everything here is
 * seeded, so the same seed always produces the same frames (no Math.random).
 */
import type { Lm } from "./geometry";

export interface SyntheticFrame {
  t: number;
  image: Lm[];
  world: Lm[];
}

/** mulberry32: small, fast, deterministic 32-bit PRNG. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal sample (Box–Muller) from a uniform source. */
export function gauss(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export interface NoiseOptions {
  seed: number;
  /** standard deviation of image x/y jitter, in normalized image units (MediaPipe-like: ~0.002–0.005) */
  imageSigma?: number;
  /** standard deviation of world jitter, in metres */
  worldSigma?: number;
}

/** Adds independent Gaussian jitter to every landmark of every frame. Visibility is not changed. */
export function addNoise(frames: SyntheticFrame[], o: NoiseOptions): SyntheticFrame[] {
  const rand = prng(o.seed);
  const si = o.imageSigma ?? 0.004;
  const sw = o.worldSigma ?? 0.01;
  const jitter = (p: Lm, s: number): Lm => ({
    x: p.x + s * gauss(rand),
    y: p.y + s * gauss(rand),
    z: (p.z ?? 0) + s * gauss(rand),
    visibility: p.visibility,
  });
  return frames.map((f) => ({ t: f.t, image: f.image.map((p) => jitter(p, si)), world: f.world.map((p) => jitter(p, sw)) }));
}

export interface DropoutOptions {
  seed: number;
  /** landmark indices whose visibility is lowered */
  landmarks: number[];
  /** probability that a frame is affected */
  rate: number;
  /** visibility assigned to the affected landmarks */
  visibility: number;
  /** only frames with t in [from, to) are affected (ms); default: all */
  from?: number;
  to?: number;
}

/** Lowers the visibility of some landmarks on a random subset of frames (occlusion / poor light). */
export function dropVisibility(frames: SyntheticFrame[], o: DropoutOptions): SyntheticFrame[] {
  const rand = prng(o.seed);
  return frames.map((f) => {
    const hit = rand() < o.rate && f.t >= (o.from ?? -Infinity) && f.t < (o.to ?? Infinity);
    if (!hit) return f;
    const image = f.image.map((p, i) => (o.landmarks.includes(i) ? { ...p, visibility: o.visibility } : p));
    return { t: f.t, image, world: f.world };
  });
}
