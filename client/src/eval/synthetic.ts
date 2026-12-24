/**
 * A synthetic evaluation dataset with labels known by construction (T5). It exercises the runner and lets
 * configurations be compared before any real data exists. Its labels are the script that generated the motion,
 * not a reviewer's judgement, so results on it say nothing about accuracy on real people.
 */
import type { Exercise } from "../api/types";
import { CURL, LUNGE, PRESS, SQUAT } from "../engine/exercises.fixture";
import { addNoise, dropVisibility, SyntheticFrame } from "../engine/perturb";
import { Kind, RepScript, script } from "../engine/synthetic";
import { clipContentId, EvalClip, EvalDataset } from "./dataset";

/** A scripted rep and the rule ids it violates by construction; null = a twitch that is not a repetition. */
type Labelled = [RepScript, number[] | null];

interface Recipe {
  ex: Exercise;
  kind: Kind;
  reps: Labelled[];
  /** rules whose truth is known by construction */
  ruleIds: number[];
}

const [sqDepth, sqValgus] = SQUAT.rules.map((r) => r.rule_id);
const [lunge] = LUNGE.rules.map((r) => r.rule_id);
const [curlTop, curlFlare] = CURL.rules.map((r) => r.rule_id);
const [pressDepth] = PRESS.rules.map((r) => r.rule_id);

const RECIPES: Recipe[] = [
  {
    ex: SQUAT,
    kind: "squat",
    reps: [[{ bottom: 85 }, []], [{ bottom: 118 }, [sqDepth]], [{ bottom: 85, valgus: true }, [sqValgus]], [{ bottom: 146 }, null], [{ bottom: 85 }, []]],
    ruleIds: [sqDepth, sqValgus],
  },
  { ex: LUNGE, kind: "lunge", reps: [[{ bottom: 90 }, []], [{ bottom: 70 }, [lunge]], [{ bottom: 90 }, []]], ruleIds: [lunge] },
  {
    ex: CURL,
    kind: "curl",
    reps: [[{ bottom: 40 }, []], [{ bottom: 40, elbowFlare: true }, [curlFlare]], [{ bottom: 90 }, [curlTop]], [{ bottom: 40 }, []]],
    ruleIds: [curlTop, curlFlare],
  },
  // the press's "straighten the arms" rule is left out: the synthetic arm ends right at its 160° limit
  { ex: PRESS, kind: "press", reps: [[{ bottom: 90 }, []], [{ bottom: 115 }, [pressDepth]], [{ bottom: 90 }, []]], ruleIds: [pressDepth] },
];

export const SYNTHETIC_EXERCISES: Exercise[] = [SQUAT, LUNGE, CURL, PRESS];

export type Variant = "clean" | "noisy" | "dropout";

function clip(r: Recipe, variant: Variant, seed: number): EvalClip {
  let frames: SyntheticFrame[] = script(
    r.kind,
    r.reps.map(([s]) => s),
  );
  if (variant !== "clean") frames = addNoise(frames, { seed, imageSigma: 0.004, worldSigma: 0.01 });
  if (variant === "dropout") {
    const ids = [...new Set(r.ex.rules.flatMap((x) => [x.landmark_a, x.landmark_b, x.landmark_c]))];
    frames = dropVisibility(frames, { seed: seed + 1, landmarks: ids, rate: 0.2, visibility: 0.55 });
    frames = dropVisibility(frames, { seed: seed + 2, landmarks: ids, rate: 0.05, visibility: 0.3 });
  }
  const evalFrames = frames.map((f) => ({ t: Math.round(f.t * 1000) / 1000, image: f.image, world: f.world }));
  const reps = r.reps.filter(([, v]) => v !== null).map(([, v]) => ({ violated_rule_ids: v! }));
  return {
    clip_id: `${variant}-${r.kind}-${clipContentId(r.ex.exercise_id, evalFrames).slice(5, 13)}`,
    exercise_id: r.ex.exercise_id,
    frames: evalFrames,
    labels: { rep_count: reps.length, reps, rule_ids: r.ruleIds, labeller: "synthetic-construction" },
  };
}

/** Every recipe in every requested variant; the same seed always yields the same dataset. */
export function syntheticDataset(seed = 1, variants: Variant[] = ["clean", "noisy", "dropout"]): EvalDataset {
  const clips: EvalClip[] = [];
  variants.forEach((v, vi) => RECIPES.forEach((r, ri) => clips.push(clip(r, v, seed * 1000 + vi * 100 + ri * 10))));
  return {
    format: "fitvision-eval-dataset",
    version: 1,
    source: "synthetic",
    description: `synthetic, seed ${seed}, variants ${variants.join("+")}; labels by construction`,
    clips,
  };
}
