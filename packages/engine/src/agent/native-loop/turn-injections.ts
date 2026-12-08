import type { NativeContentBlock } from "../../runtime/types.js";
import type { ToolCall } from "../types.js";
import { features } from "../../config/features.js";
import type { LootLedger } from "../loot.js";
import { detectDoomLoop, doomLoopNudge } from "../doom-loop.js";
import type { createCostBudgetWarnings } from "../cost-budget-warning.js";
import { estimateCost } from "../cost.js";
import { formatHarnessMeter, type HarnessFlags } from "./harness-profile.js";
import { LoopDetector, BUDGET_WARNING_SOFT, BUDGET_WARNING_HARD, type computeBudgetWarningTurns } from "./loop-detector.js";
import type { NativeAgentConfig, NativeAgentLoopOptions, NativeAgentState } from "./types.js";

/**
 * The loop values the per-turn guidance reads or appends to. The shared arrays and
 * objects are mutated in place, exactly as the closures in run.ts did.
 */
export interface TurnInjectionsHost {
  config: NativeAgentConfig;
  state: NativeAgentState;
  onEvent: NativeAgentLoopOptions["onEvent"];
  db: NativeAgentLoopOptions["db"];
  loot: LootLedger | undefined;
  loopDetector: LoopDetector;
  recentToolResultTexts: string[];
  toolCallLog: string[];
  costBudgetWarnings: ReturnType<typeof createCostBudgetWarnings>;
  pricingModel: () => string | undefined;
  budgetThresholds: ReturnType<typeof computeBudgetWarningTurns> | undefined;
  budgetWarningsFired: { soft: boolean; hard: boolean };
  harness: HarnessFlags;
  /** Loop start (ms epoch), for the meter's elapsed time. */
  loopStartedAt: number;
}

export function createTurnInjections(host: TurnInjectionsHost) {
  const {
    config, state, onEvent, db, loot, loopDetector, recentToolResultTexts, toolCallLog,
    costBudgetWarnings, pricingModel, budgetThresholds, budgetWarningsFired, harness, loopStartedAt,
  } = host;

  // 0#567 — loot-injection cadence. Re-surface the "known footholds"
  // block when the ledger grew since the last injection, or at least every
  // LOOT_REINJECT_INTERVAL turns so a foothold captured early stays in the
  // recent context window even after the original tool result scrolls/compacts
  // away. -1 sentinels force a first injection as soon as loot exists.
  let lastInjectedLootRevision = -1;
  let lastLootInjectionTurn = -1;

  function injectBudgetWarnings(): void {
    if (harness.costWarnings) for (const warning of costBudgetWarnings(config.costLedger?.totalCostUsd() ?? estimateCost(state.totalUsage, pricingModel()))) {
      state.messages.push({ role: "user", content: [{ type: "text", text: warning.message }] });
      onEvent?.("budget_warning", { turn: state.turnCount, stage: warning.stage, basis: "inference_cost_usd", spent_usd: warning.spentUsd, ceiling_usd: warning.limitUsd });
    }

    // ── Two-stage budget warnings (#408, Strix-inspired) ──
    // Fire before the LLM call on the turn the threshold is reached so
    // the model sees the warning in the SAME planner invocation it
    // would otherwise blow the budget on. Soft fires first when the
    // two thresholds collide (small maxTurns) — see BUDGET_WARNING_*
    // for the soft-then-hard rationale.
    if (harness.turnBudgetWarnings && budgetThresholds) {
      if (!budgetWarningsFired.soft && state.turnCount >= budgetThresholds.soft) {
        budgetWarningsFired.soft = true;
        state.messages.push({
          role: "user",
          content: [{ type: "text", text: BUDGET_WARNING_SOFT }],
        });
        onEvent?.("budget_warning", {
          turn: state.turnCount,
          stage: "soft",
          maxTurns: config.maxTurns,
        });
      }
      if (!budgetWarningsFired.hard && state.turnCount >= budgetThresholds.hard) {
        budgetWarningsFired.hard = true;
        state.messages.push({
          role: "user",
          content: [{ type: "text", text: BUDGET_WARNING_HARD }],
        });
        onEvent?.("budget_warning", {
          turn: state.turnCount,
          stage: "hard",
          maxTurns: config.maxTurns,
        });
      }
    }
  }

  function injectToolResultNotes(toolResultBlocks: NativeContentBlock[]): void {
    // Doom-loop guard: if the last several tool calls are byte-identical the
    // agent is stuck re-running the same thing (a failing probe, a command that
    // never changes). Inject a one-line nudge into the SAME tool-results message
    // so it lands next turn, then reset the window so it warns once per streak.
    const doom = harness.doomLoop ? detectDoomLoop(toolCallLog) : undefined;
    if (doom?.looping && doom.signature) {
      toolResultBlocks.push({ type: "text", text: `[0] ${doomLoopNudge(doom.signature, doom.count ?? 0)}` });
      onEvent?.("doom_loop", { turn: state.turnCount, signature: doom.signature, count: doom.count ?? 0 });
      if (db) {
        db.logEvent({
          scanId: config.scanId,
          stage: config.role,
          eventType: "doom_loop",
          agentRole: config.role,
          payload: { turn: state.turnCount, count: doom.count ?? 0 },
          timestamp: Date.now(),
        });
      }
      toolCallLog.length = 0;
    }

    // Passive meter (minimal profile). A trailing text block on THIS turn's
    // tool-results message: never the system prompt, never an earlier message,
    // so the cached prefix is untouched.
    if (harness.meter) {
      const cost = config.costLedger?.totalCostUsd() ?? state.estimatedCostUsd;
      toolResultBlocks.push({
        type: "text",
        text: formatHarnessMeter({
          turn: state.turnCount,
          contextTokens: state.lastInputTokens,
          inputTokens: state.totalUsage.inputTokens,
          outputTokens: state.totalUsage.outputTokens,
          costUsd: cost,
          elapsedMs: Date.now() - loopStartedAt,
        }),
      });
    }
  }

  function injectPostToolGuidance(toolCalls: ToolCall[], toolResultBlocks: NativeContentBlock[]): void {
    // ── Collect tool result text for skill triggers ──
    // Feed the shared recentToolResultTexts buffer when JIT skills are enabled
    // (skill trigger matching needs the full history). The buffer is the
    // same array reference threaded into toolCtx (#458).
    if (features.jitSkills) {
      for (const block of toolResultBlocks) {
        if (block.type === "tool_result") {
          recentToolResultTexts.push(block.content);
          if (recentToolResultTexts.length > 20) recentToolResultTexts.shift();
        }
      }
    }

    // ── Known-footholds (loot) injection (0#567) ──
    // Re-surface captured footholds so the agent reuses them to chain to
    // higher impact. The block is re-rendered from the structured ledger (not
    // the original tool result), so it survives context compaction. Throttled:
    // inject when the ledger grew since the last injection, OR at least every
    // LOOT_REINJECT_INTERVAL turns — that keeps an early credential in the
    // recent window without re-pushing identical text every single turn.
    const LOOT_REINJECT_INTERVAL = 3;
    if (
      loot
      && harness.lootReinject
      && loot.size > 0
      && (loot.revision !== lastInjectedLootRevision
        || state.turnCount - lastLootInjectionTurn >= LOOT_REINJECT_INTERVAL)
    ) {
      const lootText = loot.render({ limit: 12 });
      if (lootText) {
        state.messages.push({
          role: "user",
          content: [{ type: "text", text: lootText }],
        });
        lastInjectedLootRevision = loot.revision;
        lastLootInjectionTurn = state.turnCount;
        onEvent?.("loot_injected", {
          turn: state.turnCount,
          count: loot.size,
          revision: loot.revision,
        });
        if (db) {
          db.logEvent({
            scanId: config.scanId,
            stage: config.role,
            eventType: "loot_injected",
            agentRole: config.role,
            payload: { turn: state.turnCount, count: loot.size, revision: loot.revision },
            timestamp: Date.now(),
          });
        }
      }
    }

    // ── Loop / oscillation detection ──
    if (harness.loopDetector) loopDetector.record(toolCalls);
    const loopWarning = harness.loopDetector ? loopDetector.detect() : null;
    if (loopWarning) {
      // Inject warning into the conversation so the model sees it next turn
      state.messages.push({
        role: "user",
        content: [{ type: "text", text: loopWarning }],
      });
      onEvent?.("loop_detected", { turn: state.turnCount });
    }
  }

  return { injectBudgetWarnings, injectToolResultNotes, injectPostToolGuidance };
}
