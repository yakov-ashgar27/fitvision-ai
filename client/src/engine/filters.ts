/**
 * Signal filters for joint-angle streams (T1).
 *
 * The engine has always smoothed angles with a 5-frame moving average. That removes jitter, but at 30 fps it
 * delays every change by about two frames (~67 ms) whether the body is still or moving fast.
 * The One-Euro filter (Casiez, Roussel & Vogel, CHI 2012) adapts instead: a low cutoff when the angle is
 * nearly constant (strong smoothing of jitter), a higher cutoff when it changes quickly (little lag).
 *
 * Units: input in degrees, timestamps in milliseconds; cutoffs in Hz; beta in 1 / (degree per second)·Hz,
 * i.e. cutoff = minCutoff + beta · |d angle / dt| with the derivative in deg/s.
 */

export interface Smoother {
  /** Feeds one sample taken at time t (ms) and returns the filtered value. */
  push(x: number, t: number): number;
  reset(): void;
}

export interface OneEuroParams {
  /** cutoff (Hz) when the signal is still; lower = smoother at rest, more lag */
  minCutoff: number;
  /** how fast the cutoff rises with speed; higher = less lag while moving, more jitter */
  beta: number;
  /** cutoff (Hz) used to smooth the derivative itself */
  dCutoff: number;
  /** a gap longer than this (ms) restarts the filter instead of bridging it */
  resetAfterMs: number;
}

/**
 * Tuned on the synthetic rep curves, for angles in degrees at 30 fps (see filters.test.ts):
 *  - beta 0.007 (the value in the plan, taken from examples where the signal is in pixels) gives ~65 ms of lag at
 *    the 150° threshold of a 2.4 s squat, no better than the moving average and above the 50 ms target;
 *  - beta 0.03 gives ~31 ms (2.4 s rep) to ~46 ms (6 s rep), with the same jitter at rest as the moving average.
 */
export const ONE_EURO_DEFAULTS: OneEuroParams = { minCutoff: 1.0, beta: 0.03, dCutoff: 1.0, resetAfterMs: 500 };

function alpha(cutoffHz: number, dtS: number): number {
  const tau = 1 / (2 * Math.PI * cutoffHz);
  return 1 / (1 + tau / dtS);
}

export class OneEuroFilter implements Smoother {
  private readonly p: OneEuroParams;
  private x: number | null = null;
  private dx = 0;
  private t = 0;

  constructor(params: Partial<OneEuroParams> = {}) {
    this.p = { ...ONE_EURO_DEFAULTS, ...params };
    if (!(this.p.minCutoff > 0) || !(this.p.dCutoff > 0) || !(this.p.beta >= 0)) throw new Error("invalid One-Euro parameters");
  }

  push(x: number, t: number): number {
    // a missing sample changes nothing: return the last estimate (or NaN before the first sample)
    if (!Number.isFinite(x) || !Number.isFinite(t)) return this.x ?? NaN;
    if (this.x === null || t - this.t > this.p.resetAfterMs) {
      this.x = x;
      this.dx = 0;
      this.t = t;
      return x;
    }
    const dtS = (t - this.t) / 1000;
    // duplicate or out-of-order timestamps carry no timing information: keep the estimate
    if (dtS <= 0) return this.x;
    const rawDx = (x - this.x) / dtS;
    this.dx += alpha(this.p.dCutoff, dtS) * (rawDx - this.dx);
    const cutoff = this.p.minCutoff + this.p.beta * Math.abs(this.dx);
    this.x += alpha(cutoff, dtS) * (x - this.x);
    this.t = t;
    return this.x;
  }

  reset(): void {
    this.x = null;
    this.dx = 0;
    this.t = 0;
  }
}
