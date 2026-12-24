/**
 * Backward-compatibility guard: with every new option left at its default (all feature flags off), the engine
 * must produce exactly the repetitions it produced at commit 93a808f, before the P0 work started.
 * The golden file was generated from that commit's engine; regenerate it only on purpose:
 *   UPDATE_GOLDEN=1 npx vitest run src/engine/golden.test.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { Exercise } from "../api/types";
import { CompletedRep, TechniqueEngine } from "./engine";
import { CURL, LUNGE, PRESS, SQUAT } from "./exercises.fixture";
import { addNoise, dropVisibility, SyntheticFrame } from "./perturb";
import { Kind, RepScript, script } from "./synthetic";

const FILE = resolve(__dirname, "__golden__/engine-v1.json");

interface Scenario {
  name: string;
  ex: Exercise;
  kind: Kind;
  reps: RepScript[];
  noise?: number; // seed
  dropout?: number; // seed
}

const SCENARIOS: Scenario[] = [
  { name: "squat clean", ex: SQUAT, kind: "squat", reps: [{ bottom: 85 }, { bottom: 118 }, { bottom: 85, valgus: true }, { bottom: 146 }, { bottom: 85 }] },
  { name: "squat noisy", ex: SQUAT, kind: "squat", reps: [{ bottom: 85 }, { bottom: 118 }, { bottom: 85, valgus: true }, { bottom: 85 }], noise: 11 },
  { name: "squat dropout", ex: SQUAT, kind: "squat", reps: [{ bottom: 85 }, { bottom: 85 }, { bottom: 85, valgus: true }], noise: 12, dropout: 13 },
  { name: "lunge noisy", ex: LUNGE, kind: "lunge", reps: [{ bottom: 90 }, { bottom: 70 }, { bottom: 90 }], noise: 21 },
  { name: "curl noisy", ex: CURL, kind: "curl", reps: [{ bottom: 40 }, { bottom: 40, elbowFlare: true }, { bottom: 90 }], noise: 31 },
  { name: "press dropout", ex: PRESS, kind: "press", reps: [{ bottom: 90 }, { bottom: 115 }, { bottom: 90 }], noise: 41, dropout: 42 },
];

function scenarioFrames(s: Scenario): SyntheticFrame[] {
  let frames: SyntheticFrame[] = script(s.kind, s.reps);
  if (s.noise !== undefined) frames = addNoise(frames, { seed: s.noise });
  if (s.dropout !== undefined) {
    const ids = s.ex.rules.flatMap((r) => [r.landmark_a, r.landmark_b, r.landmark_c]);
    frames = dropVisibility(frames, { seed: s.dropout, landmarks: ids, rate: 0.15, visibility: 0.55 });
    frames = dropVisibility(frames, { seed: s.dropout + 1, landmarks: ids, rate: 0.05, visibility: 0.3 });
  }
  return frames;
}

function runScenario(s: Scenario) {
  const eng = new TechniqueEngine(s.ex, { now: () => new Date("2028-03-05T10:00:00Z") });
  const reps: CompletedRep[] = [];
  for (const f of scenarioFrames(s)) {
    const r = eng.process({ image: f.image, world: f.world, t: f.t });
    if (r) reps.push(r);
  }
  const { phase, reps: n, validReps, partials, side } = eng.state;
  return { reps, state: { phase, reps: n, validReps, partials, side } };
}

describe("engine with all flags off matches the pre-P0 engine (golden)", () => {
  const actual = Object.fromEntries(SCENARIOS.map((s) => [s.name, runScenario(s)]));
  if (process.env.UPDATE_GOLDEN) writeFileSync(FILE, JSON.stringify(actual, null, 1) + "\n");
  const golden = JSON.parse(readFileSync(FILE, "utf8"));
  for (const s of SCENARIOS)
    it(s.name, () => {
      expect(actual[s.name]).toEqual(golden[s.name]);
    });
});
