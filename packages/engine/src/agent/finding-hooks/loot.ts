import type { Finding } from "../../shared/index.js";
import type { FindingHook } from "../finding-hooks.js";

/**
 * 0#567: harvest reusable footholds (credentials, tokens, cookies, ...) out of a saved finding's evidence into the
 * loot ledger so the agent can chain them into follow-up requests. No-op when the loot feature is off (`ctx.loot`
 * undefined). Best-effort: a harvest failure never blocks a finding from being saved.
 */
export const lootHarvestHook: FindingHook = {
  id: "loot-harvest",
  phase: "saved",
  order: 200,
  run({ finding, ctx }) {
    try {
      ctx.loot?.harvestFromFinding(finding as Finding);
    } catch {
      /* harvesting is best-effort and must not abort finding */
    }
  },
};
