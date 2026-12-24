/** Current workout plan state, kept across the setup → live → summary screens (and page reloads). */
import type { Exercise } from "./api/types";
import { CompletedRep, uploadableReps } from "./engine/engine";
import type { UnjudgedRep } from "./offline/sync";

export interface WorkoutItem {
  exercise: Exercise;
  target_sets: number;
  target_reps: number;
  rest_seconds: number;
}

export interface WorkoutState {
  localId: string;
  planId: number | null;
  items: WorkoutItem[];
  index: number;
  setsDone: number; // for the current item
}

const KEY = "fv:workout";

export function loadWorkout(): WorkoutState | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as WorkoutState) : null;
  } catch {
    return null;
  }
}

export function saveWorkout(w: WorkoutState | null): void {
  try {
    if (w) sessionStorage.setItem(KEY, JSON.stringify(w));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export const CAMERA_TIPS: Record<"Front" | "Side", { title: string; steps: string[] }> = {
  Front: {
    title: "מבט חזית",
    steps: ["הניחו את הטלפון בגובה המותניים, 2 עד 3 מטרים מכם", "עמדו מול המצלמה, כך שכל הגוף נכנס לתמונה מהראש ועד כפות הרגליים", "ודאו שהחדר מואר ושאין אור חזק מאחוריכם"],
  },
  Side: {
    title: "מבט צד",
    steps: ["הניחו את הטלפון בגובה המותניים, 2 עד 3 מטרים מכם", "עמדו בצד למצלמה, כשהצד שעובד קרוב יותר לטלפון", "ודאו שכל הגוף נכנס לתמונה ושהחדר מואר"],
  },
};

/**
 * What a set stores locally: V1 reps for the upload, local scores and validity only for reps that were judged,
 * and every unjudged rep in full (T2), so the local history keeps all the reps the counter showed.
 */
export function setPayload(done: CompletedRep[]) {
  const judged = done.filter((r) => r.certainty !== "uncertain");
  const unjudged: UnjudgedRep[] = done
    .filter((r) => r.certainty === "uncertain")
    .map((r) => ({
      live_rep_number: r.rep_number,
      duration_ms: r.duration_ms,
      min_angle_deg: r.min_angle_deg,
      max_angle_deg: r.max_angle_deg,
      reached_depth: r.reached_depth,
      confidence: r.confidence ?? null,
      withheld_rule_ids: (r.withheld ?? []).map((w) => w.rule_id),
    }));
  return {
    reps: uploadableReps(done),
    scores: judged.map((r) => r.score),
    valid: judged.filter((r) => r.is_valid).length,
    ...(unjudged.length ? { unjudged } : {}),
    // T3: per judged rep, aligned with `scores`; device only (sync uploads the V1 fields alone)
    ...(judged.some((r) => r.metrics) ? { metrics: judged.map((r) => r.metrics ?? null) } : {}),
  };
}
