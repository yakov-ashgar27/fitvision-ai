/**
 * Engine cost per frame, for the P0 performance notes. Runs on the development machine with synthetic frames,
 * so absolute numbers are only indicative of a phone; the ratio between configurations is the useful part.
 *   npx vite-node scripts/bench.ts
 */
import { EngineOptions, TechniqueEngine } from "../src/engine/engine";
import { SQUAT } from "../src/engine/exercises.fixture";
import { addNoise } from "../src/engine/perturb";
import { script } from "../src/engine/synthetic";

const frames = addNoise(script("squat", Array(40).fill({ bottom: 85 })), { seed: 1 });

function perFrameUs(opts: EngineOptions, rounds = 15): number {
  const times: number[] = [];
  for (let k = 0; k < rounds; k++) {
    const eng = new TechniqueEngine(SQUAT, opts);
    const t0 = performance.now();
    for (const f of frames) eng.process({ image: f.image, world: f.world, t: f.t });
    times.push(((performance.now() - t0) * 1000) / frames.length);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]; // median of rounds
}

export const CONFIGS: Record<string, EngineOptions> = {
  "V1 (all flags off)": {},
  "T1 one-euro": { filter: "one-euro" },
  "T2 confidence": { confidence: true },
  "T1 + T2": { filter: "one-euro", confidence: true },
  "T3 metrics": { metrics: true },
  "T1 + T2 + T3": { filter: "one-euro", confidence: true, metrics: true },
};

perFrameUs({}, 5); // warm-up (JIT)
console.log(`${frames.length} frames per round, median of 15 rounds`);
for (const [name, o] of Object.entries(CONFIGS)) console.log(`${name.padEnd(36)} ${perFrameUs(o).toFixed(2)} µs/frame`);

// ---------- T4: landmark clips ----------
import { encodeClip, quantizeFrame } from "../src/offline/clipCodec";
{
  const minute = addNoise(script("squat", Array(22).fill({ bottom: 85 })), { seed: 2, imageSigma: 0.003, worldSigma: 0.008 }).slice(0, 1800);
  const clean = script("squat", Array(22).fill({ bottom: 85 })).slice(0, 1800);
  const t0 = performance.now();
  for (let k = 0; k < 5; k++) for (const f of minute) quantizeFrame(f);
  const qUs = ((performance.now() - t0) * 1000) / (5 * minute.length);
  const q = minute.map(quantizeFrame);
  const t1 = performance.now();
  const raw = await encodeClip(q, { compress: false });
  const gz = await encodeClip(q, { compress: true });
  const encMs = performance.now() - t1;
  const gzClean = await encodeClip(clean.map(quantizeFrame), { compress: true });
  console.log(`T4 quantize while recording           ${qUs.toFixed(2)} µs/frame`);
  console.log(`T4 encode 1 min (raw + gzip)           ${encMs.toFixed(0)} ms, after the set`);
  console.log(`T4 1 min @30 fps: raw ${(raw.bytes.length / 1024).toFixed(0)} KB, gzip ${(gz.bytes.length / 1024).toFixed(0)} KB (jittered), ${(gzClean.bytes.length / 1024).toFixed(0)} KB (clean synthetic)`);
}
