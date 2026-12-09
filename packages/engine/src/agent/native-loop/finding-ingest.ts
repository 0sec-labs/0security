import type { ToolCall, ToolResult, ToolContext } from "../types.js";
import type { ShadowJournal } from "../journal/shadow.js";
import { FindingHookRegistry, findingPersistence } from "../finding-hooks.js";
import { loopFindingHooks } from "../finding-hooks/loop-ingest.js";
import type { NativeAgentConfig, NativeAgentLoopOptions, NativeAgentState } from "./types.js";

/** The loop values the post-tool finding side effects read. */
export interface FindingIngestHost {
  config: NativeAgentConfig;
  state: NativeAgentState;
  toolCtx: ToolContext;
  db: NativeAgentLoopOptions["db"];
  shadowJournal: ShadowJournal;
  onFindingSaved: NativeAgentLoopOptions["onFindingSaved"];
  onEvent: NativeAgentLoopOptions["onEvent"];
}

/** The one post-save step for a `finding` call: the turn loop runs it after the tool, and the CLI bridge (agent/cli-bridge.ts) after `0 finding add`. */
export type PublishSavedFinding = (call: ToolCall, toolResult: ToolResult) => Promise<void>;

export function createFindingIngest(host: FindingIngestHost) {
  const { config, state, toolCtx, db, shadowJournal, onFindingSaved, onEvent } = host;

  // Loop-level finding hooks (bus event, shadow journal, caller sink, findings tail) run on their own registry
  // right after the `finding` tool result; the executor owns the in-tool hooks (executed PoC, loot).
  const loopFindingHookRegistry = new FindingHookRegistry();
  loopFindingHookRegistry.registerAll(loopFindingHooks({
    suppressFindingEvents: config.suppressFindingEvents, shadowJournal, onFindingSaved, onEvent,
    turn: () => state.turnCount,
  }));

  const publishSavedFinding: PublishSavedFinding = async (call, toolResult) => {
      if (call.name === "finding" && !call.arguments?.id && toolResult.success) {
        const f = toolResult.output as Record<string, unknown> | undefined;
        const input = call.arguments ?? {};
        // The hooks fire only for a new saved record (a dedup merge is skipped); a merge is still journaled.
        const findingId = typeof f?.findingId === "string" ? f.findingId : undefined;
        const saved =
          f?.message === "Finding saved" && findingId
            ? toolCtx.findings.find((x) => x.id === findingId)
            : undefined;
        if (saved) {
          await loopFindingHookRegistry.run("saved", {
            finding: saved, args: input, toolOutput: f ?? {},
            persisted: findingPersistence(toolCtx, db ?? null), ctx: toolCtx, db: db ?? null,
          });
        } else {
          shadowJournal.append({ kind: "finding", finding: { ...(f ?? {}), ...input } });
        }
      }
  };

  return { publishSavedFinding };
}
