/**
 * How tracking noise biases the T3 peak angular velocity, for different velocity windows (review of PR #2).
 * The same engine samples are scored with the real computeRepMetrics, changing only the window.
 *   npx vite-node scripts/velocity-noise.ts
 */
import { TechniqueEngine } from "../src/engine/engine";
import { SQUAT } from "../src/engine/exercises.fixture";
import { angle } from "../src/engine/geometry";
import { AngleSample, computeRepMetrics, MetricsOptions } from "../src/engine/metrics";
import { addNoise, SyntheticFrame } from "../src/engine/perturb";
import { script } from "../src/engine/synthetic";

const knee = (f: SyntheticFrame) => (angle(f.world[23], f.world[25], f.world[27], true) + angle(f.world[24], f.world[26], f.world[28], true)) / 2;
const WINDOWS: Record<string, Partial<MetricsOptions>> = {
  "fixed ±70 ms": { velocityWindowFraction: 0, minVelocityWindowMs: 70 },
  "±10% of rep": { velocityWindowFraction: 0.1 },
  "±15% of rep (default)": { velocityWindowFraction: 0.15 },
  "±18% of rep": { velocityWindowFraction: 0.18 },
};
const SEEDS = 120;

/** The unsmoothed samples the engine collects for the first rep (same window as the engine's metrics). */
function samples(frames: SyntheticFrame[]): AngleSample[] | null {
  const eng = new TechniqueEngine(SQUAT, { metrics: true });
  for (const f of frames) {
    const r = eng.process({ image: f.image, world: f.world, t: f.t });
    if (r) return frames.filter((x) => x.t >= f.t - r.duration_ms! - 0.01 && x.t <= f.t).map((x) => ({ t: x.t, a: knee(x) }));
  }
  return null;
}

for (const seconds of [1.2, 2.4, 4]) {
  const dense = script("squat", [{ bottom: 85 }], 1000, seconds).map(knee);
  let truth = 0;
  for (let i = 1; i < dense.length; i++) truth = Math.max(truth, Math.abs(dense[i] - dense[i - 1]) * 1000);
  const clean = samples(script("squat", [{ bottom: 85 }], 30, seconds))!;
  console.log(`\nrep ${seconds} s, true peak ${truth.toFixed(1)} °/s; clean: ${Object.entries(WINDOWS).map(([k, o]) => `${k} ${computeRepMetrics(clean, o).peak_descent_deg_s}`).join(", ")}`);
  for (const sigma of [0.005, 0.01, 0.02]) {
    const rest = addNoise(script("squat", [], 30, seconds).slice(0, 30), { seed: 5, imageSigma: 0.004, worldSigma: sigma }).map(knee);
    const m = rest.reduce((a, b) => a + b, 0) / rest.length;
    const angleSd = Math.sqrt(rest.reduce((a, b) => a + (b - m) ** 2, 0) / rest.length);
    const res: Record<string, number[]> = Object.fromEntries(Object.keys(WINDOWS).map((k) => [k, []]));
    for (let seed = 1; seed <= SEEDS; seed++) {
      const s = samples(addNoise(script("squat", [{ bottom: 85 }], 30, seconds), { seed: seed * 7, imageSigma: 0.004, worldSigma: sigma }));
      if (s) for (const [k, o] of Object.entries(WINDOWS)) res[k].push(computeRepMetrics(s, o).peak_descent_deg_s!);
    }
    const cells = Object.entries(res).map(([k, v]) => {
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
      return `${k}: bias ${(((mean - truth) / truth) * 100).toFixed(1)}%, sd ${((sd / truth) * 100).toFixed(1)}%`;
    });
    console.log(`  world jitter ${sigma * 100} cm (joint angle sd ${angleSd.toFixed(2)}°): ${cells.join(" | ")}`);
  }
}
