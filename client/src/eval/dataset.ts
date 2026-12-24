/**
 * Evaluation datasets (T5): landmark clips with optional ground-truth labels, in a plain JSON format that the
 * offline runner reads and a labelling tool can write.
 *
 * Privacy: a dataset holds landmarks, relative timestamps and labels only. Exports from the device
 * (exportClips) drop every local identifier: the workout's local id, the device clip id, and creation and expiry
 * dates. Clip ids are derived from the content. No name, e-mail, account id, video or image is ever part of it.
 * Real participants' data must not be collected for this until the recording protocol and consent form (T6)
 * are approved; until then datasets are synthetic or already-authorized test data.
 */
import type { Lm } from "../engine/geometry";
import type { ClipFrame } from "../offline/clipCodec";
import { canonicalJson, contentHash } from "./canonical";

export interface EvalFrame {
  t: number; // ms from the start of the clip
  image: Lm[] | null;
  world: Lm[] | null;
}

export interface EvalLabels {
  /** number of repetitions a reviewer counted */
  rep_count?: number;
  /** per repetition, in order: the rule ids the reviewer judged violated */
  reps?: { violated_rule_ids: number[] }[];
  /** the rule ids the labels cover; rules not listed are not scored for this clip */
  rule_ids?: number[];
  /** who or what produced the labels, without personal identifiers, e.g. "synthetic-construction" or "rater-A" */
  labeller?: string;
}

export interface EvalClip {
  clip_id: string;
  exercise_id: number;
  frames: EvalFrame[];
  labels?: EvalLabels;
}

export type DatasetSource = "synthetic" | "authorized-test" | "device-export";

export interface EvalDataset {
  format: "fitvision-eval-dataset";
  version: 1;
  source: DatasetSource;
  description?: string;
  clips: EvalClip[];
}

/** Identifier of a dataset's content: the same clips and labels always give the same id, whatever the key order. */
export const datasetId = (d: EvalDataset) => `ds-${contentHash(canonicalJson({ ...d, description: undefined }))}`;

/** Content-derived clip id: no link back to the device, the workout or the time of recording. */
export const clipContentId = (exerciseId: number, frames: EvalFrame[]) => `clip-${contentHash(canonicalJson({ exerciseId, frames }))}`;

/**
 * Turns clips loaded from this device (offline/clips.ts loadClip) into an anonymized dataset for labelling.
 * Only the exercise id, relative timestamps and the four landmark fields (x, y, z, visibility) go in.
 */
export function exportClips(clips: { exerciseId: number; frames: ClipFrame[] }[], description?: string): EvalDataset {
  const lm = (pts: Lm[] | null) => (pts ? pts.map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0, visibility: p.visibility ?? 1 })) : null);
  return {
    format: "fitvision-eval-dataset",
    version: 1,
    source: "device-export",
    description,
    clips: clips.map((c) => {
      const t0 = c.frames.length ? c.frames[0].t : 0;
      const frames: EvalFrame[] = c.frames.map((f) => ({ t: Math.round(f.t - t0), image: lm(f.image), world: lm(f.world) }));
      return { clip_id: clipContentId(c.exerciseId, frames), exercise_id: c.exerciseId, frames };
    }),
  };
}

/** Basic shape validation for a dataset read from a file. Returns a list of problems (empty = valid). */
export function validateDataset(d: unknown): string[] {
  const p: string[] = [];
  const ds = d as Partial<EvalDataset>;
  if (!ds || ds.format !== "fitvision-eval-dataset") p.push("format must be fitvision-eval-dataset");
  if (ds?.version !== 1) p.push("version must be 1");
  if (!Array.isArray(ds?.clips)) return [...p, "clips must be an array"];
  const ids = new Set<string>();
  ds.clips.forEach((c, i) => {
    if (!c.clip_id) p.push(`clip ${i}: clip_id missing`);
    else if (ids.has(c.clip_id)) p.push(`clip ${i}: duplicate clip_id ${c.clip_id}`);
    ids.add(c.clip_id);
    if (!Number.isInteger(c.exercise_id)) p.push(`clip ${i}: exercise_id missing`);
    if (!Array.isArray(c.frames) || !c.frames.length) p.push(`clip ${i}: no frames`);
    else for (let k = 1; k < c.frames.length; k++) if (!(c.frames[k].t > c.frames[k - 1].t)) {
      p.push(`clip ${i}: timestamps must increase (frame ${k})`);
      break;
    }
    const L = c.labels;
    if (L?.reps && L.rep_count !== undefined && L.reps.length !== L.rep_count) p.push(`clip ${i}: labels.reps has ${L.reps.length} entries but rep_count is ${L.rep_count}`);
  });
  return p;
}
