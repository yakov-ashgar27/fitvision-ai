import { afterEach, describe, expect, it } from "vitest";
import { engineOptionsFromFlags } from "../engine/flagOptions";
import { FLAG_DEFAULTS, flag, flags, setFlag } from "./flags";

afterEach(() => localStorage.clear());

describe("feature flags", () => {
  it("are all off by default", () => {
    expect(Object.values(FLAG_DEFAULTS).every((v) => v === false)).toBe(true);
    expect(Object.values(flags()).every((v) => v === false)).toBe(true);
  });
  it("give the V1 engine options when off", () => {
    expect(engineOptionsFromFlags()).toEqual({});
  });
  it("turn on only with the literal value true", () => {
    localStorage.setItem("fv:flags", JSON.stringify({ oneEuroFilter: "yes" }));
    expect(flag("oneEuroFilter")).toBe(false);
    setFlag("oneEuroFilter", true);
    expect(flag("oneEuroFilter")).toBe(true);
    expect(engineOptionsFromFlags().filter).toBe("one-euro");
  });
  it("fall back to defaults when the stored value is unreadable", () => {
    localStorage.setItem("fv:flags", "{not json");
    expect(flag("oneEuroFilter")).toBe(false);
  });
});
