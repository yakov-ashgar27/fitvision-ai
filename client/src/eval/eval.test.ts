// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ENGINE_VERSION } from "../engine/engine";
import { SQUAT } from "../engine/exercises.fixture";
import { script } from "../engine/synthetic";
import { canonicalJson, contentHash } from "./canonical";
import { datasetId, EvalDataset, exportClips, validateDataset } from "./dataset";
import { evaluate, exerciseHash } from "./runner";
import { SYNTHETIC_EXERCISES, syntheticDataset } from "./synthetic";

const ds = syntheticDataset(1);

describe("canonical JSON and content hash", () => {
  it("ignore key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe('{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
    expect(contentHash(canonicalJson({ x: 1, y: 2 }))).toBe(contentHash(canonicalJson({ y: 2, x: 1 })));
  });
  it("hash is stable across runs and runtimes (fixed FNV-1a 64 test vector)", () => {
    expect(contentHash("")).toBe("cbf29ce484222325");
    expect(contentHash("a")).toBe("af63dc4c8601ec8c");
  });
});

describe("offline evaluation runner", () => {
  it("is deterministic: repeated runs give byte-identical reports", () => {
    const a = canonicalJson(evaluate(ds, SYNTHETIC_EXERCISES, { engine: {} }));
    const b = canonicalJson(evaluate(syntheticDataset(1), SYNTHETIC_EXERCISES, { engine: {} }));
    expect(a).toBe(b);
    const c = evaluate(ds, SYNTHETIC_EXERCISES, { engine: { filter: "one-euro", confidence: true, metrics: true } });
    const d = evaluate(ds, SYNTHETIC_EXERCISES, { engine: { filter: "one-euro", confidence: true, metrics: true } });
    expect(canonicalJson(c)).toBe(canonicalJson(d));
    expect(c.report_hash).toBe(d.report_hash);
  });

  it("records engine version, exercise definitions, dataset id and parameters", () => {
    const r = evaluate(ds, SYNTHETIC_EXERCISES, { engine: { filter: "one-euro" }, label: "T1 check", code_commit: "abc1234" });
    expect(r.format).toBe("fitvision-eval-report");
    expect(r.engine_version).toBe(ENGINE_VERSION);
    expect(r.metrics_definition_version).toBe(1);
    expect(r.code_commit).toBe("abc1234");
    expect(r.label).toBe("T1 check");
    expect(r.dataset).toMatchObject({ id: datasetId(ds), source: "synthetic", clips: 12 });
    expect(r.parameters.engine).toEqual({ filter: "one-euro" });
    expect(r.parameters.engine_effective).toMatchObject({ filter: "one-euro", downBelow: 150, standAbove: 160, confidence: false, minConfidence: 0.6 });
    expect(r.exercises.map((e) => e.exercise_id)).toEqual([1, 2, 3, 4]);
    expect(r.exercises[0].definition_hash).toBe(exerciseHash(SQUAT));
  });

  it("an exercise definition change changes its hash (reports pin the exact rules used)", () => {
    const changed = { ...SQUAT, rules: SQUAT.rules.map((r, i) => (i === 0 ? { ...r, max_angle: 95 } : r)) };
    expect(exerciseHash(changed)).not.toBe(exerciseHash(SQUAT));
  });

  it("dataset id depends on content only (not key order or description)", () => {
    const shuffled = JSON.parse(canonicalJson(ds)) as EvalDataset;
    shuffled.description = "another description";
    expect(datasetId(shuffled)).toBe(datasetId(ds));
    expect(datasetId(syntheticDataset(2))).not.toBe(datasetId(ds));
  });

  it("scores rep counting and per-rule detection against labels (V1 on the synthetic set)", () => {
    const r = evaluate(ds, SYNTHETIC_EXERCISES, { engine: {} });
    expect(r.summary.rep_count_mae).toBe(0);
    expect(r.summary.rep_count_exact_rate).toBe(1);
    expect(r.summary.reps_detected).toBe(42);
    expect(r.summary.rules.every((x) => x.precision === 1 && x.recall === 1)).toBe(true);
  });

  it("counts false positives, false negatives and count errors correctly", () => {
    const clipFrames = script("squat", [{ bottom: 85 }, { bottom: 85, valgus: true }]).map((f) => ({ t: f.t, image: f.image, world: f.world }));
    const [depth, valgus] = SQUAT.rules.map((x) => x.rule_id);
    const d: EvalDataset = {
      format: "fitvision-eval-dataset",
      version: 1,
      source: "synthetic",
      clips: [
        // the reviewer says rep 1 was too shallow (the engine disagrees: FN on depth) and missed the valgus (FP)
        { clip_id: "a", exercise_id: 1, frames: clipFrames, labels: { rep_count: 2, reps: [{ violated_rule_ids: [depth] }, { violated_rule_ids: [] }] } },
        // wrong count: cannot be aligned rep by rep
        { clip_id: "b", exercise_id: 1, frames: clipFrames, labels: { rep_count: 3, reps: [{ violated_rule_ids: [] }, { violated_rule_ids: [] }, { violated_rule_ids: [] }] } },
      ],
    };
    const r = evaluate(d, [SQUAT], { engine: {} });
    expect(r.summary.rep_count_mae).toBe(0.5);
    expect(r.summary.rep_count_exact_rate).toBe(0.5);
    expect(r.summary.clips_unaligned_for_rules).toBe(1);
    expect(r.summary.rules).toEqual([
      { rule_id: depth, tp: 0, fp: 0, fn: 1, precision: null, recall: 0, f1: null },
      { rule_id: valgus, tp: 0, fp: 1, fn: 0, precision: 0, recall: null, f1: null },
    ]);
    expect(r.clips[1].rep_count_error).toBe(-1);
  });

  it("rejects invalid datasets and missing exercises", () => {
    expect(validateDataset({ format: "x" })).not.toEqual([]);
    expect(() => evaluate({ ...ds, clips: [{ ...ds.clips[0], frames: [] }] }, SYNTHETIC_EXERCISES, { engine: {} })).toThrow("invalid dataset");
    expect(() => evaluate(ds, [SQUAT], { engine: {} })).toThrow("was not provided");
  });

  it("is independent of production services: no network calls, no network code", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    evaluate(ds, SYNTHETIC_EXERCISES, { engine: { confidence: true, metrics: true } });
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
    for (const f of ["runner.ts", "dataset.ts", "canonical.ts", "synthetic.ts", "../../scripts/eval.ts"]) {
      const src = readFileSync(resolve(__dirname, f), "utf8");
      expect(src).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|from "\.\.\/api\/client|from "\.\.\/src\/api\/client|indexedDB/);
    }
  });
});

describe("anonymized export for labelling", () => {
  const frames = script("squat", [{ bottom: 85 }]).slice(0, 60);
  const device = { id: "device-clip-uuid", workoutLocalId: "w-123", createdAt: 1_900_000_000_000, exerciseId: 1, frames: frames.map((f) => ({ ...f, t: f.t + 123_456 })) };

  it("keeps only the exercise id, relative timestamps and x/y/z/visibility", () => {
    const out = exportClips([device]);
    const json = canonicalJson(out);
    expect(out.source).toBe("device-export");
    expect(json).not.toContain("w-123");
    expect(json).not.toContain("device-clip-uuid");
    expect(json).not.toContain("1900000000000");
    expect(Object.keys(out.clips[0]).sort()).toEqual(["clip_id", "exercise_id", "frames"]);
    expect(out.clips[0].frames[0].t).toBe(0);
    expect(Object.keys(out.clips[0].frames[0].image![0]).sort()).toEqual(["visibility", "x", "y", "z"]);
    expect(validateDataset(out)).toEqual([]);
  });

  it("derives the clip id from the content, so the same landmarks always get the same id", () => {
    const other = { ...device, workoutLocalId: "other", createdAt: 1 };
    expect(exportClips([device]).clips[0].clip_id).toBe(exportClips([other]).clips[0].clip_id);
  });

  it("an exported clip can be evaluated", () => {
    const r = evaluate(exportClips([{ exerciseId: 1, frames: script("squat", [{ bottom: 85 }, { bottom: 85 }]) }]), [SQUAT], { engine: {} });
    expect(r.summary.reps_detected).toBe(2);
  });
});
