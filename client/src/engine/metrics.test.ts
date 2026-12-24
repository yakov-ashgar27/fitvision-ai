import { describe, expect, it } from "vitest";
import { CompletedRep, EngineOptions, TechniqueEngine } from "./engine";
import { CURL, SQUAT } from "./exercises.fixture";
import { angle } from "./geometry";
import { AngleSample, computeRepMetrics } from "./metrics";
import { addNoise } from "./perturb";
import { script } from "./synthetic";
import { setPayload } from "../workout";

/** 25 fps: descent 170° → 80° in 1000 ms, hold 280 ms at 80°, ascent back to 170° in 760 ms. */
function trapezoid(): AngleSample[] {
  const out: AngleSample[] = [];
  for (let t = 0; t <= 2040; t += 40) {
    const a = t <= 1000 ? 170 - 0.09 * t : t <= 1280 ? 80 : 80 + (90 * (t - 1280)) / 760;
    out.push({ t, a });
  }
  return out;
}

describe("T3 metrics on a known movement", () => {
  it("measures tempo and peak velocity exactly (hold band 0°)", () => {
    const m = computeRepMetrics(trapezoid(), { holdBandDeg: 0 });
    expect(m).toEqual({
      version: 1,
      descent_ms: 1000,
      hold_ms: 280,
      ascent_ms: 760,
      peak_descent_deg_s: 90,
      peak_ascent_deg_s: 118.4, // 90° / 0.76 s
      samples: 52,
      max_gap_ms: 40,
    });
  });

  it("the default 5° band adds the slow approach to the hold, and the phases still add up", () => {
    const m = computeRepMetrics(trapezoid());
    expect(m.hold_ms).toBe(360); // 280 ms + the 40 ms sample on each side within 5° of the bottom
    expect(m.descent_ms! + m.hold_ms! + m.ascent_ms!).toBe(2040);
  });

  it("is deterministic and does not modify its input", () => {
    const s = trapezoid();
    const copy = JSON.parse(JSON.stringify(s));
    expect(computeRepMetrics(s)).toEqual(computeRepMetrics(s));
    expect(s).toEqual(copy);
  });
});

describe("T3 metrics: missing data", () => {
  it("does not use a velocity across a gap longer than 200 ms, but keeps the tempo", () => {
    // remove 400 ms in the middle of the descent: the jump across the gap must not count as a velocity
    const s = trapezoid().filter((p) => p.t < 300 || p.t > 700);
    const m = computeRepMetrics(s, { holdBandDeg: 0 });
    expect(m.max_gap_ms).toBe(440);
    expect(m.peak_descent_deg_s).toBe(90);
    expect(m.descent_ms).toBe(1000);
  });
  it("gives null velocities when a phase has fewer than 2 usable pairs", () => {
    const s = trapezoid().filter((p) => p.t >= 960); // the descent is almost entirely missing
    const m = computeRepMetrics(s, { holdBandDeg: 0 });
    expect(m.peak_descent_deg_s).toBeNull();
    expect(m.peak_ascent_deg_s).toBe(118.4);
  });
  it("gives only nulls with fewer than 3 samples, non-increasing timestamps, or no samples", () => {
    for (const s of [[], [{ t: 0, a: 170 }, { t: 40, a: 160 }], [{ t: 0, a: 170 }, { t: 0, a: 150 }, { t: 40, a: 160 }]]) {
      const m = computeRepMetrics(s);
      expect([m.descent_ms, m.hold_ms, m.ascent_ms, m.peak_descent_deg_s, m.peak_ascent_deg_s]).toEqual([null, null, null, null, null]);
    }
  });
  it("ignores NaN samples", () => {
    const s = trapezoid();
    s[10] = { t: s[10].t, a: NaN };
    expect(computeRepMetrics(s, { holdBandDeg: 0 }).samples).toBe(51);
  });
});

function engineReps(opts: EngineOptions, repSeconds = 2.4, ex = SQUAT, kind: "squat" | "curl" = "squat", bottom = 85): CompletedRep[] {
  const eng = new TechniqueEngine(ex, { now: () => new Date(0), ...opts });
  const out: CompletedRep[] = [];
  for (const f of script(kind, [{ bottom }, { bottom }], 30, repSeconds)) {
    const r = eng.process({ image: f.image, world: f.world, t: f.t });
    if (r) out.push(r);
  }
  return out;
}

describe("T3 metrics from the engine (flag repMetrics)", () => {
  it("are absent with the flag off", () => {
    expect(engineReps({}).every((r) => r.metrics === undefined)).toBe(true);
  });

  it("match the synthetic squat: phases add up to the rep, peak speed close to the unfiltered peak", () => {
    // reference: the largest frame-to-frame speed of the unfiltered knee angle (computed as the engine does)
    const frames = script("squat", [{ bottom: 85 }, { bottom: 85 }], 30, 2.4);
    const raw = frames.map((f) => ({ t: f.t, a: (angle(f.world[23], f.world[25], f.world[27], true) + angle(f.world[24], f.world[26], f.world[28], true)) / 2 }));
    let rawPeak = 0;
    for (let i = 1; i < raw.length; i++) rawPeak = Math.max(rawPeak, (Math.abs(raw[i].a - raw[i - 1].a) / (raw[i].t - raw[i - 1].t)) * 1000);
    expect(rawPeak).toBeGreaterThan(100);
    for (const filter of ["moving-average", "one-euro"] as const) {
      const [r] = engineReps({ metrics: true, filter });
      const m = r.metrics!;
      expect(m.descent_ms! + m.hold_ms! + m.ascent_ms!).toBe(r.duration_ms);
      // a centred least-squares slope cannot run ahead of the movement; it only averages the peak a little
      for (const v of [m.peak_descent_deg_s!, m.peak_ascent_deg_s!]) {
        expect(v).toBeLessThanOrEqual(rawPeak + 0.05);
        expect(v).toBeGreaterThan(0.9 * rawPeak);
      }
      expect(m.max_gap_ms).toBe(33);
    }
  });

  it("peak velocity does not depend on the live filter (it is computed afterwards with a centred window)", () => {
    for (const seconds of [1.2, 2.4, 4]) {
      const ma = engineReps({ metrics: true, filter: "moving-average" }, seconds)[0].metrics!;
      const eu = engineReps({ metrics: true, filter: "one-euro" }, seconds)[0].metrics!;
      // the window scales with the rep duration, which depends slightly on where the live filter puts the rep's
      // start and end, so the two agree to within 1.5% rather than exactly
      expect(Math.abs(ma.peak_descent_deg_s! - eu.peak_descent_deg_s!)).toBeLessThanOrEqual(0.015 * ma.peak_descent_deg_s!);
      expect(Math.abs(ma.peak_ascent_deg_s! - eu.peak_ascent_deg_s!)).toBeLessThanOrEqual(0.015 * ma.peak_ascent_deg_s!);
    }
  });

  it("are robust to tracking noise: mean bias of the peak under 6%, also on slow reps (40 noisy reps per case)", () => {
    // reference: the true peak speed of the clean synthetic angle, sampled at 1000 fps
    for (const seconds of [2.4, 4]) {
      const dense = script("squat", [{ bottom: 85 }], 1000, seconds).map((f) => (angle(f.world[23], f.world[25], f.world[27], true) + angle(f.world[24], f.world[26], f.world[28], true)) / 2);
      let truth = 0;
      for (let i = 1; i < dense.length; i++) truth = Math.max(truth, Math.abs(dense[i] - dense[i - 1]) * 1000);
      const peaks: number[] = [];
      for (let seed = 1; seed <= 40; seed++) {
        const eng = new TechniqueEngine(SQUAT, { metrics: true });
        for (const f of addNoise(script("squat", [{ bottom: 85 }], 30, seconds), { seed, imageSigma: 0.004, worldSigma: 0.01 })) {
          const r = eng.process({ image: f.image, world: f.world, t: f.t });
          if (r) peaks.push(r.metrics!.peak_descent_deg_s!);
        }
      }
      const mean = peaks.reduce((a, b) => a + b, 0) / peaks.length;
      expect(peaks.length).toBe(40);
      expect(Math.abs(mean - truth) / truth).toBeLessThan(0.06);
    }
  });

  it("scale with the speed of the movement: a rep twice as slow takes about twice as long and is about half as fast", () => {
    const fast = engineReps({ metrics: true, filter: "one-euro" }, 1.6)[0].metrics!;
    const slow = engineReps({ metrics: true, filter: "one-euro" }, 3.2)[0].metrics!;
    expect(slow.descent_ms! / fast.descent_ms!).toBeGreaterThan(1.8);
    expect(slow.descent_ms! / fast.descent_ms!).toBeLessThan(2.2);
    expect(fast.peak_descent_deg_s! / slow.peak_descent_deg_s!).toBeGreaterThan(1.8);
    expect(fast.peak_descent_deg_s! / slow.peak_descent_deg_s!).toBeLessThan(2.2);
  });

  it("are identical on repeated runs", () => {
    expect(engineReps({ metrics: true })).toEqual(engineReps({ metrics: true }));
  });

  it("work for a side-view exercise", () => {
    const [r] = engineReps({ metrics: true }, 2.4, CURL, "curl", 40);
    expect(r.metrics!.peak_descent_deg_s).toBeGreaterThan(0);
  });

  it("are kept with the set on the device, aligned with the scores, and never in the uploaded reps", () => {
    const reps = engineReps({ metrics: true });
    const p = setPayload(reps);
    expect(p.metrics).toEqual(reps.map((r) => r.metrics));
    expect(p.reps.every((r) => !("metrics" in r))).toBe(true);
  });
});
