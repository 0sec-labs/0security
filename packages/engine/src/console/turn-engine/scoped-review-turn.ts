import { runPiHostLoop } from "../../runtime/pi/host-loop.js";
import { isRecoverableOutputCap } from "../../agent/native-loop.js";
import type { ToolCall, ToolResult } from "../../agent/types.js";
import type { NativeContentBlock, NativeRuntimeResult, NativeToolDef } from "../../runtime/types.js";
import { piReviewArgumentError, runPiReviewLoop } from "./pi-review-history.js";
import { describeCaughtError } from "./prompt-and-runtime.js";
import type { ConsoleTurnOutcome } from "./types.js";

type NativeCall = Extract<NativeContentBlock, { type: "tool_use" }>;

interface ScopedReviewHost {
  signal?: AbortSignal;
  allowDraftTools: boolean;
  cancelledToolMessage: string;
  toolCallContractError: string;
  toolsForRound(): NativeToolDef[];
  isPiReviewCatalog(tools: readonly NativeToolDef[]): boolean;
  beforeRequest(): Promise<ConsoleTurnOutcome | undefined>;
  requestPlanner(tools: NativeToolDef[]): Promise<NativeRuntimeResult>;
  recoverDefensivePlanner(result: NativeRuntimeResult): Promise<ConsoleTurnOutcome | "continue">;
  keepOutputCap(result: NativeRuntimeResult, recoverable: boolean): boolean;
  validToolCallIds(calls: readonly NativeCall[]): boolean;
  appendAssistant(result: NativeRuntimeResult): void;
  isTitleMetadata(name: string): boolean | undefined;
  recordTitle(input: Record<string, unknown>): string;
  dispatchTool(call: ToolCall): Promise<ToolResult>;
  recordUndispatched(call: ToolCall, result: ToolResult): void;
  recordResult(call: ToolCall, result: ToolResult): void;
  resultBlock(id: string, result: ToolResult): NativeContentBlock;
  finishToolRound(blocks: NativeContentBlock[]): ConsoleTurnOutcome | undefined;
  end(reason: ConsoleTurnOutcome["stopReason"], error?: string): ConsoleTurnOutcome;
}

/** Pair every accepted Pi call with a host result before completing the round. */
export async function runScopedReviewTurn(host: ScopedReviewHost): Promise<ConsoleTurnOutcome> {
  const { signal, cancelledToolMessage, end, isTitleMetadata, recordTitle, isPiReviewCatalog,
    recoverDefensivePlanner, keepOutputCap, validToolCallIds } = host;
  let outcome: ConsoleTurnOutcome | undefined;
  let continueWithoutTools = false;
  const pending = new Map<string, { block: Extract<NativeContentBlock, { type: "tool_use" }>; result?: ToolResult }>();
  const finishRound = () => {
    if (!pending.size) {
      if (outcome) return { action: "end" as const };
      if (continueWithoutTools) {
        continueWithoutTools = false;
        return { action: "continue" as const };
      }
      return;
    }
    const blocks: NativeContentBlock[] = [];
    for (const { block, result } of pending.values()) {
      if (isTitleMetadata(block.name)) {
        blocks.push({ type: "tool_result", tool_use_id: block.id,
          content: typeof result?.output === "string" ? result.output
            : signal?.aborted ? cancelledToolMessage : "No title recorded.",
          ...(!result?.success ? { is_error: true } : {}) });
        continue;
      }
      const call = { name: block.name, arguments: block.input };
      const settled = result ?? { success: false, output: null, error: signal?.aborted
        ? cancelledToolMessage : piReviewArgumentError(block.name) };
      if (!result) {
        host.recordUndispatched(call, settled);
      }
      // Publish outcomes in provider order, including calls the SDK did not dispatch.
      host.recordResult(call, settled);
      blocks.push(host.resultBlock(block.id, settled));
    }
    pending.clear();
    outcome = host.finishToolRound(blocks);
    return outcome ? { action: "end" as const } : undefined;
  };
  try {
    await runPiReviewLoop({
      async prepareRound() {
        outcome = await host.beforeRequest();
        return outcome === undefined;
      },
      toolsForRound: host.toolsForRound,
      allowDraftTools: host.allowDraftTools,
      signal,
      async request(tools) {
        if (outcome) return;
        if (!isPiReviewCatalog(tools)) {
          outcome = end("error", "The scoped Pi review tool catalog changed outside the review allow-list.");
          return;
        }
        const result = await host.requestPlanner(tools);
        const recoverableOutputCap = isRecoverableOutputCap(result);
        if (result.cancelled || (signal?.aborted && !recoverableOutputCap)) { outcome = end("cancelled"); return; }
        if (result.checkpoint && !recoverableOutputCap) {
          outcome = end("error", "Invalid output-cap checkpoint; refusing incomplete function calls.");
          return;
        }
        if (result.error || result.stopReason === "error") {
          const recovery = await recoverDefensivePlanner(result);
          if (recovery === "continue") {
            continueWithoutTools = true;
            return [];
          }
          outcome = recovery;
          return;
        }
        if (recoverableOutputCap || result.stopReason === "max_tokens") {
          if (keepOutputCap(result, recoverableOutputCap)) {
            continueWithoutTools = true;
            return result.content;
          }
          outcome = end(signal?.aborted ? "cancelled" : "output_cap");
          return;
        }
        const calls = result.content.filter((block): block is Extract<NativeContentBlock, { type: "tool_use" }> => block.type === "tool_use");
        if (calls.some(block => !tools.some(tool => tool.name === block.name)) || !validToolCallIds(calls)) {
          outcome = end("error", host.toolCallContractError);
          return;
        }
        for (const block of calls) {
          pending.set(block.id, { block });
        }
        host.appendAssistant(result);
        if (!calls.length) outcome = end("end_turn");
        return result.content;
      },
      async dispatch(block) {
        const item = pending.get(block.id)!;
        if (isTitleMetadata(block.name)) {
          item.result = signal?.aborted
            ? { success: false, output: cancelledToolMessage }
            : { success: true, output: recordTitle(block.input) };
          return item.result;
        }
        const call = { name: block.name, arguments: block.input };
        item.result = await host.dispatchTool(call);
        return item.result;
      },
      finishRound,
    });
  } catch (error) {
    finishRound();
    outcome ??= signal?.aborted ? end("cancelled") : end("error", describeCaughtError(error));
  }
  const final = outcome ?? end(signal?.aborted ? "cancelled" : "error", "Pi review loop stopped without a terminal response.");
  return final;
}

/** Keep mixed tool rounds in the Pi turn lifecycle while the host settles each call. */
export async function runMixedConsoleRounds(
  rounds: AsyncGenerator<() => Promise<void>, ConsoleTurnOutcome>, usePi: boolean,
): Promise<ConsoleTurnOutcome> {
  if (!usePi) {
    for (;;) {
      const round = await rounds.next();
      if (round.done) return round.value;
      await round.value();
    }
  }
  let finishRound: (() => Promise<void>) | undefined;
  let outcome: ConsoleTurnOutcome | undefined;
  try {
    await runPiHostLoop({
      async prepareRound() {
        const round = await rounds.next();
        if (round.done) {
          outcome = round.value;
          return false;
        }
        finishRound = round.value;
        return true;
      },
      // The host owns mixed-catalog dispatch and validates each call as authority changes.
      toolsForRound: () => [],
      request: async () => [],
      dispatch: async () => ({ success: false }),
      async finishRound() {
        if (!finishRound) return { action: "end" };
        const settle = finishRound;
        finishRound = undefined;
        await settle();
        return { action: "continue" };
      },
    });
    if (!outcome) throw new Error("The Pi console loop stopped before recording a turn outcome.");
    return outcome;
  } finally {
    await rounds.return(outcome!);
  }
}
