/**
 * Repetition metrics (T3): tempo of the three phases and peak angular velocity of the counting joint.
 *
 * Input: the samples of one repetition: (t in ms, counting-joint angle in degrees, NOT smoothed by the engine's
 * live filter), from the frame where the engine started the rep (smoothed angle fell below the Down threshold,
 * 150° by default) to the frame where it ended it (rose above the Standing threshold, 160°). Frames where the joint
 * was not usable are absent, so the timestamps may have gaps.
 *
 * Why unsmoothed input: the live filters are causal. The moving average flattens peaks, and the One-Euro filter
 * (T1) briefly runs faster than the movement when it catches up after a speed change (measured: +13% at the
 * peak of a 1.2 s synthetic squat). After the rep the whole sequence is known, so a centred window is used
 * instead: no lag, no overshoot, and the same numbers whichever live filter is switched on.
 *
 * Definitions (all deterministic; the same samples always give the same numbers):
 * - bottom: the first sample with the smallest angle.
 * - hold window: the longest run of consecutive samples around the bottom whose angle is within holdBandDeg of it.
 * - descent_ms = start of hold − first sample; hold_ms = end of hold − start of hold; ascent_ms = last sample − end
 *   of hold. Each boundary is rounded to whole ms once, so the three add up exactly to the rep's duration.
 * - angular velocity at a sample = least-squares slope of the angle over the samples within ±w of it, in degrees
 *   per second, where w = max(minVelocityWindowMs, velocityWindowFraction × rep duration) — by default ±15% of
 *   the rep, at least ±70 ms. It needs at least 3 samples and no gap longer than maxGapMs inside the window,
 *   otherwise that sample has no velocity (the motion across a gap is unknown).
 * - peak_descent_deg_s: the largest closing speed at samples before the hold; peak_ascent_deg_s: the largest
 *   opening speed at samples after it. Positive magnitudes; null when the phase has fewer than minPairs samples
 *   with a velocity.
 *
 * Why a window proportional to the rep: the peak is the MAXIMUM of a noisy velocity curve, so noise biases it
 * upwards, and a fixed short window is worst on slow reps (more samples, less true speed). Measured on 120 noisy
 * synthetic squats per condition (joint-angle jitter 0.9° / 1.7° / 3.2°, see docs/p0): a fixed ±70 ms window
 * read +16% / +32% / +62% too high on 2.4 s reps and up to +121% on 4 s reps; ±15% of the rep reads at most
 * +0.6% / +2.1% / +4.8% (1.4–3.3% on 1.2 s reps), and is within 1% of the truth on clean data. The spread of a
 * single rep's peak stays 3–18%, so compare averages over sets, not single reps. Compare like with like (same fps).
 * Reproduce: npx vite-node scripts/velocity-noise.ts
 */

export interface AngleSample {
  t: number;
  a: number;
}

export interface MetricsOptions {
  /** angles within this many degrees of the bottom count as the hold (default 5°) */
  holdBandDeg: number;
  /** a velocity window may not contain a gap longer than this (default 200 ms) */
  maxGapMs: number;
  /** half-width of the centred velocity window as a share of the rep duration (default 0.15) */
  velocityWindowFraction: number;
  /** smallest half-width of the velocity window (default 70 ms: 5 samples at 30 fps) */
  minVelocityWindowMs: number;
  /** a phase needs at least this many samples with a velocity for a peak (default 2) */
  minPairs: number;
}

export const METRICS_DEFAULTS: MetricsOptions = { holdBandDeg: 5, maxGapMs: 200, velocityWindowFraction: 0.15, minVelocityWindowMs: 70, minPairs: 2 };

export interface RepMetrics {
  /** definition version: bump when a definition above changes, so stored numbers stay comparable */
  version: 1;
  descent_ms: number | null;
  hold_ms: number | null;
  ascent_ms: number | null;
  peak_descent_deg_s: number | null;
  peak_ascent_deg_s: number | null;
  /** usable samples in the rep, and the longest gap between two of them (ms) */
  samples: number;
  max_gap_ms: number | null;
}

const ms = (x: number) => Math.round(x);
const deg = (x: number) => Math.round(x * 10) / 10;

export function computeRepMetrics(samples: AngleSample[], opts: Partial<MetricsOptions> = {}): RepMetrics {
  const o = { ...METRICS_DEFAULTS, ...opts };
  const s = samples.filter((p) => Number.isFinite(p.t) && Number.isFinite(p.a));
  const empty: RepMetrics = {
    version: 1,
    descent_ms: null,
    hold_ms: null,
    ascent_ms: null,
    peak_descent_deg_s: null,
    peak_ascent_deg_s: null,
    samples: s.length,
    max_gap_ms: null,
  };
  if (s.length < 3) return empty;
  for (let i = 1; i < s.length; i++) if (!(s[i].t > s[i - 1].t)) return empty; // timestamps must increase

  let bottom = 0;
  for (let i = 1; i < s.length; i++) if (s[i].a < s[bottom].a) bottom = i;
  const limit = s[bottom].a + o.holdBandDeg;
  let h0 = bottom;
  let h1 = bottom;
  while (h0 > 0 && s[h0 - 1].a <= limit) h0--;
  while (h1 < s.length - 1 && s[h1 + 1].a <= limit) h1++;

  let maxGap = 0;
  for (let i = 1; i < s.length; i++) maxGap = Math.max(maxGap, s[i].t - s[i - 1].t);
  const half = Math.max(o.minVelocityWindowMs, o.velocityWindowFraction * (s[s.length - 1].t - s[0].t));
  let peakDown: number | null = null;
  let peakUp: number | null = null;
  let pairsDown = 0;
  let pairsUp = 0;
  for (let i = 0; i < s.length; i++) {
    if (i >= h0 && i <= h1) continue; // the hold itself
    const v = slope(s, i, half, o.maxGapMs);
    if (v === null) continue;
    if (i < h0) {
      pairsDown++;
      peakDown = Math.max(peakDown ?? 0, -v);
    } else {
      pairsUp++;
      peakUp = Math.max(peakUp ?? 0, v);
    }
  }
  // boundaries are rounded once, so the three phases always add up to the rounded rep duration
  const b0 = ms(s[h0].t - s[0].t);
  const b1 = ms(s[h1].t - s[0].t);
  const end = ms(s[s.length - 1].t - s[0].t);
  return {
    version: 1,
    descent_ms: b0,
    hold_ms: b1 - b0,
    ascent_ms: end - b1,
    peak_descent_deg_s: pairsDown >= o.minPairs && peakDown !== null ? deg(peakDown) : null,
    peak_ascent_deg_s: pairsUp >= o.minPairs && peakUp !== null ? deg(peakUp) : null,
    samples: s.length,
    max_gap_ms: ms(maxGap),
  };
}

/** Least-squares slope (°/s) of the samples within ±halfMs of sample i; null if < 3 samples or a gap > maxGapMs. */
function slope(s: AngleSample[], i: number, halfMs: number, maxGapMs: number): number | null {
  let lo = i;
  let hi = i;
  while (lo > 0 && s[i].t - s[lo - 1].t <= halfMs) lo--;
  while (hi < s.length - 1 && s[hi + 1].t - s[i].t <= halfMs) hi++;
  if (hi - lo + 1 < 3) return null;
  for (let k = lo + 1; k <= hi; k++) if (s[k].t - s[k - 1].t > maxGapMs) return null;
  let mt = 0;
  let ma = 0;
  for (let k = lo; k <= hi; k++) {
    mt += s[k].t;
    ma += s[k].a;
  }
  const n = hi - lo + 1;
  mt /= n;
  ma /= n;
  let num = 0;
  let den = 0;
  for (let k = lo; k <= hi; k++) {
    num += (s[k].t - mt) * (s[k].a - ma);
    den += (s[k].t - mt) ** 2;
  }
  return den ? (num / den) * 1000 : null;
}
