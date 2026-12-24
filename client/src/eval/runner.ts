/**
 * Offline evaluation runner (T5): replays dataset clips through the technique engine and scores the result
 * against labels. Pure and self-contained: no network, no server, no database, no clock, no randomness, so the
 * same dataset, exercises and parameters always give a byte-identical report (canonicalJson) with the same hash.
 *
 * What is scored (the three layers of the plan, kept apart):
 * - rep counting (classification): absolute error per clip, mean absolute error, share of exact counts;
 * - per-rule error detection (biomechanical judgement, against a reviewer's labels): TP / FP / FN, precision,
 *   recall, F1, only on clips whose detected rep count equals the labelled count (otherwise reps cannot be
 *   matched one-to-one; those clips are reported as unaligned), and only for the rules the labels cover;
 * - pose accuracy is NOT measured here: that needs reference positions (e.g. Kinovea), not this runner.
 * Uncertain reps (T2) count as detected repetitions; their withheld violations are not detections.
 */
import type { Exercise } from "../api/types";
import { CompletedRep, ENGINE_VERSION, EngineOptions, TechniqueEngine } from "../engine/engine";
import { canonicalJson, contentHash } from "./canonical";
import { datasetId, EvalDataset, validateDataset } from "./dataset";

export const REPORT_VERSION = 1;
/** T3 definition version (metrics.ts RepMetrics.version) */
export const METRICS_DEFINITION_VERSION = 1;

/** Engine options that can be written in a report (no functions). */
export type EvalEngineParams = Omit<EngineOptions, "now">;

export interface EvalParams {
  engine: EvalEngineParams;
  /** free text recorded in the report, e.g. "T1 vs V1 on synthetic set 3" */
  label?: string;
  /** source commit of the code under test, when known */
  code_commit?: string;
}

export interface RuleScore {
  rule_id: number;
  tp: number;
  fp: number;
  fn: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
}

const r4 = (x: number) => Math.round(x * 10000) / 10000;
const ratio = (a: number, b: number) => (b ? r4(a / b) : null);

/** Hash of what an exercise is to the engine (view and rules), so a report pins the exact definition used. */
export function exerciseHash(ex: Exercise): string {
  const rules = ex.rules.map(({ rule_id, landmark_a, landmark_b, landmark_c, phase, min_angle, max_angle, severity }) => ({
    rule_id,
    landmark_a,
    landmark_b,
    landmark_c,
    phase,
    min_angle: min_angle == null ? null : Number(min_angle),
    max_angle: max_angle == null ? null : Number(max_angle),
    severity,
  }));
  return contentHash(canonicalJson({ exercise_id: ex.exercise_id, camera_view: ex.camera_view, rules }));
}

function repSummary(r: CompletedRep) {
  return {
    rep_number: r.rep_number,
    duration_ms: r.duration_ms,
    min_angle_deg: r.min_angle_deg,
    reached_depth: r.reached_depth,
    is_valid: r.is_valid,
    score: r.score,
    violated_rule_ids: r.violated.map((v) => v.rule_id).sort((a, b) => a - b),
    certainty: r.certainty,
    confidence: r.confidence,
    withheld_rule_ids: r.withheld?.map((w) => w.rule_id).sort((a, b) => a - b),
    metrics: r.metrics,
  };
}

export function evaluate(dataset: EvalDataset, exercises: Exercise[], params: EvalParams) {
  const problems = validateDataset(dataset);
  if (problems.length) throw new Error(`invalid dataset: ${problems.join("; ")}`);
  const byId = new Map(exercises.map((e) => [e.exercise_id, e]));
  const used = [...new Set(dataset.clips.map((c) => c.exercise_id))].sort((a, b) => a - b);
  for (const id of used) if (!byId.has(id)) throw new Error(`exercise ${id} is used by the dataset but was not provided`);

  const counts = new Map<number, { tp: number; fp: number; fn: number }>();
  let labelled = 0;
  let absErr = 0;
  let exact = 0;
  let unaligned = 0;
  let detectedTotal = 0;
  let labelledTotal = 0;
  let uncertainTotal = 0;

  const clips = dataset.clips.map((c) => {
    const ex = byId.get(c.exercise_id)!;
    // fixed clock: the engine's timestamps for error events are not part of the report, and must not vary
    const eng = new TechniqueEngine(ex, { ...params.engine, now: () => new Date(0) });
    const reps: CompletedRep[] = [];
    for (const f of c.frames) {
      const r = eng.process({ image: f.image, world: f.world, t: f.t });
      if (r) reps.push(r);
    }
    detectedTotal += reps.length;
    uncertainTotal += eng.state.uncertainReps;
    const L = c.labels;
    let repCountError: number | null = null;
    let aligned: boolean | null = null;
    if (L?.rep_count !== undefined) {
      labelled++;
      labelledTotal += L.rep_count;
      repCountError = reps.length - L.rep_count;
      absErr += Math.abs(repCountError);
      if (repCountError === 0) exact++;
    }
    if (L?.reps) {
      aligned = reps.length === L.reps.length;
      if (!aligned) unaligned++;
      else {
        const scored = L.rule_ids ?? ex.rules.map((r) => r.rule_id);
        reps.forEach((r, i) => {
          const truth = new Set(L.reps![i].violated_rule_ids);
          const got = new Set(r.violated.map((v) => v.rule_id));
          for (const id of scored) {
            const k = counts.get(id) ?? { tp: 0, fp: 0, fn: 0 };
            if (got.has(id) && truth.has(id)) k.tp++;
            else if (got.has(id)) k.fp++;
            else if (truth.has(id)) k.fn++;
            counts.set(id, k);
          }
        });
      }
    }
    return {
      clip_id: c.clip_id,
      exercise_id: c.exercise_id,
      frames: c.frames.length,
      reps_detected: reps.length,
      reps_valid: eng.state.validReps,
      reps_partial: eng.state.partials,
      reps_uncertain: eng.state.uncertainReps,
      rep_count_label: L?.rep_count ?? null,
      rep_count_error: repCountError,
      aligned_for_rules: aligned,
      reps: reps.map(repSummary),
    };
  });

  const rules: RuleScore[] = [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([rule_id, k]) => {
      const precision = ratio(k.tp, k.tp + k.fp);
      const recall = ratio(k.tp, k.tp + k.fn);
      const f1 = precision !== null && recall !== null && precision + recall > 0 ? r4((2 * precision * recall) / (precision + recall)) : null;
      return { rule_id, ...k, precision, recall, f1 };
    });

  const body = {
    format: "fitvision-eval-report",
    report_version: REPORT_VERSION,
    engine_version: ENGINE_VERSION,
    metrics_definition_version: METRICS_DEFINITION_VERSION,
    code_commit: params.code_commit,
    label: params.label,
    dataset: {
      id: datasetId(dataset),
      source: dataset.source,
      description: dataset.description,
      clips: dataset.clips.length,
      frames: dataset.clips.reduce((s, c) => s + c.frames.length, 0),
    },
    parameters: {
      engine: params.engine,
      // every engine option in effect, defaults included, so a later change of a default shows in the report
      engine_effective: used.length ? new TechniqueEngine(byId.get(used[0])!, params.engine).effectiveOptions : null,
    },
    exercises: used.map((id) => {
      const ex = byId.get(id)!;
      return { exercise_id: id, name: ex.name, camera_view: ex.camera_view, definition_hash: exerciseHash(ex), rule_ids: ex.rules.map((r) => r.rule_id) };
    }),
    summary: {
      clips: clips.length,
      labelled_clips: labelled,
      reps_detected: detectedTotal,
      reps_labelled: labelledTotal,
      reps_uncertain: uncertainTotal,
      rep_count_mae: labelled ? r4(absErr / labelled) : null,
      rep_count_exact_rate: labelled ? r4(exact / labelled) : null,
      clips_unaligned_for_rules: unaligned,
      rules,
    },
    clips,
  };
  // the hash covers everything above; it is a quick "same report?" check
  return { ...body, report_hash: contentHash(canonicalJson(body)) };
}

export type EvalReport = ReturnType<typeof evaluate>;
