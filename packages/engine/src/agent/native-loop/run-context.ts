import type { ToolContext } from "../types.js";
import { ToolHealthTracker } from "../tool-health.js";
import type { LootLedger } from "../loot.js";
import { eventBus } from "../../events/bus.js";
import { executedPocForScan } from "../../executed-poc/run.js";
import type { NativeAgentConfig, NativeAgentLoopOptions } from "./types.js";

/** What the ToolContext is built from; nothing here is written back. */
export interface ToolContextHost {
  config: NativeAgentConfig;
  runtime: NativeAgentLoopOptions["runtime"];
  db: NativeAgentLoopOptions["db"];
  loot: LootLedger | undefined;
}

export function createToolContext(host: ToolContextHost): ToolContext {
  const { config, runtime, db, loot } = host;

  const toolCtx: ToolContext = {
    target: config.target,
    scanId: config.scanId,
    role: config.role,
    consoleSession: config.consoleSession,
    approvals: config.approvals,
    approveTool: config.approveTool,
    workerPolicy: config.workerPolicy,
    diffScopedReview: config.role === "review" && config.singleAgent === true,
    reviewDiffBase: config.reviewDiffBase,
    delegationSystemPrompt: config.delegationSystemPrompt ?? config.systemPrompt,
    findings: [],
    attackResults: [],
    targetInfo: {},
    scopePath: config.scopePath,
    workspaceIdentity: config.workspaceIdentity,
    persistFindings: db !== null || !!config.persistDelegatedFinding,
    executedPoc: executedPocForScan(config.scanId, config.executedPoc),
    persistDelegatedFinding: config.persistDelegatedFinding,
    updateDelegatedFinding: config.updateDelegatedFinding,
    authConfig: config.authConfig,
    agentMessaging: config.agentMessaging,
    workerTree: config.workerTree,
    workerFindings: config.workerTree ? config.workerFindings : undefined,
    webSearchEnabled: config.webSearchEnabled,
    loot,
    // Thread the shared cost ledger + ceiling onto the tool context so the
    // spawn_agent / spawn_agents handlers can charge spawned subagents against
    // the SAME scan-wide ledger and ceiling as this session (closing the
    // off-ledger gap where subagent spend escaped the ceiling entirely).
    costLedger: config.costLedger,
    requirePricedUsage: config.requirePricedUsage,
    costCeilingUsd: config.costCeilingUsd,
    get modelPin() { return { provider: runtime.resolvedProvider?.(), model: runtime.resolvedModel?.() }; },
    get costModel() { return runtime.resolvedModel?.() || config.costModel; },
    // Tool-health aggregator (0#tool-reliability). Shared across the scan so
    // the end-of-run summary sees every tool skip/failure; each NEW distinct
    // event also fans out on the bus as `tool_health`.
    toolHealth: new ToolHealthTracker({
      emit: (event) => {
        eventBus.emit("tool_health", {
          tool: event.tool,
          category: event.category,
          message: event.message,
          ...(event.remedy ? { remedy: event.remedy } : {}),
          count: event.count,
        });
      },
    }),
  };

  return toolCtx;
}
