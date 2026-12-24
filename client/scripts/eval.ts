/**
 * Offline evaluation CLI (T5). Runs entirely on this machine: it reads files, runs the engine and writes a
 * report. It never contacts the server, the database or any other service.
 *
 *   npx vite-node scripts/eval.ts -- --synthetic 1 --flags oneEuroFilter,ruleConfidence --out report.json
 *   npx vite-node scripts/eval.ts -- --dataset data.json --exercises exercises.json --out report.json
 *   npx vite-node scripts/eval.ts -- --make-synthetic 1 --out dataset.json
 *
 * --exercises: a JSON array of exercises (the shape GET /api/exercises returns, saved to a file beforehand);
 *              default: the four seeded exercises from engine/exercises.fixture.ts.
 * --flags:     comma-separated feature flags (oneEuroFilter, ruleConfidence, repMetrics); default: none (V1).
 * --label:     free text stored in the report.
 * The same inputs always produce a byte-identical report.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import type { Exercise } from "../src/api/types";
import { engineOptionsFromFlags } from "../src/engine/flagOptions";
import { canonicalJson } from "../src/eval/canonical";
import type { EvalDataset } from "../src/eval/dataset";
import { evaluate } from "../src/eval/runner";
import { SYNTHETIC_EXERCISES, syntheticDataset } from "../src/eval/synthetic";
import { FLAG_DEFAULTS, FlagName } from "../src/lib/flags";

const args = process.argv.slice(2).filter((a) => a !== "--");
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function commit(): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--", "src"], { encoding: "utf8" }).trim();
    return dirty ? `${sha}+uncommitted` : sha;
  } catch {
    return undefined;
  }
}

const out = opt("out");
if (opt("make-synthetic")) {
  const ds = syntheticDataset(Number(opt("make-synthetic")));
  const text = canonicalJson(ds) + "\n";
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
  process.exit(0);
}

const dataset: EvalDataset = opt("dataset") ? JSON.parse(readFileSync(opt("dataset")!, "utf8")) : syntheticDataset(Number(opt("synthetic") ?? 1));
const exercises: Exercise[] = opt("exercises") ? JSON.parse(readFileSync(opt("exercises")!, "utf8")) : SYNTHETIC_EXERCISES;
const names = (opt("flags") ?? "").split(",").filter(Boolean);
for (const n of names) if (!(n in FLAG_DEFAULTS)) throw new Error(`unknown flag ${n}; known: ${Object.keys(FLAG_DEFAULTS).join(", ")}`);
const flagSet = Object.fromEntries(Object.keys(FLAG_DEFAULTS).map((k) => [k, names.includes(k)])) as Record<FlagName, boolean>;

const report = evaluate(dataset, exercises, { engine: engineOptionsFromFlags(flagSet), label: opt("label"), code_commit: commit() });
const text = canonicalJson(report, 1) + "\n";
if (out) writeFileSync(out, text);

const s = report.summary;
console.log(`dataset ${report.dataset.id} (${report.dataset.source}, ${s.clips} clips) · engine ${report.engine_version} · flags: ${names.join(",") || "none (V1)"}`);
console.log(`reps: detected ${s.reps_detected}, labelled ${s.reps_labelled}, uncertain ${s.reps_uncertain}; count MAE ${s.rep_count_mae}, exact ${s.rep_count_exact_rate}; unaligned clips ${s.clips_unaligned_for_rules}`);
for (const r of s.rules) console.log(`  rule ${r.rule_id}: TP ${r.tp} FP ${r.fp} FN ${r.fn} · precision ${r.precision} recall ${r.recall} F1 ${r.f1}`);
console.log(`report ${report.report_hash}${out ? ` → ${out}` : ""}`);
