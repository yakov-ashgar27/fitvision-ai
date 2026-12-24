import { describe, expect, it } from "vitest";
import type { Exercise } from "../api/types";
import { CompletedRep, EngineOptions, TechniqueEngine, toRepIn, uploadableReps } from "./engine";
import { CURL, LUNGE, PRESS, SQUAT } from "./exercises.fixture";
import { dropVisibility, SyntheticFrame } from "./perturb";
import { Kind, RepScript, script } from "./synthetic";
import { setPayload } from "../workout";

const NOW = () => new Date("2028-03-05T10:00:00Z");

function run(ex: Exercise, frames: SyntheticFrame[], opts: EngineOptions = {}) {
  const eng = new TechniqueEngine(ex, { now: NOW, ...opts });
  const reps: CompletedRep[] = [];
  for (const f of frames) {
    const r = eng.process({ image: f.image, world: f.world, t: f.t });
    if (r) reps.push(r);
  }
  return { eng, reps };
}

/** Time window (ms) of the n-th rep (0-based) of a synthetic script: 1 s rest, 2.4 s per rep, 0.4 s rest after. */
const repWindow = (n: number): [number, number] => [1000 + n * 2800, 1000 + n * 2800 + 2400];

const strip = ({ certainty: _c, confidence: _f, withheld: _w, coverage: _v, ...v1 }: CompletedRep) => v1;

describe("T2 confidence: clean data is judged exactly as before", () => {
  const CASES: [string, Exercise, Kind, RepScript[]][] = [
    ["squat", SQUAT, "squat", [{ bottom: 85 }, { bottom: 118 }, { bottom: 85, valgus: true }]],
    ["lunge", LUNGE, "lunge", [{ bottom: 90 }, { bottom: 70 }]],
    ["curl", CURL, "curl", [{ bottom: 40 }, { bottom: 40, elbowFlare: true }]],
    ["press", PRESS, "press", [{ bottom: 90 }, { bottom: 115 }]],
  ];
  for (const [name, ex, kind, reps] of CASES)
    it(`${name}: same reps as V1, every rep certain with full coverage`, () => {
      const frames = script(kind, reps);
      const v1 = run(ex, frames).reps;
      const t2 = run(ex, frames, { confidence: true }).reps;
      expect(t2.map(strip)).toEqual(v1);
      for (const r of t2) {
        expect(r.certainty).toBe("certain");
        expect(r.withheld).toEqual([]);
        expect(r.confidence).toBeGreaterThan(0.9);
        expect(Object.values(r.coverage!).every((c) => c === 1)).toBe(true);
      }
    });
});

describe("T2 confidence: an uncertain rep is not penalised", () => {
  // rep 2 is a knee-valgus rep (a High error) seen through poor tracking: the knee landmarks fall to visibility
  // 0.55 on about half of its frames. V1 accepts 0.55 (>= 0.5) and penalises; with confidence they are dropped.
  const knees = [25, 26];
  const frames = dropVisibility(script("squat", [{ bottom: 85 }, { bottom: 85, valgus: true }, { bottom: 85 }]), {
    seed: 3,
    landmarks: knees,
    rate: 0.5,
    visibility: 0.55,
    from: repWindow(1)[0],
    to: repWindow(1)[1],
  });

  it("V1 (flag off) penalises the rep", () => {
    const { reps } = run(SQUAT, frames);
    expect(reps).toHaveLength(3);
    expect(reps[1].is_valid).toBe(false);
    expect(reps[1].violated.map((v) => v.severity)).toContain("High");
  });

  it("with confidence the rep is counted as a movement, marked uncertain, and carries no penalty", () => {
    const { reps, eng } = run(SQUAT, frames, { confidence: true });
    expect(reps).toHaveLength(3);
    const r = reps[1];
    expect(r.certainty).toBe("uncertain");
    expect(r.violated).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.score).toBe(100);
    expect(r.is_valid).toBe(false); // not judged, so not claimed valid either
    expect(r.withheld!.map((w) => w.severity)).toContain("High");
    expect(r.withheld!.every((w) => w.dropped_fraction > 0.3)).toBe(true);
    expect(r.confidence).toBeLessThan(0.9);
    expect(eng.state.uncertainReps).toBe(1);
    expect(eng.state.partials).toBe(0);
    expect(eng.state.validReps).toBe(2);
    // the neighbouring reps are unaffected
    expect([reps[0].certainty, reps[2].certainty]).toEqual(["certain", "certain"]);
    expect(reps[0].is_valid && reps[2].is_valid).toBe(true);
  });

  it("an incorrect rep is different from an uncertain one: well-seen valgus stays a certain High error", () => {
    const { reps } = run(SQUAT, script("squat", [{ bottom: 85, valgus: true }]), { confidence: true });
    expect(reps[0].certainty).toBe("certain");
    expect(reps[0].violated.map((v) => v.severity)).toEqual(["High"]);
    expect(reps[0].errors).toHaveLength(1);
    expect(reps[0].is_valid).toBe(false);
  });

  it("maxDroppedFraction is respected (1 = never uncertain)", () => {
    const { reps } = run(SQUAT, frames, { confidence: true, maxDroppedFraction: 1 });
    expect(reps[1].certainty).toBe("certain");
  });
});

describe("T2 confidence: one unreliable rule is withheld, the rest of the rep is judged", () => {
  // curl rep 2 drifts the elbow forward (Med error, rule 13-11-23). The hip (23) is poorly seen on half of the
  // rep's frames; the counting joint (11-13-15) is seen perfectly.
  const frames = dropVisibility(script("curl", [{ bottom: 40 }, { bottom: 40, elbowFlare: true }]), {
    seed: 5,
    landmarks: [23],
    rate: 0.5,
    visibility: 0.55,
    from: repWindow(1)[0],
    to: repWindow(1)[1],
  });

  it("V1 penalises the elbow drift", () => {
    expect(run(CURL, frames).reps[1].score).toBe(85);
  });

  it("with confidence the drift is withheld, the rep stays certain and valid", () => {
    const r = run(CURL, frames, { confidence: true }).reps[1];
    const flare = CURL.rules[1].rule_id;
    expect(r.certainty).toBe("certain");
    expect(r.violated).toEqual([]);
    expect(r.score).toBe(100);
    expect(r.is_valid).toBe(true);
    expect(r.withheld!.map((w) => w.rule_id)).toEqual([flare]);
    expect(r.coverage![flare]).toBeLessThan(0.7);
    expect(r.coverage![CURL.rules[0].rule_id]).toBe(1);
  });
});

describe("V1 upload format", () => {
  const { reps } = run(
    SQUAT,
    dropVisibility(script("squat", [{ bottom: 85 }, { bottom: 85 }, { bottom: 85 }]), {
      seed: 9,
      landmarks: [25, 26],
      rate: 0.5,
      visibility: 0.55,
      from: repWindow(1)[0],
      to: repWindow(1)[1],
    }),
    { confidence: true },
  );

  it("toRepIn keeps exactly the six V1 fields", () => {
    expect(Object.keys(toRepIn(reps[0]))).toEqual(["rep_number", "duration_ms", "min_angle_deg", "max_angle_deg", "reached_depth", "errors"]);
  });

  it("uncertain reps stay on the device and the rest are renumbered 1..n", () => {
    expect(reps.map((r) => r.certainty)).toEqual(["certain", "uncertain", "certain"]);
    const up = uploadableReps(reps);
    expect(up.map((r) => r.rep_number)).toEqual([1, 2]);
    expect(up[1].min_angle_deg).toBe(reps[2].min_angle_deg);
  });

  it("without uncertain reps the upload is unchanged", () => {
    const v1 = run(SQUAT, script("squat", [{ bottom: 85 }, { bottom: 118 }])).reps;
    expect(uploadableReps(v1)).toEqual(v1.map(({ score: _s, is_valid: _v, violated: _vi, ...r }) => r));
  });
});

describe("set stored on the device (Live screen)", () => {
  it("with the flag off it is what V1 stored", () => {
    const v1 = run(SQUAT, script("squat", [{ bottom: 85 }, { bottom: 118 }])).reps;
    expect(setPayload(v1)).toEqual({
      reps: v1.map(({ score: _s, is_valid: _v, violated: _vi, ...r }) => r),
      scores: v1.map((r) => r.score),
      valid: v1.filter((r) => r.is_valid).length,
    });
  });
  it("uncertain reps are kept in full on the device, and left out of scores, validity and the upload", () => {
    const reps = run(
      SQUAT,
      dropVisibility(script("squat", [{ bottom: 85 }, { bottom: 85 }]), { seed: 9, landmarks: [25, 26], rate: 0.5, visibility: 0.55, from: repWindow(1)[0], to: repWindow(1)[1] }),
      { confidence: true },
    ).reps;
    const p = setPayload(reps);
    expect(p.scores).toHaveLength(1);
    expect(p.reps).toHaveLength(1);
    // the unjudged rep is not lost: it is kept in full on the device, with its place in the live count
    expect(p.unjudged).toHaveLength(1);
    expect(p.unjudged![0]).toMatchObject({ live_rep_number: 2, reached_depth: reps[1].reached_depth, min_angle_deg: reps[1].min_angle_deg });
    expect(p.unjudged![0].confidence).toBeLessThan(0.9);
    expect(p.unjudged![0].withheld_rule_ids).toEqual(reps[1].withheld!.map((w) => w.rule_id));
    // every rep the counter showed is accounted for
    expect(p.reps.length + p.unjudged!.length).toBe(reps.length);
  });
});
