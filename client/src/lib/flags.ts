/**
 * Feature flags. Since 24.12.2026 (owner's approval) T1, T2 and T3 are ON by default for everyone; T4 (landmark
 * clips) stays OFF until it has a user-facing purpose and a notice to the user.
 *
 * Any flag can be overridden on one device, in the browser console, then reload:
 *   localStorage.setItem("fv:flags", JSON.stringify({ ruleConfidence: false }))
 * A stored true/false wins over the default; remove the key to go back to the defaults.
 * All flags false = exactly the V1 behaviour (golden.test.ts, e2e/p0-flags.spec.ts).
 */
export const FLAG_DEFAULTS = {
  /** T1: One-Euro filter instead of the 5-frame moving average for joint angles */
  oneEuroFilter: true,
  /** T2: rule confidence, withheld violations and "uncertain" reps */
  ruleConfidence: true,
  /** T3: tempo and peak angular velocity per rep (kept on the device; not uploaded until the V2 API) */
  repMetrics: true,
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

/** A stored true/false on this device wins; anything else (absent, unreadable, not a boolean) means the default. */
export function flag(name: FlagName): boolean {
  const v = stored()[name];
  return typeof v === "boolean" ? v : (FLAG_DEFAULTS[name] as boolean);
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
