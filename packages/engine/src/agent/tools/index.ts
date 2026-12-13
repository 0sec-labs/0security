/**
 * Tool registry barrel (0#611).
 *
 * Assembles the canonical `TOOL_DEFINITIONS` map from the per-domain
 * definition modules. Splitting the old 600-line object literal into
 * per-domain files lets parallel feature PRs (scanner #585, WAF #590,
 * access-control #586, …) edit disjoint files instead of all serializing on
 * one merge-conflict chokepoint.
 *
 * `agent/tools.ts` imports + re-exports `TOOL_DEFINITIONS` and
 * `SCANNER_TOOL_NAMES` from here, so every existing `./tools.js` importer is
 * unaffected.
 */
import { features as featureFlags } from "../../config/features.js";
import { filterWorkflowAgentTools } from "../../workflow-execution-policy.js";
import { packToolNames } from "../toolset.js";
import type { ToolDefinition } from "../types.js";
import { reconToolDefinitions, webSearchToolDefinition } from "./recon.js";
import { findingsToolDefinitions } from "./findings.js";
import { systemToolDefinitions } from "./system.js";
import { skillsToolDefinitions } from "./skills.js";
import { askOperatorToolDefinitions } from "./ask-operator.js";
import { codeIndexToolDefinitions } from "./code-index.js";

// Every per-domain definition map, merged. Key collisions are impossible —
// each tool name is owned by exactly one domain module.
const DOMAIN_DEFINITIONS: Record<string, ToolDefinition> = {
  ...reconToolDefinitions,
  ...findingsToolDefinitions,
  ...systemToolDefinitions,
  ...skillsToolDefinitions,
  ...askOperatorToolDefinitions,
  ...codeIndexToolDefinitions,
};

// Canonical registry order. getToolsForRole("audit"/"review") enumerates
// Object.keys(TOOL_DEFINITIONS), so keep additions deliberate and deterministic.
const TOOL_REGISTRY_ORDER = [
  "finding",
  "str_replace",
  "bash",
  "spawn_agent",
  "web_search",
  "load_skill",
  "ask_operator",
  "callers_of",
  "callees_of",
  "routes",
  "trace_to_sink",
] as const;

export const TOOL_DEFINITIONS: Record<string, ToolDefinition> = Object.fromEntries(
  TOOL_REGISTRY_ORDER.map((name): [string, ToolDefinition] => [name, DOMAIN_DEFINITIONS[name]]),
);

/** The one tool list every thread, child run and sentinel turn gets: all registered tools. */
export function getToolsForRole(opts?: { webSearchEnabled?: boolean }): ToolDefinition[] {
  const webSearch = opts?.webSearchEnabled ?? featureFlags.webSearch;
  const packTools = packToolNames();
  return filterWorkflowAgentTools(Object.keys(TOOL_DEFINITIONS)
    .filter((name) => webSearch || name !== "web_search")
    // Pack tools (code-index) are never in the default list; a loaded skill that declares the pack adds them.
    .filter((name) => !packTools.has(name))
    .map((name) => name === "web_search" ? webSearchToolDefinition() : TOOL_DEFINITIONS[name]));
}

/** Definitions of every tool that only a skill pack can advertise. */
export function getPackToolDefinitions(): ToolDefinition[] {
  return [...packToolNames()].filter((name) => Object.hasOwn(TOOL_DEFINITIONS, name)).map((name) => TOOL_DEFINITIONS[name]!);
}
