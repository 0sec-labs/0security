import { describe, expect, it } from "vitest";
import { CATALOG, listStrategies } from "../index.js";
import { isVideoStrategyId } from "../multimodal/video.js";

const TIERS = ["open", "closed", "both"];

describe("strategy tiers", () => {
  it("gives every strategy a tier", () => {
    for (const s of listStrategies()) expect(TIERS, `${s.id} has no tier`).toContain(s.tier);
  });
  it("an open strategy has a real apply; a closed one has none", () => {
    for (const s of listStrategies()) {
      // S107 (video) is open but delivered by the runner (local ffmpeg), not a text apply.
      if (s.tier === "open" && s.turns === "single" && !isVideoStrategyId(s.id) && s.id !== "S106" /* web pages are served by the runner */ && s.id !== "S108" /* retry re-sends saved failures */) expect(typeof s.apply, `${s.id} is open but has no apply`).toBe("function");
      // An open multi-turn strategy runs through a scripted attacker instead of a single-turn apply.
      if (s.tier === "open" && s.turns === "multi") expect(s.attacker, `${s.id} is open and multi-turn but names no attacker`).toBeTruthy();
      if (s.tier === "closed") expect(s.apply, `${s.id} is closed but ships an apply`).toBeUndefined();
      if (s.tier === "both") expect(s.apply, `${s.id} is both, so its open starter lives outside apply`).toBeUndefined();
    }
  });
  it("every strategy with a real apply is open", () => {
    for (const s of listStrategies()) if (s.apply) expect(s.tier, s.id).toBe("open");
  });
  it("the catalog generators keep their tiers", () => {
    for (const g of CATALOG) expect(TIERS, g.id).toContain(g.tier);
  });
});
