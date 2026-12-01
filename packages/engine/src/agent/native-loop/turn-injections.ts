import type { NativeContentBlock } from "../../runtime/types.js";
import type { ToolCall } from "../types.js";
import { features } from "../../config/features.js";
import type { LootLedger } from "../loot.js";
import type { DriftMonitor } from "../drift.js";
import type { Rule } from "../rules.js";
import { buildRuleInjection } from "../rules.js";
import { detectPlaybooks, buildPlaybookInjection } from "../playbooks.js";
import { detectDoomLoop, doomLoopNudge } from "../doom-loop.js";
import type { createCostBudgetWarnings } from "../cost-budget-warning.js";
import { estimateCost } from "../cost.js";
import { LoopDetector, PLAYBOOK_MARKER, messagesContainText, BUDGET_WARNING_SOFT, BUDGET_WARNING_HARD, type computeBudgetWarningTurns } from "./loop-detector.js";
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
  driftMonitor: DriftMonitor | undefined;
  loopDetector: LoopDetector;
  recentToolResultTexts: string[];
  toolCallLog: string[];
  costBudgetWarnings: ReturnType<typeof createCostBudgetWarnings>;
  pricingModel: () => string | undefined;
  budgetThresholds: ReturnType<typeof computeBudgetWarningTurns> | undefined;
  budgetWarningsFired: { soft: boolean; hard: boolean };
}

export function createTurnInjections(host: TurnInjectionsHost) {
  const {
    config, state, onEvent, db, loot, driftMonitor, loopDetector, recentToolResultTexts, toolCallLog,
    costBudgetWarnings, pricingModel, budgetThresholds, budgetWarningsFired,
  } = host;

  // Dynamic playbook injection. `playbookInjected` now only records that the
  // FIRST injection has happened (for event labelling); the structured
  // `injectedPlaybookTypes` list is what the block is re-rendered from, so the
  // methodology can be restored after a compaction erases the message.
  let playbookInjected = false;
  let injectedPlaybookTypes: string[] = [];

  // 0#567 — loot-injection cadence. Re-surface the "known footholds"
  // block when the ledger grew since the last injection, or at least every
  // LOOT_REINJECT_INTERVAL turns so a foothold captured early stays in the
  // recent context window even after the original tool result scrolls/compacts
  // away. -1 sentinels force a first injection as soon as loot exists.
  let lastInjectedLootRevision = -1;
  let lastLootInjectionTurn = -1;

  function injectBudgetWarnings(): void {
    for (const warning of costBudgetWarnings(config.costLedger?.totalCostUsd() ?? estimateCost(state.totalUsage, pricingModel()))) {
      state.messages.push({ role: "user", content: [{ type: "text", text: warning.message }] });
      onEvent?.("budget_warning", { turn: state.turnCount, stage: warning.stage, basis: "inference_cost_usd", spent_usd: warning.spentUsd, ceiling_usd: warning.limitUsd });
    }

    // ── Two-stage budget warnings (#408, Strix-inspired) ──
    // Fire before the LLM call on the turn the threshold is reached so
    // the model sees the warning in the SAME planner invocation it
    // would otherwise blow the budget on. Soft fires first when the
    // two thresholds collide (small maxTurns) — see BUDGET_WARNING_*
    // for the soft-then-hard rationale.
    if (features.budgetWarnings && budgetThresholds) {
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

  function injectToolResultNotes(toolResultBlocks: NativeContentBlock[], turnRuleMatches: Rule[]): void {
    // JIT rule injection: push any atomic rules this turn's actions matched into
    // the SAME tool-results message so they reach the agent next turn. Fired once
    // per rule per scan (injectedRuleIds), feature-gated.
    if (turnRuleMatches.length > 0) {
      toolResultBlocks.push({ type: "text", text: buildRuleInjection(turnRuleMatches) });
      const ruleIds = turnRuleMatches.map((rr) => rr.id);
      onEvent?.("rule_injected", { turn: state.turnCount, rules: ruleIds });
      if (db) {
        db.logEvent({
          scanId: config.scanId,
          stage: config.role,
          eventType: "rule_injected",
          agentRole: config.role,
          payload: { turn: state.turnCount, rules: ruleIds },
          timestamp: Date.now(),
        });
      }
    }

    // Doom-loop guard: if the last several tool calls are byte-identical the
    // agent is stuck re-running the same thing (a failing probe, a command that
    // never changes). Inject a one-line nudge into the SAME tool-results message
    // so it lands next turn, then reset the window so it warns once per streak.
    const doom = detectDoomLoop(toolCallLog);
    if (doom.looping && doom.signature) {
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
  }

  function injectPostToolGuidance(toolCalls: ToolCall[], toolResultBlocks: NativeContentBlock[]): void {
    // ── Collect tool result text for playbook detection + skill triggers ──
    // Feed the shared recentToolResultTexts buffer whenever dynamic
    // playbooks need them (pre-injection) OR JIT skills are enabled
    // (skill trigger matching needs the full history). The buffer is the
    // same array reference threaded into toolCtx (#458).
    // The playbook half of this condition used to stop filling the buffer once
    // the one-shot injection had fired. Now that the injection can be re-
    // evaluated (below), the buffer has to keep flowing so a class detected
    // only after deeper recon can still be picked up.
    if (features.dynamicPlaybooks || features.jitSkills) {
      for (const block of toolResultBlocks) {
        if (block.type === "tool_result") {
          recentToolResultTexts.push(block.content);
          if (recentToolResultTexts.length > 20) recentToolResultTexts.shift();
        }
      }
    }

    // ── Dynamic playbook injection at ~30% budget ──
    // After initial reconnaissance, pattern-match tool results to detect
    // vulnerability types and inject targeted methodology playbooks.
    //
    // This block used to be strictly one-shot: a `playbookInjected` latch fired
    // once and the methodology then lived ONLY in the transcript. That made it
    // the one piece of injected guidance that did not survive compaction — a
    // `compactMessagesWithLLM` pass at turn ~25 could silently erase the
    // playbook injected at turn 12, so the feature aimed at long runs lost its
    // content precisely on long runs. Worse for evaluation: whether the
    // methodology was present at the end of a run depended on whether a
    // compaction happened to land after the injection turn, which means an A/B
    // of this flag would partly be measuring compaction timing rather than the
    // feature.
    //
    // Fix follows the loot / plan pattern — re-render from structured state
    // (the detected type list) rather than trusting the message to survive —
    // with one refinement. Loot and plan re-inject on a fixed turn interval and
    // accept duplicate blocks; a playbook block is up to ~3.6k tokens, so
    // periodic duplication would be a real context cost. Instead we re-inject
    // only when the block is ABSENT from the live message window, which is a
    // cheap deterministic check over a bounded array and re-injects exactly
    // when compaction ate it — zero duplicates in the steady state. The default
    // for `dynamicPlaybooks` is deliberately unchanged (still OFF); this makes
    // the mechanism sound so a future A/B measures the feature itself.
    const playbookReady = config.maxTurns === undefined ? recentToolResultTexts.length > 0 : state.turnCount / config.maxTurns >= 0.3;
    if (
      features.dynamicPlaybooks
      && playbookReady
      && recentToolResultTexts.length > 0
    ) {
      const detectedTypes = detectPlaybooks(recentToolResultTexts);
      // Re-inject when the class set changed (deeper recon revealed another
      // vuln class) or when the block is no longer present in the window.
      const typesChanged =
        detectedTypes.join("|") !== injectedPlaybookTypes.join("|");
      const needsReinject =
        detectedTypes.length > 0
        && (typesChanged || !messagesContainText(state.messages, PLAYBOOK_MARKER));
      if (needsReinject) {
        const playbookText = buildPlaybookInjection(detectedTypes);
        if (playbookText) {
          state.messages.push({
            role: "user",
            content: [{ type: "text", text: playbookText }],
          });
          const isFirstInjection = !playbookInjected;
          playbookInjected = true;
          injectedPlaybookTypes = detectedTypes;
          onEvent?.("playbook_injected", {
            turn: state.turnCount,
            types: detectedTypes,
            // Distinguishes the initial injection from a post-compaction
            // restore so the two are separable in run analysis.
            reason: isFirstInjection ? "initial" : typesChanged ? "types_changed" : "restored",
          });
          if (db) {
            db.logEvent({
              scanId: config.scanId,
              stage: config.role,
              eventType: "playbook_injected",
              agentRole: config.role,
              payload: { turn: state.turnCount, types: detectedTypes },
              timestamp: Date.now(),
            });
          }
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

    // ── Task-drift detection ──
    // Deliberately placed alongside loop detection because the two are
    // complementary halves of "the agent has stopped making progress":
    // `loopDetector` catches repetition (same call over and over), this catches
    // divergence (novel activity every turn, none of it on-task). Neither sees
    // the other's failure mode. Deterministic and free — see agent/drift.ts for
    // the signal and, importantly, for what it cannot see.
    if (driftMonitor) {
      driftMonitor.record(toolCalls, "");
      const driftWarning = driftMonitor.detect();
      if (driftWarning) {
        state.messages.push({
          role: "user",
          content: [{ type: "text", text: driftWarning }],
        });
        const driftState = driftMonitor.state;
        onEvent?.("drift_detected", {
          turn: state.turnCount,
          streak: driftState.streak,
          anchorSize: driftState.anchorSize,
          warningsIssued: driftState.warningsIssued,
        });
        if (db) {
          db.logEvent({
            scanId: config.scanId,
            stage: config.role,
            eventType: "drift_detected",
            agentRole: config.role,
            payload: {
              turn: state.turnCount,
              streak: driftState.streak,
              anchorSize: driftState.anchorSize,
            },
            timestamp: Date.now(),
          });
        }
      }
    }

    // ── Loop / oscillation detection ──
    if (features.loopDetection) loopDetector.record(toolCalls);
    const loopWarning = features.loopDetection ? loopDetector.detect() : null;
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
