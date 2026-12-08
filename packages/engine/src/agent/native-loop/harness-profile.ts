import { features } from "../../config/features.js";

/**
 * How much scaffolding the native loop wraps around the model.
 *
 * - `guided` (default): exactly the historical behaviour: budget warnings,
 *   loop/doom-loop nudges, loot re-injection and the "keep going" nudge.
 * - `minimal`: the model gets tools and a passive meter, nothing else. The 100%
 *   cost-ceiling hard stop and the byte-size request preflight are not
 *   scaffolding and stay on in both profiles.
 *
 * Opt-in only (`ZERO_HARNESS_PROFILE=minimal`). There is deliberately no
 * model-tier auto mapping: there is no data yet to say which models need less.
 */
export type HarnessProfile = "minimal" | "guided";

export interface HarnessFlags {
  profile: HarnessProfile;
  /** Soft/hard turn-budget warnings (ZERO_FEATURE_BUDGET_WARNINGS wins when set). */
  turnBudgetWarnings: boolean;
  /** 80% / 90% inference-cost warnings. The 100% ceiling stop is never gated. */
  costWarnings: boolean;
  /** LoopDetector oscillation warnings (ZERO_FEATURE_LOOP_DETECTION wins when set). */
  loopDetector: boolean;
  /** Identical-tool-call doom-loop nudge. */
  doomLoop: boolean;
  /** Re-injecting the known-footholds block (ZERO_FEATURE_LOOT_LEDGER wins when set). */
  lootReinject: boolean;
  /** "You must use your tools" / "Continue" nudge; when off a no-tool reply ends the run. */
  continueNudge: boolean;
  /** Passive per-turn meter line appended to the tool-results message. */
  meter: boolean;
}

export function resolveHarnessProfile(env: Record<string, string | undefined> = process.env): HarnessFlags {
  const profile: HarnessProfile = env["ZERO_HARNESS_PROFILE"]?.trim().toLowerCase() === "minimal" ? "minimal" : "guided";
  const minimal = profile === "minimal";
  // An explicitly set per-feature flag always wins over the profile default.
  const pick = (key: string, featureValue: boolean): boolean => (env[key] !== undefined ? featureValue : !minimal && featureValue);
  return {
    profile,
    turnBudgetWarnings: pick("ZERO_FEATURE_BUDGET_WARNINGS", features.budgetWarnings),
    costWarnings: !minimal,
    loopDetector: pick("ZERO_FEATURE_LOOP_DETECTION", features.loopDetection),
    doomLoop: !minimal,
    lootReinject: pick("ZERO_FEATURE_LOOT_LEDGER", features.lootLedger),
    continueNudge: !minimal,
    meter: minimal,
  };
}

export interface HarnessMeterInput {
  turn: number;
  /** Prompt tokens of the most recent model call (the live context size). */
  contextTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Omitted from the line when unknown. */
  costUsd?: number;
  elapsedMs: number;
}

/** `[harness] turn 4 | context 12840 tokens | total in 41200 out 3100 | $0.1234 | 2.3 min elapsed` */
export function formatHarnessMeter(m: HarnessMeterInput): string {
  const parts = [
    `[harness] turn ${m.turn}`,
    `context ${Math.round(m.contextTokens)} tokens`,
    `total in ${Math.round(m.inputTokens)} out ${Math.round(m.outputTokens)}`,
  ];
  if (m.costUsd !== undefined && Number.isFinite(m.costUsd) && m.costUsd > 0) parts.push(`$${m.costUsd.toFixed(4)}`);
  parts.push(`${(Math.max(0, m.elapsedMs) / 60_000).toFixed(1)} min elapsed`);
  return parts.join(" | ");
}
