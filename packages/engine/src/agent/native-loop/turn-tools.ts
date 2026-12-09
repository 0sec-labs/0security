import { hasListedPiWorkspaceReads, hasPiWorkspaceEditSchema, isListedWorkspaceEditPath, isPiWorkspaceRead, validPiWorkspaceEdit, validPiWorkspaceRead, violatesWorkspaceToolSelection, workspaceEditPaths } from "../tools/workspace-arguments.js";
import { validPiOperatorQuestion } from "../tools/agent-args.js";
import { validPiFindingInput } from "../tools/findings.js";
import { validPiWebSearch } from "../tools/recon.js";
import { validPiSkillLoad } from "../tools/skills.js";
import { piCodeIndexReadSchemas } from "../tools/code-index.js";
import type { NativeContentBlock, NativeToolDef } from "../../runtime/types.js";
import type { ToolCall, ToolResult } from "../types.js";
import type { ToolExecutor } from "../tools.js";
import { features } from "../../config/features.js";
import type { LootLedger } from "../loot.js";
import type { ShadowJournal } from "../journal/shadow.js";
import type { maybeCreateTrustGraphSession } from "../trust-graph-runtime.js";
import { eventBus } from "../../events/bus.js";
import { toolCallPreview } from "../tool-preview.js";
import { newCorrelationId, buildToolCallLogEntry, type ToolCallLogEntry } from "../action-log.js";
import { shouldHarvestLoot, toolFailureText } from "./helpers.js";
import type { createFindingIngest } from "./finding-ingest.js";
import type { NativeAgentLoopOptions, NativeAgentState } from "./types.js";

type TurnTelemetry = Parameters<NonNullable<NativeAgentLoopOptions["onTurn"]>>[4];

/**
 * The loop values tool execution reads or appends to. The shared arrays, sets and
 * the state object are mutated in place, exactly as the closures in run.ts did.
 */
export interface TurnToolsHost {
  state: NativeAgentState;
  defensiveReview: boolean;
  onToolUpdate: NativeAgentLoopOptions["onToolUpdate"];
  executor: ToolExecutor;
  executionSignal: AbortSignal;
  shadowJournal: ShadowJournal;
  loot: LootLedger | undefined;
  trustGraph: ReturnType<typeof maybeCreateTrustGraphSession>;
  publishSavedFinding: ReturnType<typeof createFindingIngest>["publishSavedFinding"];
}

const hostValidatedWorkerTools = new Map([
  ["finding", "finding"],
  ["report_status", "worker status"],
  ["check_messages", "worker inbox"],
  ["send_message", "worker message"],
]);

function isPiDefensiveWorkerTool(name: string): boolean {
  return hostValidatedWorkerTools.has(name) || name === "load_skill" || name === "web_search" || name === "ask_operator" || piCodeIndexReadSchemas.has(name);
}

function workerToolLabel(name: string): string {
  const hostLabel = hostValidatedWorkerTools.get(name);
  if (hostLabel) return hostLabel;
  if (name === "bash") return "workspace read";
  if (name === "str_replace") return "workspace edit";
  if (name === "load_skill") return "skill lookup";
  if (name === "web_search") return "web search";
  if (name === "ask_operator") return "operator question";
  return "code index lookup";
}

function acceptsWorkerInput(block: Extract<NativeContentBlock, { type: "tool_use" }>, definition: NativeToolDef): boolean {
  if (block.name === "finding") return validPiFindingInput(block.input);
  if (hostValidatedWorkerTools.has(block.name)) return true;
  if (block.name === "load_skill") return validPiSkillLoad(block.input, definition);
  if (block.name === "web_search") return validPiWebSearch(block.input);
  if (block.name === "ask_operator") return validPiOperatorQuestion(block.input);
  return piCodeIndexReadSchemas.get(block.name)?.safeParse(block.input).success === true;
}

// Keep the existing host validation and result messages for these tools.
function workerToolParameters(tool: NativeToolDef) {
  return hostValidatedWorkerTools.has(tool.name)
    ? { type: "object" as const, properties: {}, additionalProperties: true }
    : tool.input_schema;
}

export function createTurnTools(host: TurnToolsHost) {
  const {
    state, defensiveReview, onToolUpdate, executor, executionSignal, shadowJournal, loot, trustGraph,
    publishSavedFinding,
  } = host;

  /** One turn's tool calls, run serially in model order; results are appended to the passed collections. */
  function prepareToolRound(
    toolUseBlocks: Extract<NativeContentBlock, { type: "tool_use" }>[],
    offeredTools: readonly NativeToolDef[],
    toolCalls: ToolCall[],
    toolResults: ToolResult[],
    toolResultBlocks: NativeContentBlock[],
    actionLog: ToolCallLogEntry[],
    textContent: string,
    turnTelemetry: TurnTelemetry,
    skillScopeWithdrawn?: () => boolean,
  ) {
    const offeredByName = new Map(offeredTools.map(tool => [tool.name, tool]));
    const executeBlock = async (block: (typeof toolUseBlocks)[number], denied?: string) => {
      const call: ToolCall = { name: block.name, arguments: block.input };
      toolCalls.push(call);
      onToolUpdate?.(state.turnCount, toolCalls, toolResults, textContent, turnTelemetry);
      // Correlation id for this single invocation — threaded into the executor
      // so any `tool_artifact` it persists carries the same key, and recorded
      // on the action-log entry below.
      const correlationId = newCorrelationId();
      const toolStartedAt = Date.now();

      // Bus event: tool_call_started. `args_preview` is a short, safe
      // rendering of the tool invocation suitable for dashboard UI.
      let argsPreview: string;
      try {
        argsPreview = toolCallPreview(call).slice(0, 200);
      } catch {
        argsPreview = block.name;
      }
      eventBus.emit("tool_call_started", {
        tool: block.name,
        turn: state.turnCount,
        args_preview: argsPreview,
        ts: toolStartedAt,
      });

      // Shadow journal: record the tool call (#494). `block.id` is the native
      // tool_use id; reuse it as the callId so the matching tool_result entry
      // joins to this call during rehydration.
      shadowJournal.append({
        kind: "tool_call",
        tool: block.name,
        arguments: block.input as Record<string, unknown>,
        turn: state.turnCount,
        callId: block.id,
      });

      let dispatchError = denied;
      if (!dispatchError && defensiveReview) {
        if (executionSignal.aborted) dispatchError = "Tool call cancelled before dispatch.";
        else if (!offeredByName.has(block.name)) dispatchError = "The tool is unavailable in this round.";
        else if (block.name === "load_skill" && skillScopeWithdrawn?.()) dispatchError = "The scoped skill allow-list is unavailable.";
        else if (violatesWorkspaceToolSelection(call, offeredByName.get(block.name))) {
          dispatchError = "The workspace command or path is outside the offered allow-list.";
        }
      }
      const toolResult: ToolResult = dispatchError
        ? { success: false, output: null, error: dispatchError }
        : await executor.execute(call, { correlationId, signal: executionSignal });
      const toolEndedAt = Date.now();
      // Normalize a failed result to a NON-EMPTY, informative reason at the
      // source (see the direct-driver path above): folds any captured exit
      // code / stdout tail into `error` so the model, the action log, the
      // shadow journal, the bus event, and the operator's TUI card all carry
      // the real failure detail instead of an empty/`unknown` placeholder.
      if (!toolResult.success) toolResult.error = toolFailureText(block.name, toolResult);
      toolResults.push(toolResult);
      onToolUpdate?.(state.turnCount, toolCalls, toolResults, textContent, turnTelemetry);
      actionLog.push(
        buildToolCallLogEntry({
          call,
          correlationId,
          startedAt: toolStartedAt,
          endedAt: toolEndedAt,
          result: { success: toolResult.success, error: toolResult.error },
        }),
      );

      // Shadow journal: record the tool result (#494). Large outputs are
      // sidecarred by the writer; here we only attach the raw output and let
      // the writer's threshold logic decide. Errors are recorded too.
      shadowJournal.append({
        kind: "tool_result",
        tool: block.name,
        ok: toolResult.success,
        ...(toolResult.success ? { output: toolResult.output } : { error: toolResult.error }),
        turn: state.turnCount,
        callId: block.id,
      });

      // Bus event: tool_call_completed.
      eventBus.emit("tool_call_completed", {
        tool: block.name,
        turn: state.turnCount,
        duration_ms: toolEndedAt - toolStartedAt,
        status: toolResult.success ? "ok" : "error",
        // `toolResult.error` is normalized non-empty on failure above; this
        // `??` is now purely defensive and stays honest, never "unknown".
        ...(toolResult.success ? {} : { error: toolResult.error ?? `${block.name} failed without an error message` }),
        ts: toolEndedAt,
      });

      // Bus event: finding_ingested — fires whenever the agent successfully
      // saves a finding so downstream sinks (cloud relay, dashboard) see the
      // finding at creation time rather than waiting for the final report.
      // `input.confidence` is the hybrid value the `finding` tool
      // stamped back onto the call args (LLM self-report clamped UP to a
      // PoC-status floor — see agent/finding-confidence.ts), not the raw
      // LLM-reported number.
      await publishSavedFinding(call, toolResult);

      // Preserve tool output exactly as returned when serializing model context.
      const resultContent = toolResult.success
        ? JSON.stringify(toolResult.output)
        : `Error: ${toolResult.error}`;
      // 0#567 — harvest reusable footholds from evidence-bearing tool
      // results into the loot ledger. Done on the raw output and only for tools whose
      // output reflects target data — never our own trusted bookkeeping
      // results (finding). Best-effort:
      // a harvest failure must never abort the agent loop.
      if (loot && toolResult.success && shouldHarvestLoot(block.name)) {
        try {
          const harvested = loot.harvest(resultContent, block.name, state.turnCount);
          // 0#771 — if any newly-harvested value matches a credential a
          // PRIOR scan recovered from a DIFFERENT source target, that's a
          // cross-target reuse → emit a `credential_shared` journal entry. No-op
          // when trustGraph is not opted in. Best-effort: never abort the loop.
          if (trustGraph && harvested.length > 0) {
            try {
              trustGraph.noteHarvest(harvested, state.turnCount);
            } catch {
              /* credential_shared emit is best-effort */
            }
          }
        } catch {
          /* harvesting is best-effort */
        }
      }
      toolResultBlocks.push({
        type: "tool_result",
        tool_use_id: block.id,
        content: resultContent,
        is_error: !toolResult.success,
      });
    };

    const editTool = offeredTools.find(tool => tool.name === "str_replace");
    const hasWorkspaceEdits = workspaceEditPaths(editTool) !== undefined
      || hasPiWorkspaceEditSchema(editTool?.input_schema.properties.path);
    const hasListedReads = hasListedPiWorkspaceReads(offeredTools.find(tool => tool.name === "bash")?.input_schema.properties.command);
    const supportsTool = (name: string) => isPiDefensiveWorkerTool(name)
      || (hasWorkspaceEdits && name === "str_replace") || (hasListedReads && name === "bash");
    const scopedCatalog = offeredTools.every(tool => supportsTool(tool.name));
    const piBlocks = scopedCatalog ? toolUseBlocks : toolUseBlocks.filter(block =>
      supportsTool(block.name)
      || (block.name === "str_replace" && isListedWorkspaceEditPath(block.input.path))
      || isPiWorkspaceRead({ name: block.name, arguments: block.input }));
    const scheduledBlocks = new Set(piBlocks);
    const scheduledNames = new Set(piBlocks.map(block => block.name));
    const piTools = offeredTools.filter(tool => supportsTool(tool.name) || scheduledNames.has(tool.name));
    if (!defensiveReview || piBlocks.length === 0) {
      return {
        async execute() {
          for (const block of toolUseBlocks) {
            await executeBlock(block);
          }
        },
      };
    }

    const rejected = (block: (typeof toolUseBlocks)[number]) => {
      if (executionSignal.aborted) return "Tool call cancelled before dispatch.";
      if (!piTools.some(tool => tool.name === block.name)) return "The tool is unavailable in this round.";
      return `Pi rejected the ${workerToolLabel(block.name)} arguments.`;
    };
    const executePendingBlock = (block: (typeof toolUseBlocks)[number]) => {
      if (scheduledBlocks.has(block)) return executeBlock(block, rejected(block));
      return executeBlock(block);
    };
    let next = 0;
    let failure: { error: unknown } | undefined;
    const piRound = {
      tools: piTools,
      blocks: piBlocks,
      parameters: workerToolParameters,
      rejection: (block: (typeof toolUseBlocks)[number], definition: NativeToolDef) => {
        let valid: boolean;
        switch (block.name) {
          case "bash": valid = validPiWorkspaceRead(block, definition); break;
          case "str_replace": valid = validPiWorkspaceEdit(block, definition); break;
          default: valid = acceptsWorkerInput(block, definition);
        }
        return !executionSignal.aborted && valid ? undefined : rejected(block);
      },
      async dispatch(block: (typeof toolUseBlocks)[number]) {
        if (failure) return { success: false };
        try {
          // Preserve provider order around host calls and calls Pi skipped.
          while (toolUseBlocks[next] && toolUseBlocks[next]?.id !== block.id) {
            const skipped = toolUseBlocks[next++]!;
            await executePendingBlock(skipped);
          }
          if (!toolUseBlocks[next]) throw new Error("Pi dispatched an unexpected worker call.");
          next++;
          await executeBlock(block);
          return { success: toolResults.at(-1)?.success === true };
        } catch (error) {
          failure = { error };
          return { success: false };
        }
      },
      async finish() {
        if (failure) throw failure.error;
        for (const block of toolUseBlocks.slice(next)) await executePendingBlock(block);
      },
    };
    return { piRound };
  }

  return { prepareToolRound };
}
