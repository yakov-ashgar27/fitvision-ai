import { afterEach, describe, expect, it } from "vitest";
import { engineOptionsFromFlags } from "../engine/flagOptions";
import { FLAG_DEFAULTS, flag, flags, setFlag } from "./flags";

afterEach(() => localStorage.clear());

const ALL_OFF = { oneEuroFilter: false, ruleConfidence: false, repMetrics: false, landmarkClips: false };

describe("feature flags", () => {
  it("default: T1-T3 on for everyone, T4 (landmark clips) off", () => {
    expect(FLAG_DEFAULTS).toEqual({ oneEuroFilter: true, ruleConfidence: true, repMetrics: true, landmarkClips: false });
    expect(flags()).toEqual(FLAG_DEFAULTS);
    expect(engineOptionsFromFlags()).toEqual({ filter: "one-euro", confidence: true, metrics: true });
  });
  it("all off on a device gives the V1 engine options", () => {
    localStorage.setItem("fv:flags", JSON.stringify(ALL_OFF));
    expect(engineOptionsFromFlags()).toEqual({});
  });
  it("a stored boolean overrides the default, both ways", () => {
    setFlag("ruleConfidence", false);
    expect(flag("ruleConfidence")).toBe(false);
    setFlag("landmarkClips", true);
    expect(flag("landmarkClips")).toBe(true);
    expect(flag("oneEuroFilter")).toBe(true); // untouched flags keep their default
  });
  it("a non-boolean stored value is ignored", () => {
    localStorage.setItem("fv:flags", JSON.stringify({ oneEuroFilter: "no", landmarkClips: "yes" }));
    expect(flag("oneEuroFilter")).toBe(true);
    expect(flag("landmarkClips")).toBe(false);
  });
  it("fall back to defaults when the stored value is unreadable", () => {
    localStorage.setItem("fv:flags", "{not json");
    expect(flags()).toEqual(FLAG_DEFAULTS);
  });
});
