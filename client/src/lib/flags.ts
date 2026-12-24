/**
 * Feature flags for work that is not validated yet. Every flag is OFF unless it is switched on explicitly on
 * this device, so the shipped behaviour stays exactly the V1 behaviour.
 *
 * Switch one on for testing, in the browser console of the device:
 *   localStorage.setItem("fv:flags", JSON.stringify({ oneEuroFilter: true }))
 * and reload. Remove the key (or set the flag to false) to go back.
 */
export const FLAG_DEFAULTS = {
  /** T1: One-Euro filter instead of the 5-frame moving average for joint angles */
  oneEuroFilter: false,
  /** T2: rule confidence, withheld violations and "uncertain" reps */
  ruleConfidence: false,
  /** T3: tempo and peak angular velocity per rep (kept on the device; not uploaded until the V2 API) */
  repMetrics: false,
  /** T4: keep each set's pose landmarks (never video) on this device, 7 days, max 50 MB; never uploaded */
  landmarkClips: false,
} as const;

export type FlagName = keyof typeof FLAG_DEFAULTS;
const KEY = "fv:flags";

function stored(): Partial<Record<FlagName, unknown>> {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(KEY) : null;
    const v = raw ? JSON.parse(raw) : null;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {}; // unreadable or blocked storage: defaults
  }
}

/** True only when the flag was switched on with the literal value `true`. */
export function flag(name: FlagName): boolean {
  return stored()[name] === true || (FLAG_DEFAULTS[name] as boolean) === true;
}

export function flags(): Record<FlagName, boolean> {
  return Object.fromEntries((Object.keys(FLAG_DEFAULTS) as FlagName[]).map((k) => [k, flag(k)])) as Record<FlagName, boolean>;
}

export function setFlag(name: FlagName, on: boolean): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...stored(), [name]: on }));
  } catch {
    /* storage blocked: the flag stays at its default */
  }
}
