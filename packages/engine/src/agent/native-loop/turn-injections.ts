import type { NativeContentBlock } from "../../runtime/types.js";
import { features } from "../../config/features.js";
import { formatHarnessMeter } from "./harness-meter.js";
import type { NativeAgentConfig, NativeAgentState } from "./types.js";

/**
 * The loop values the per-turn additions read or append to. The loop adds
 * nothing around the model but a passive meter: no budget warnings, no loop
 * nudges, no loot re-injection, no "keep going" prompt.
 */
export interface TurnInjectionsHost {
  config: NativeAgentConfig;
  state: NativeAgentState;
  recentToolResultTexts: string[];
  /** Loop start (ms epoch), for the meter's elapsed time. */
  loopStartedAt: number;
  /** The model's context window when the runtime publishes one. */
  contextWindowTokens?: () => number | undefined;
}

export function createTurnInjections(host: TurnInjectionsHost) {
  const { config, state, recentToolResultTexts, loopStartedAt, contextWindowTokens } = host;

  function injectToolResultNotes(toolResultBlocks: NativeContentBlock[]): void {
    // Passive meter: a trailing text block on THIS turn's tool-results message,
    // never the system prompt and never an earlier message, so the cached
    // prefix is untouched.
    const cost = config.costLedger?.totalCostUsd() ?? state.estimatedCostUsd;
    const window = contextWindowTokens?.();
    toolResultBlocks.push({
      type: "text",
      text: formatHarnessMeter({
        turn: state.turnCount,
        contextTokens: state.lastInputTokens,
        ...(window === undefined ? {} : { contextWindowTokens: window }),
        inputTokens: state.totalUsage.inputTokens,
        cachedInputTokens: state.totalUsage.cachedInputTokens,
        outputTokens: state.totalUsage.outputTokens,
        costUsd: cost,
        elapsedMs: Date.now() - loopStartedAt,
      }),
    });
  }

  function injectPostToolGuidance(toolResultBlocks: NativeContentBlock[]): void {
    // Feed the shared recentToolResultTexts buffer when JIT skills are enabled
    // (skill trigger matching needs the full history). The buffer is the
    // same array reference threaded into toolCtx (#458).
    if (!features.jitSkills) return;
    for (const block of toolResultBlocks) {
      if (block.type === "tool_result") {
        recentToolResultTexts.push(block.content);
        if (recentToolResultTexts.length > 20) recentToolResultTexts.shift();
      }
    }
  }

  return { injectToolResultNotes, injectPostToolGuidance };
}
