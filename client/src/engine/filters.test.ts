import { describe, expect, it } from "vitest";
import type { Exercise } from "../api/types";
import { TechniqueEngine } from "./engine";
import { CURL, LUNGE, PRESS, SQUAT } from "./exercises.fixture";
import { OneEuroFilter, Smoother } from "./filters";
import { angle, MovingAverage } from "./geometry";
import { addNoise, gauss, prng } from "./perturb";
import { Kind, RepScript, script } from "./synthetic";

const DT = 1000 / 30;

/** One rep of the synthetic cosine curve 170° → 85° → 170°, repeated, sampled at 30 fps. */
function curve(repMs: number, reps = 2, noise = 0, seed = 1): [number, number][] {
  const r = prng(seed);
  const n = Math.round((repMs * reps) / DT);
  return Array.from({ length: n }, (_, i) => {
    const t = i * DT;
    const frac = (1 - Math.cos((2 * Math.PI * (t % repMs)) / repMs)) / 2;
    return [t, 170 - 85 * frac + noise * gauss(r)];
  });
}

const run = (f: Smoother, s: [number, number][]) => s.map(([t, a]) => [t, f.push(a, t)] as [number, number]);

/** Sub-frame time at which a series first crosses `th` (downward or upward), by linear interpolation. */
function crossing(s: [number, number][], th: number, down: boolean, after = -Infinity): number {
  for (let i = 1; i < s.length; i++) {
    const [t0, a0] = s[i - 1];
    const [t1, a1] = s[i];
    if (t0 < after) continue;
    if (down ? a0 >= th && a1 < th : a0 <= th && a1 > th) return t0 + ((t1 - t0) * (a0 - th)) / (a0 - a1);
  }
  return NaN;
}

const sd = (v: number[]) => {
  const m = v.reduce((s, x) => s + x, 0) / v.length;
  return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length);
};

describe("One-Euro filter: noise reduction", () => {
  it("removes most jitter while the joint is still, at least as well as the 5-frame moving average", () => {
    const r = prng(99);
    const noisy = Array.from({ length: 300 }, (_, i) => [i * DT, 170 + 3 * gauss(r)] as [number, number]);
    const rawSd = sd(noisy.slice(30).map((x) => x[1]));
    const euroSd = sd(run(new OneEuroFilter(), noisy).slice(30).map((x) => x[1]));
    const maSd = sd(run(new MovingAverage(5), noisy).slice(30).map((x) => x[1]));
    expect(euroSd).toBeLessThan(0.5 * rawSd);
    expect(euroSd).toBeLessThanOrEqual(maSd * 1.05);
  });

  it("keeps a constant signal exactly constant", () => {
    const f = new OneEuroFilter();
    for (let i = 0; i < 100; i++) expect(f.push(123.4, i * DT)).toBe(123.4);
  });
});

describe("One-Euro filter: responsiveness and the < 50 ms latency target", () => {
  for (const repMs of [1200, 2400, 4000, 6000])
    it(`adds less than 50 ms of delay at the Down (150°) and Standing (160°) thresholds, ${repMs} ms reps`, () => {
      const clean = curve(repMs);
      const out = run(new OneEuroFilter(), clean);
      const down = crossing(out, 150, true) - crossing(clean, 150, true);
      const up = crossing(out, 160, false, repMs / 2) - crossing(clean, 160, false, repMs / 2);
      expect(down).toBeGreaterThanOrEqual(0);
      expect(down).toBeLessThan(50);
      expect(up).toBeLessThan(50);
    });

  it("is faster than the moving average it replaces (documents the V1 baseline of ~65 ms)", () => {
    const clean = curve(2400);
    const euro = crossing(run(new OneEuroFilter(), clean), 150, true) - crossing(clean, 150, true);
    const ma = crossing(run(new MovingAverage(5), clean), 150, true) - crossing(clean, 150, true);
    expect(ma).toBeGreaterThan(60);
    expect(euro).toBeLessThan(ma / 1.8);
  });

  it("follows a sudden 80° step to within 5° in 150 ms", () => {
    const f = new OneEuroFilter();
    for (let i = 0; i < 30; i++) f.push(170, i * DT);
    let t = 30 * DT;
    const start = t;
    let v = 170;
    while (Math.abs(v - 90) > 5 && t - start < 1000) v = f.push(90, (t += DT));
    expect(t - start).toBeLessThanOrEqual(150);
  });
});

describe("One-Euro filter: edge cases", () => {
  it("passes the first sample through", () => {
    expect(new OneEuroFilter().push(97, 5000)).toBe(97);
  });
  it("ignores a missing sample (NaN) without corrupting its state", () => {
    const f = new OneEuroFilter();
    expect(Number.isNaN(f.push(NaN, 0))).toBe(true); // nothing seen yet
    f.push(170, 0);
    const before = f.push(169, DT);
    expect(f.push(NaN, 2 * DT)).toBe(before);
    expect(f.push(Infinity, 3 * DT)).toBe(before);
    expect(Number.isFinite(f.push(168, 4 * DT))).toBe(true);
  });
  it("keeps the estimate on a duplicate or out-of-order timestamp", () => {
    const f = new OneEuroFilter();
    f.push(170, 0);
    const v = f.push(160, DT);
    expect(f.push(10, DT)).toBe(v);
    expect(f.push(10, 0)).toBe(v);
  });
  it("restarts instead of bridging a gap longer than 500 ms", () => {
    const f = new OneEuroFilter();
    for (let i = 0; i < 10; i++) f.push(170, i * DT);
    expect(f.push(95, 10 * DT + 600)).toBe(95);
  });
  it("reset() forgets everything", () => {
    const f = new OneEuroFilter();
    f.push(170, 0);
    f.push(100, DT);
    f.reset();
    expect(f.push(42, 0)).toBe(42);
  });
  it("rejects invalid parameters", () => {
    expect(() => new OneEuroFilter({ minCutoff: 0 })).toThrow();
    expect(() => new OneEuroFilter({ beta: -1 })).toThrow();
    expect(() => new OneEuroFilter({ dCutoff: NaN })).toThrow();
  });
});

/** Raw (unfiltered) knee angle of the synthetic squat, computed exactly as the engine does for the primary rule. */
function rawKnee(f: { world: { x: number; y: number; z?: number }[] }): number {
  const l = angle(f.world[23], f.world[25], f.world[27], true);
  const r = angle(f.world[24], f.world[26], f.world[28], true);
  return (l + r) / 2;
}

describe("engine with filter: one-euro (flag oneEuroFilter)", () => {
  it("enters Down no more than one frame (< 50 ms) after the unfiltered angle crosses 150°", () => {
    const frames = script("squat", [{ bottom: 85 }, { bottom: 85 }]);
    const eng = new TechniqueEngine(SQUAT, { filter: "one-euro" });
    let detected = NaN;
    for (const f of frames) {
      eng.process({ image: f.image, world: f.world, t: f.t });
      if (eng.state.phase === "Down" && Number.isNaN(detected)) detected = f.t;
    }
    const rawDown = frames.find((f) => rawKnee(f) < 150)!.t; // first frame whose raw angle is below the threshold
    expect(detected - rawDown).toBeGreaterThanOrEqual(0);
    expect(detected - rawDown).toBeLessThan(50);
  });

  const CASES: [string, Exercise, Kind, RepScript[]][] = [
    ["squat", SQUAT, "squat", [{ bottom: 85 }, { bottom: 118 }, { bottom: 85, valgus: true }, { bottom: 85 }]],
    ["lunge", LUNGE, "lunge", [{ bottom: 90 }, { bottom: 70 }, { bottom: 90 }]],
    ["curl", CURL, "curl", [{ bottom: 40 }, { bottom: 40, elbowFlare: true }]],
    ["press", PRESS, "press", [{ bottom: 90 }, { bottom: 115 }, { bottom: 90 }]],
  ];
  for (const [name, ex, kind, reps] of CASES)
    for (const noisy of [false, true])
      it(`${name}${noisy ? " (noisy)" : ""}: same reps, validity and errors as the moving average`, () => {
        let frames = script(kind, reps);
        if (noisy) frames = addNoise(frames, { seed: 7 });
        const out = (filter: "moving-average" | "one-euro") => {
          const eng = new TechniqueEngine(ex, { filter, now: () => new Date(0) });
          return frames
            .map((f) => eng.process({ image: f.image, world: f.world, t: f.t }))
            .filter((r) => r !== null)
            // With noise, the synthetic press ends its rise right at the 160° limit of its Low "straighten the
            // arms" rule, so that one rule flips between seeds under either filter; noisy runs compare what
            // decides counting and validity, clean runs compare every violated rule too.
            .map((r) => ({ valid: r.is_valid, depth: r.reached_depth, rules: noisy ? [] : r.violated.map((v) => v.rule_id).sort() }));
        };
        expect(out("one-euro")).toEqual(out("moving-average"));
      });
});
