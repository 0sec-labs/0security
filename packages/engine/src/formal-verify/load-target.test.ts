import { describe, expect, it } from "vitest";
import { loadFormalTarget } from "./load-target.js";

describe("loadFormalTarget variant validation", () => {
  it("accepts default, vulnerable, and patched variants", () => {
    expect(loadFormalTarget(undefined, { demo: true }).variant).toBe("vulnerable");
    expect(loadFormalTarget(undefined, { demo: true, variant: "vulnerable" }).variant).toBe("vulnerable");
    expect(loadFormalTarget(undefined, { demo: true, variant: "patched" }).variant).toBe("patched");
  });

  it("rejects unknown variant names", () => {
    expect(() => loadFormalTarget(undefined, { demo: true, variant: "patchedd" })).toThrow(
      /unknown formal variant: patchedd.*vulnerable, patched/,
    );
  });
});
