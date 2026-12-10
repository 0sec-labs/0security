import type { NativeToolDef } from "../../runtime/types.js";
import { features } from "../../config/features.js";
import { estimateCost } from "../cost.js";
import { NATIVE_REQUEST_PREFLIGHT_BYTES, compactMessagesForRequestPreflight } from "./helpers.js";
import { resolveCompactionThresholds, compactMessagesWithLLM, shouldCompactByTokens } from "./compaction.js";
import type { NativeAgentConfig, NativeAgentLoopOptions, NativeAgentState } from "./types.js";

/** Recent messages kept verbatim by the forced overflow compaction. */
const OVERFLOW_COMPACTION_TAIL = 6;

/** The two counters the loop also advances elsewhere (overflow recovery); they travel in and out by value. */
export interface CompactionCounters {
  compactionCount: number;
  tokensAtLastCompaction: number;
}

/** The loop values the pre-call compaction steps read. `state` is mutated in place, as in run.ts. */
export interface TurnCompactionHost {
  config: NativeAgentConfig;
  state: NativeAgentState;
  runtime: NativeAgentLoopOptions["runtime"];
  onEvent: NativeAgentLoopOptions["onEvent"];
  db: NativeAgentLoopOptions["db"];
  executionSignal: AbortSignal;
  pricingModel: () => string | undefined;
}

export function createTurnCompaction(host: TurnCompactionHost) {
  const { config, state, runtime, onEvent, db, executionSignal, pricingModel } = host;

  /** Token-threshold compaction before the model call. */
  async function compactContextIfNeeded(counters: CompactionCounters): Promise<CompactionCounters> {
    let { compactionCount, tokensAtLastCompaction } = counters;

    // ── Context window compaction (BoxPwnr-inspired), opt-in ──
    // Off unless ZERO_FEATURE_CONTEXT_COMPACTION=1. The byte-based request
    // preflight (preflightCompactRequest) and provider-overflow recovery in the
    // loop are separate and always on: they protect the gateway request limit.
    // Trigger when the LAST model call's prompt exceeded the threshold
    // (`state.lastInputTokens`, default 77k; ZERO_COMPACTION_THRESHOLD), never
    // the cumulative sum over all calls, which says nothing about context size.
    // Allow multiple compactions as context regrows: don't re-compact until the
    // prompt has grown by at least the regrow margin (default 30k) since last compaction.
    //
    // PROMPT-CACHE INTERACTION: this REWRITES history (middle turns collapse
    // into a summary message), which changes the cached prefix and therefore
    // invalidates every message-level cache entry. That is unavoidable — any
    // rewrite of a prefix-matched cache voids it by definition — and it is
    // still the right trade: compaction only fires once the transcript is large
    // enough that carrying it is worse than re-establishing it. Recovery is
    // automatic and needs no bookkeeping here: the pi-ai runtime re-plans breakpoints
    // from the CURRENT message array on every request, so the next call writes a
    // fresh set over the rewritten transcript and the turn after that reads it
    // back. The system prompt + tool schemas keep hitting throughout — compaction
    // never touches them, and they carry their own breakpoint.
    //
    // The threshold itself is measured against total prompt tokens (cache reads
    // included), so a high cache hit rate does not silently defer compaction
    // past the real context limit. See `readCacheUsage` in runtime/prompt-cache.ts.
    // Env-tunable so an operator can match the model's real context window.
    const { threshold: COMPACTION_THRESHOLD, regrow: COMPACTION_REGROW } =
      resolveCompactionThresholds(process.env);
    if (
      features.contextCompaction
      && shouldCompactByTokens({
        lastInputTokens: state.lastInputTokens,
        tokensAtLastCompaction,
        messageCount: state.messages.length,
        threshold: COMPACTION_THRESHOLD,
        regrow: COMPACTION_REGROW,
      })
    ) {
      const beforeCount = state.messages.length;

      // Use LLM-based compaction if we have the runtime, otherwise regex.
      // Default opts preserve the scan loop's original behavior (tail count 10,
      // security-testing summarizer instruction).
      state.messages = (await compactMessagesWithLLM(state.messages, runtime, config.systemPrompt, {
        signal: executionSignal,
        onSummaryUsage: usage => {
          state.totalUsage.inputTokens += usage.inputTokens;
          state.totalUsage.outputTokens += usage.outputTokens;
          state.totalUsage.cachedInputTokens += usage.cachedInputTokens ?? 0;
          config.costLedger?.add(usage, pricingModel());
          state.estimatedCostUsd = estimateCost(state.totalUsage, pricingModel());
        },
      })).messages;

      compactionCount++;
      // The context was just rewritten; the next call re-measures it.
      state.lastInputTokens = 0;
      tokensAtLastCompaction = 0;

      const afterCount = state.messages.length;
      onEvent?.("context_compacted", {
        turn: state.turnCount,
        inputTokens: state.totalUsage.inputTokens,
        messagesBefore: beforeCount,
        messagesAfter: afterCount,
        compactionNumber: compactionCount,
      });
      if (db) {
        db.logEvent({
          scanId: config.scanId,
          stage: config.role,
          eventType: "context_compacted",
          agentRole: config.role,
          payload: {
            turn: state.turnCount,
            inputTokens: state.totalUsage.inputTokens,
            messagesBefore: beforeCount,
            messagesAfter: afterCount,
            compactionNumber: compactionCount,
          },
          timestamp: Date.now(),
        });
      }
    }
    return { compactionCount, tokensAtLastCompaction };
  }

  /** Request-size compaction just before the model call. */
  async function preflightCompactRequest(counters: CompactionCounters, nativeTools: NativeToolDef[]): Promise<CompactionCounters> {
    let { compactionCount, tokensAtLastCompaction } = counters;

    // A large tool result can push the next serialized request over the
    // managed gateway limit before post-turn token compaction runs.
    const preflight = await compactMessagesForRequestPreflight(
      state.messages,
      runtime,
      config.systemPrompt,
      nativeTools,
      NATIVE_REQUEST_PREFLIGHT_BYTES,
      {
        signal: executionSignal,
        onSummaryUsage: usage => {
          state.totalUsage.inputTokens += usage.inputTokens;
          state.totalUsage.outputTokens += usage.outputTokens;
          state.totalUsage.cachedInputTokens += usage.cachedInputTokens ?? 0;
          config.costLedger?.add(usage, pricingModel());
          state.estimatedCostUsd = estimateCost(state.totalUsage, pricingModel());
        },
      },
    );
    if (preflight.compacted) {
      const messagesBefore = state.messages.length;
      state.messages = preflight.messages;
      compactionCount++;
      state.lastInputTokens = 0;
      tokensAtLastCompaction = 0;
      onEvent?.("context_compacted", {
        turn: state.turnCount,
        inputTokens: state.totalUsage.inputTokens,
        messagesBefore,
        messagesAfter: state.messages.length,
        compactionNumber: compactionCount,
        trigger: "request_size_preflight",
        degraded: preflight.degraded,
      });
    }
    return { compactionCount, tokensAtLastCompaction };
  }

  /**
   * Forced summary compaction after the provider rejected the request as too
   * large. Runs regardless of the contextCompaction flag. Returns `compacted:
   * false` when nothing shrank (short transcript), so the caller does not
   * replay an identical request.
   */
  async function compactAfterContextOverflow(counters: CompactionCounters): Promise<CompactionCounters & { compacted: boolean }> {
    const before = state.messages;
    const beforeBytes = Buffer.byteLength(JSON.stringify(before), "utf8");
    const result = await compactMessagesWithLLM(before, runtime, config.systemPrompt, {
      signal: executionSignal,
      preserveTailCount: OVERFLOW_COMPACTION_TAIL,
      onSummaryUsage: usage => {
        state.totalUsage.inputTokens += usage.inputTokens;
        state.totalUsage.outputTokens += usage.outputTokens;
        state.totalUsage.cachedInputTokens += usage.cachedInputTokens ?? 0;
        config.costLedger?.add(usage, pricingModel());
        state.estimatedCostUsd = estimateCost(state.totalUsage, pricingModel());
      },
    });
    if (executionSignal.aborted || Buffer.byteLength(JSON.stringify(result.messages), "utf8") >= beforeBytes) {
      return { ...counters, compacted: false };
    }
    state.messages = result.messages;
    state.lastInputTokens = 0;
    const compactionCount = counters.compactionCount + 1;
    onEvent?.("context_compacted", {
      turn: state.turnCount,
      inputTokens: state.totalUsage.inputTokens,
      messagesBefore: before.length,
      messagesAfter: state.messages.length,
      compactionNumber: compactionCount,
      trigger: "provider_context_overflow",
      degraded: result.degraded,
    });
    return { compactionCount, tokensAtLastCompaction: 0, compacted: true };
  }

  return { compactContextIfNeeded, preflightCompactRequest, compactAfterContextOverflow };
}
