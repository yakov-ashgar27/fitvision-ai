/** Maps the device's feature flags to engine options. With every flag off this returns {} (V1 behaviour). */
import { FlagName, flags } from "../lib/flags";
import type { EngineOptions } from "./engine";

export function engineOptionsFromFlags(f: Record<FlagName, boolean> = flags()): EngineOptions {
  const o: EngineOptions = {};
  if (f.oneEuroFilter) o.filter = "one-euro";
  if (f.ruleConfidence) o.confidence = true;
  if (f.repMetrics) o.metrics = true;
  return o;
}
