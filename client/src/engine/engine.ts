/**
 * Technique engine (section 4.6): joint angles → rep-counting state machine (figure 4.5) → TechniqueRules.
 * Everything here runs on the phone; only the resulting numbers are sent to the server.
 *
 * The counting joint is data, not code (NFR-13): it is the exercise's Bottom-phase rule with a max angle
 * (e.g. squat knee ≤ 100°). Thresholds: enter Down below 150°, Standing again above 160° (hysteresis).
 * A dip that is shorter than 0.6 s or never goes 10° below the Down threshold is tracking noise, not a rep
 * (found in the first real-phone trial: 217 ms and 317 ms "reps" while stepping into the frame).
 */
import type { ErrorIn, Exercise, RepIn, Rule, Severity } from "../api/types";
import { OneEuroFilter, OneEuroParams, Smoother } from "./filters";
import { AngleSample, computeRepMetrics, MetricsOptions, RepMetrics } from "./metrics";
import { angle, isLeft, Lm, meanVisibility, MIN_VISIBILITY, mirror, MovingAverage, visible } from "./geometry";

/**
 * Version of the engine's behaviour, recorded in evaluation reports (T5).
 * 1.0.0: the engine at 93a808f. 1.1.0: adds the optional P0 options (filter, confidence, metrics); with all of
 * them off the output is identical to 1.0.0 (golden.test.ts). Bump when any output can change.
 */
export const ENGINE_VERSION = "1.1.0";

export type EnginePhase = "Standing" | "Down" | "Bottom" | "Up";
export const SEVERITY_PENALTY: Record<Severity, number> = { Low: 5, Med: 15, High: 30 };
const SEV_RANK: Record<Severity, number> = { Low: 1, Med: 2, High: 3 };

export interface Frame {
  image: Lm[] | null;
  world: Lm[] | null;
  t: number; // ms
}

export interface Feedback {
  ruleId: number;
  message: string;
  severity: Severity;
  joints: number[];
}

export interface Violation {
  rule_id: number;
  severity: Severity;
  message: string;
}

/** A violation the engine saw but does not count, because the rule's joints were not seen reliably (T2). */
export interface WithheldViolation extends Violation {
  /** share of the rule's frames in this rep that were dropped for low confidence, 0..1 */
  dropped_fraction: number;
}

export interface CompletedRep extends RepIn {
  /** 100 minus the penalties of the violations that count (BR-02) */
  score: number;
  is_valid: boolean;
  violated: Violation[];
  /**
   * T2, only with the `confidence` option. "certain": counted and judged normally. "uncertain": the counting
   * joint itself was not seen reliably (more than maxDroppedFraction of the rep's frames dropped), so nothing
   * about this rep is penalised: no violations, no errors, not valid, and it is not uploaded as a V1 rep.
   * An incorrect rep is a certain rep with violations; an uncertain rep is one the engine cannot judge.
   */
  certainty?: "certain" | "uncertain";
  /** mean confidence (lowest landmark visibility) of the counting joint over the rep, 0..1 */
  confidence?: number;
  /** violations withheld for low confidence; they carry no penalty */
  withheld?: WithheldViolation[];
  /** per rule id: share of its frames in this rep that were judged (not dropped), 0..1 */
  coverage?: Record<number, number>;
  /** T3, only with the `metrics` option: tempo and peak angular velocity of the counting joint (metrics.ts) */
  metrics?: RepMetrics;
}

export interface EngineState {
  phase: EnginePhase;
  angle: number | null;
  reps: number;
  validReps: number;
  partials: number;
  /** T2: reps counted as movements but not judged, because the counting joint was not seen reliably */
  uncertainReps: number;
  tracking: boolean; // false when the body is not fully visible
  side: "left" | "right" | "both";
  feedback: Feedback | null;
}

export interface EngineOptions {
  downBelow?: number;
  standAbove?: number;
  riseFromMin?: number;
  persistFrames?: number;
  aspect?: number; // image width / height
  hipDropMin?: number;
  minRepMs?: number;
  minDescent?: number;
  /**
   * T1, feature flag `oneEuroFilter`: how joint angles are smoothed. "moving-average" (default) is the V1
   * behaviour: a 5-frame mean. "one-euro" adapts its smoothing to the speed of the movement.
   */
  filter?: "moving-average" | "one-euro";
  oneEuro?: Partial<OneEuroParams>;
  /**
   * T2, feature flag `ruleConfidence`. Off (V1): a side of the body is used when its three landmarks have
   * visibility >= 0.5, and every violation counts. On: a rule's frame is used only when its landmarks have
   * visibility >= minConfidence; a rule whose frames were dropped more than maxDroppedFraction of the rep has
   * its violation withheld; if that rule is the counting joint, the whole rep is "uncertain" and not penalised.
   */
  confidence?: boolean;
  minConfidence?: number;
  maxDroppedFraction?: number;
  /** T3, feature flag `repMetrics`: compute RepMetrics for every rep (see metrics.ts for the definitions) */
  metrics?: boolean;
  metricsOptions?: Partial<MetricsOptions>;
  now?: () => Date;
}

export function primaryRule(ex: Exercise): Rule | undefined {
  return (
    ex.rules.find((r) => r.phase === "Bottom" && r.max_angle != null) ?? ex.rules.find((r) => r.max_angle != null)
  );
}

/** The V1 wire format of a rep (RepIn), copied field by field, so nothing added by P0 options is uploaded. */
export function toRepIn(r: CompletedRep): RepIn {
  const { rep_number, duration_ms, min_angle_deg, max_angle_deg, reached_depth, errors } = r;
  return { rep_number, duration_ms, min_angle_deg, max_angle_deg, reached_depth, errors };
}

/**
 * Reps of a set for the V1 upload. Uncertain reps (T2) stay on the device, because the V1 API cannot say
 * "not judged" and would count them as invalid; the remaining reps are renumbered 1..n. Without uncertain reps
 * (always the case with the confidence option off) the reps are sent exactly as before.
 */
export function uploadableReps(reps: CompletedRep[]): RepIn[] {
  const kept = reps.filter((r) => r.certainty !== "uncertain");
  if (kept.length === reps.length) return reps.map(toRepIn);
  return kept.map((r, i) => ({ ...toRepIn(r), rep_number: i + 1 }));
}

export function repScore(severities: Severity[]): number {
  return Math.max(0, 100 - severities.reduce((s, x) => s + SEVERITY_PENALTY[x], 0));
}

type Pts = [number, number, number];

export class TechniqueEngine {
  readonly primary: Rule;
  private readonly rules: Rule[];
  private readonly o: Required<Omit<EngineOptions, "now" | "oneEuro" | "metricsOptions">> & {
    now: () => Date;
    oneEuro: Partial<OneEuroParams>;
    metricsOptions: Partial<MetricsOptions>;
  };
  /** T3: unsmoothed counting-joint angle of every usable frame of the current rep (metrics.ts says why) */
  private samples: AngleSample[] = [];
  private readonly visMin: number;
  /** T2: per rule, frames seen and dropped during the current rep */
  private frameCount = new Map<number, { seen: number; dropped: number }>();
  private confSum = 0;
  private confN = 0;
  private readonly useHipDrop: boolean;
  state: EngineState;

  private smooth: Smoother;
  private ruleSmooth = new Map<number, Smoother>();
  private persist = new Map<number, number>();
  private repViolations = new Map<number, { severity: Severity; message: string; value: number }>();
  private minAngle = Infinity;
  private maxAngle = -Infinity;
  private bottomSnapshot = new Map<number, number>();
  private upBest = new Map<number, number>();
  private errorsAt = new Map<number, string>();
  private repStart = 0;
  private sideVotes: number[] = [];
  private lockedSide: "left" | "right" | null = null;
  private thighLen = 0; // standing hip–knee vertical distance, for the squat depth aid
  private hipDrop = 0;
  private lastSeen = 0;
  private feedbackRank = 0;

  constructor(
    private readonly exercise: Exercise,
    opts: EngineOptions = {},
  ) {
    const p = primaryRule(exercise);
    if (!p) throw new Error(`exercise ${exercise.name} has no counting rule`);
    this.primary = p;
    this.rules = exercise.rules;
    this.o = {
      downBelow: 150,
      standAbove: 160,
      riseFromMin: 10,
      persistFrames: 3,
      aspect: 4 / 3,
      hipDropMin: 0.6,
      minRepMs: 600,
      minDescent: 10,
      filter: "moving-average",
      oneEuro: {},
      confidence: false,
      minConfidence: 0.6,
      maxDroppedFraction: 0.3,
      metrics: false,
      metricsOptions: {},
      now: () => new Date(),
      ...opts,
    };
    this.smooth = this.makeSmoother();
    this.visMin = this.o.confidence ? Math.max(MIN_VISIBILITY, this.o.minConfidence) : MIN_VISIBILITY;
    // front-view knee counting (squat) also requires the hips to drop (section 4.6)
    this.useHipDrop = exercise.camera_view === "Front" && [25, 26].includes(p.landmark_b);
    this.state = { phase: "Standing", angle: null, reps: 0, validReps: 0, partials: 0, uncertainReps: 0, tracking: false, side: "both", feedback: null };
  }

  private makeSmoother(): Smoother {
    return this.o.filter === "one-euro" ? new OneEuroFilter(this.o.oneEuro) : new MovingAverage(5);
  }

  /** Every option in effect, defaults included (no functions), for evaluation reports. */
  get effectiveOptions(): Omit<EngineOptions, "now"> {
    return JSON.parse(JSON.stringify(this.o)); // drops the clock function
  }

  get depth(): number {
    return Number(this.primary.max_angle);
  }

  private sides(rule: Rule): Pts[] {
    const left: Pts = [rule.landmark_a, rule.landmark_b, rule.landmark_c];
    const right = left.map(mirror) as Pts;
    const ruleIsLeft = isLeft(rule.landmark_b);
    const [l, r] = ruleIsLeft ? [left, right] : [right, left];
    if (this.exercise.camera_view === "Front") return [l, r];
    return [this.lockedSide === "right" ? r : l];
  }

  /** Angle for a rule, averaged over visible sides (front) or on the side facing the camera (side view). */
  private ruleAngle(rule: Rule, f: Frame, use3d: boolean): number {
    const src = use3d && f.world ? f.world : f.image!;
    const vis = f.image!;
    const vals: number[] = [];
    for (const [a, b, c] of this.sides(rule)) {
      if (!visible([vis[a], vis[b], vis[c]], this.visMin)) continue;
      vals.push(angle(src[a], src[b], src[c], use3d && !!f.world, use3d && f.world ? 1 : this.o.aspect));
    }
    return vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : NaN;
  }

  /** T2: confidence of a rule in a frame = lowest visibility of its landmarks, on the best side used. */
  private ruleConfidence(rule: Rule, f: Frame): number {
    const vis = f.image!;
    let best = 0;
    for (const [a, b, c] of this.sides(rule)) best = Math.max(best, Math.min(...[a, b, c].map((i) => vis[i]?.visibility ?? (vis[i] ? 1 : 0))));
    return best;
  }

  /** T2: records whether a rule could be judged in this frame of the current rep. */
  private count(rule: Rule, judged: boolean) {
    if (!this.o.confidence || this.state.phase === "Standing") return;
    let c = this.frameCount.get(rule.rule_id);
    if (!c) this.frameCount.set(rule.rule_id, (c = { seen: 0, dropped: 0 }));
    if (judged) c.seen += 1;
    else c.dropped += 1;
  }

  /** T2: is a rule judged in this phase of the rep? */
  private relevant(r: Rule, phase: EnginePhase): boolean {
    if (r === this.primary) return true;
    if (r.phase === "Bottom") return phase === "Down" || phase === "Bottom";
    if (r.phase === "Up") return phase === "Up";
    return r.phase === null || r.phase === phase;
  }

  /** T2: a frame of the current rep in which the counting joint was not usable: no rule was judged in it. */
  private dropFrame(noBody: boolean) {
    if (!this.o.confidence || this.state.phase === "Standing") return;
    if (noBody) this.confN += 1; // confidence 0
    for (const r of this.rules) if (this.relevant(r, this.state.phase)) this.count(r, false);
  }

  private chooseSide(f: Frame) {
    if (this.exercise.camera_view === "Front" || this.lockedSide) return;
    const p = this.primary;
    const l = [p.landmark_a, p.landmark_b, p.landmark_c].map((i) => (isLeft(p.landmark_b) ? i : mirror(i)));
    const r = l.map(mirror);
    const img = f.image!;
    // the leg/arm nearer the lens is more visible and has a smaller z (lead limb, section 4.6)
    const score = (ids: number[]) => meanVisibility(ids.map((i) => img[i])) - 0.1 * (ids.reduce((s, i) => s + (img[i]?.z ?? 0), 0) / ids.length);
    this.sideVotes.push(score(l) >= score(r) ? -1 : 1);
    if (this.sideVotes.length >= 15) {
      this.lockedSide = this.sideVotes.reduce((s, x) => s + x, 0) <= 0 ? "left" : "right";
      this.state.side = this.lockedSide;
    }
  }

  private updateHipDrop(f: Frame) {
    if (!this.useHipDrop || !f.image) return;
    const img = f.image;
    const hipY = (img[23].y + img[24].y) / 2;
    const kneeY = (img[25].y + img[26].y) / 2;
    const gap = kneeY - hipY; // image y grows downward
    if (this.state.phase === "Standing" && gap > 0) this.thighLen = this.thighLen ? 0.9 * this.thighLen + 0.1 * gap : gap;
    this.hipDrop = this.thighLen ? 1 - gap / this.thighLen : 0;
  }

  /** Feed one pose frame. Returns a completed repetition when one ends. */
  process(f: Frame): CompletedRep | null {
    if (!f.image) {
      this.dropFrame(true);
      this.state.tracking = f.t - this.lastSeen < 2000;
      return null;
    }
    this.chooseSide(f);
    const raw = this.ruleAngle(this.primary, f, true);
    if (this.o.confidence && this.state.phase !== "Standing") {
      this.confSum += this.ruleConfidence(this.primary, f);
      this.confN += 1;
    }
    if (!Number.isFinite(raw)) {
      this.dropFrame(false);
      this.state.tracking = f.t - this.lastSeen < 2000;
      return null;
    }
    this.count(this.primary, true);
    this.lastSeen = f.t;
    this.state.tracking = true;
    this.updateHipDrop(f);
    const a = this.smooth.push(raw, f.t);
    this.state.angle = a;
    this.maxAngle = Math.max(this.maxAngle, a);
    if (this.state.phase !== "Standing") {
      if (a < this.minAngle) {
        this.minAngle = a;
        // snapshot every Bottom rule at the deepest point; they are judged when the rep turns upward
        for (const r of this.rules) if (r.phase === "Bottom" && r !== this.primary) this.bottomSnapshot.set(r.rule_id, this.ruleAngle(r, f, false));
      }
    }
    // T3: the frame that starts the rep, every frame of it, and the frame that ends it
    if (this.o.metrics && (this.state.phase !== "Standing" || a < this.o.downBelow)) this.samples.push({ t: f.t, a: raw });
    this.checkContinuousRules(f);
    if (this.o.confidence && (this.state.phase === "Down" || this.state.phase === "Bottom"))
      for (const r of this.rules) if (r.phase === "Bottom" && r !== this.primary) this.count(r, Number.isFinite(this.ruleAngle(r, f, false)));

    const s = this.state;
    switch (s.phase) {
      case "Standing":
        if (a < this.o.downBelow) {
          s.phase = "Down";
          this.repStart = f.t;
          this.minAngle = a;
          s.feedback = null;
          this.feedbackRank = 0;
        }
        return null;
      case "Down":
        if (a <= this.depth && (!this.useHipDrop || this.hipDrop >= this.o.hipDropMin)) s.phase = "Bottom";
        else if (a > this.o.standAbove) {
          const noise = f.t - this.repStart < this.o.minRepMs || this.minAngle > this.o.downBelow - this.o.minDescent;
          if (noise) {
            this.reset();
            return null;
          }
          return this.finish(f, false);
        }
        return null;
      case "Bottom":
        if (a >= this.minAngle + this.o.riseFromMin) {
          s.phase = "Up";
          this.judgeBottom(f);
        }
        return null;
      case "Up":
        if (a > this.o.standAbove) return this.finish(f, true);
        return null;
    }
  }

  private violate(rule: Rule, value: number, f: Frame) {
    if (!this.repViolations.has(rule.rule_id)) {
      this.repViolations.set(rule.rule_id, { severity: rule.severity, message: rule.error_message, value });
      this.errorsAt.set(rule.rule_id, this.o.now().toISOString());
    }
    // BR-11: one alert per rep, the most severe one wins
    const rank = SEV_RANK[rule.severity];
    if (rank > this.feedbackRank) {
      this.feedbackRank = rank;
      this.state.feedback = { ruleId: rule.rule_id, message: rule.error_message, severity: rule.severity, joints: this.sides(rule)[0] };
    }
    void f;
  }

  private outOfRange(rule: Rule, v: number): boolean {
    return (rule.min_angle != null && v < Number(rule.min_angle)) || (rule.max_angle != null && v > Number(rule.max_angle));
  }

  private checkContinuousRules(f: Frame) {
    const phase = this.state.phase;
    if (phase === "Standing") return;
    for (const r of this.rules) {
      if (r === this.primary || r.phase === "Bottom") continue;
      if (r.phase === "Up") {
        // Up rules describe the top of the movement: keep the best value reached while rising, judge at the end
        if (phase !== "Up") continue;
        const raw = this.ruleAngle(r, f, false);
        this.count(r, Number.isFinite(raw));
        if (!Number.isFinite(raw)) continue;
        const prev = this.upBest.get(r.rule_id);
        const better = r.min_angle != null ? Math.max(prev ?? -Infinity, raw) : Math.min(prev ?? Infinity, raw);
        this.upBest.set(r.rule_id, better);
        continue;
      }
      if (r.phase !== null && r.phase !== phase) continue;
      let ma = this.ruleSmooth.get(r.rule_id);
      if (!ma) this.ruleSmooth.set(r.rule_id, (ma = this.makeSmoother()));
      const raw = this.ruleAngle(r, f, false);
      this.count(r, Number.isFinite(raw));
      if (!Number.isFinite(raw)) continue;
      const v = ma.push(raw, f.t);
      const n = this.outOfRange(r, v) ? (this.persist.get(r.rule_id) ?? 0) + 1 : 0;
      this.persist.set(r.rule_id, n);
      if (n >= this.o.persistFrames) this.violate(r, v, f); // 3 consecutive frames (section 4.6, step 3)
    }
  }

  private judgeBottom(f: Frame) {
    if (this.outOfRange(this.primary, this.minAngle)) this.violate(this.primary, this.minAngle, f);
    for (const r of this.rules) {
      if (r.phase !== "Bottom" || r === this.primary) continue;
      const v = this.bottomSnapshot.get(r.rule_id);
      if (v !== undefined && Number.isFinite(v) && this.outOfRange(r, v)) this.violate(r, v, f);
    }
  }

  private finish(f: Frame, reachedDepth: boolean): CompletedRep {
    const s = this.state;
    if (!reachedDepth) this.violate(this.primary, this.minAngle, f); // partial rep: counted, invalid (BR-01)
    else
      for (const r of this.rules) {
        if (r.phase !== "Up") continue;
        const best = this.upBest.get(r.rule_id);
        if (best !== undefined && this.outOfRange(r, best)) this.violate(r, best, f);
      }
    const certainty = this.o.confidence ? this.judgeCertainty() : null;
    const withheld: WithheldViolation[] = [];
    if (certainty)
      for (const [rule_id, v] of [...this.repViolations.entries()]) {
        const dropped = certainty.dropped.get(rule_id) ?? 0;
        if (certainty.uncertain || dropped > this.o.maxDroppedFraction) {
          withheld.push({ rule_id, severity: v.severity, message: v.message, dropped_fraction: dropped });
          this.repViolations.delete(rule_id);
        }
      }
    const violated = [...this.repViolations.entries()].map(([rule_id, v]) => ({ rule_id, severity: v.severity, message: v.message }));
    const severities = violated.map((v) => v.severity);
    const score = repScore(severities);
    const is_valid = reachedDepth && !severities.includes("High") && !certainty?.uncertain;
    const errors: ErrorIn[] = [...this.repViolations.entries()].map(([rule_id, v]) => ({
      rule_id,
      measured_value: Math.round(v.value * 10) / 10,
      occurred_at: this.errorsAt.get(rule_id) ?? this.o.now().toISOString(),
      feedback_text: v.message,
    }));
    s.reps += 1;
    if (is_valid) s.validReps += 1;
    if (!reachedDepth && !certainty?.uncertain) s.partials += 1;
    if (certainty?.uncertain) s.uncertainReps += 1;
    const rep: CompletedRep = {
      rep_number: s.reps,
      duration_ms: Math.round(f.t - this.repStart),
      min_angle_deg: Math.round(this.minAngle * 10) / 10,
      max_angle_deg: Math.round(Math.min(180, this.maxAngle) * 10) / 10,
      reached_depth: reachedDepth,
      errors,
      score,
      is_valid,
      violated,
    };
    if (this.o.metrics) rep.metrics = computeRepMetrics(this.samples, this.o.metricsOptions);
    if (certainty) {
      rep.certainty = certainty.uncertain ? "uncertain" : "certain";
      rep.confidence = Math.round(certainty.confidence * 100) / 100;
      rep.withheld = withheld;
      rep.coverage = Object.fromEntries([...certainty.dropped.entries()].map(([id, d]) => [id, Math.round((1 - d) * 1000) / 1000]));
    }
    this.reset();
    return rep;
  }

  /** T2: share of dropped frames per rule in this rep, and whether the counting joint itself was unreliable. */
  private judgeCertainty() {
    const dropped = new Map<number, number>();
    for (const [id, c] of this.frameCount) dropped.set(id, c.seen + c.dropped ? c.dropped / (c.seen + c.dropped) : 1);
    const primaryDropped = dropped.get(this.primary.rule_id) ?? 1;
    return {
      dropped,
      uncertain: primaryDropped > this.o.maxDroppedFraction,
      confidence: this.confN ? this.confSum / this.confN : 0,
    };
  }

  /** Back to Standing, dropping everything collected for the current movement. */
  private reset() {
    this.state.phase = "Standing";
    this.minAngle = Infinity;
    this.maxAngle = -Infinity;
    this.repViolations.clear();
    this.errorsAt.clear();
    this.bottomSnapshot.clear();
    this.upBest.clear();
    this.persist.clear();
    this.frameCount.clear();
    this.samples = [];
    this.confSum = 0;
    this.confN = 0;
  }
}
