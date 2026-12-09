import { runPiHostTool } from "../../runtime/pi/host-tool.js";
import { isDeepStrictEqual } from "node:util";
import type { AgentTurnDecision } from "@earendil-works/pi-agent-core";
import { runPiHostLoop } from "../../runtime/pi/host-loop.js";
import { LIST_TOOLS_NAME, LOAD_TOOL_NAME } from "../../agent/deferred-tools.js";
import { validPiSkillLoad } from "../../agent/tools/skills.js";
import { piCodeIndexReadSchemas } from "../../agent/tools/code-index.js";
import { hasPiWorkspaceEditSchema, hasListedPiWorkspaceReads, validPiWorkspaceEdit, validPiWorkspaceRead } from "../../agent/tools/workspace-arguments.js";
import { buildOperatorQuestionRequest } from "../../agent/tools/agent-args.js";
import { filterWorkflowAgentTools } from "../../workflow-execution-policy.js";
import type { ConsoleSessionConfig } from "./types.js";
import type { AgentRole, ToolDefinition, ToolCall, ToolResult } from "../../agent/types.js";
import type { NativeContentBlock, NativeToolDef } from "../../runtime/types.js";
import { getWorkflowLifecycleTool, LIST_CONVERSATIONS_NAME, READ_CONVERSATION_NAME, WORKFLOW_AUTHORING_TOOLS } from "./console-tools.js";

type NativeCall = Extract<NativeContentBlock, { type: "tool_use" }>;

export function isPiCodeIndexRead(name: string): boolean {
  return piCodeIndexReadSchemas.has(name);
}

/** The existing host supplies the authorized saved conversation view. */
export function isPiReviewHistoryTool(name: string): boolean {
  return name === LIST_CONVERSATIONS_NAME || name === READ_CONVERSATION_NAME;
}

const WORKFLOW_READ_TOOLS = new Set([
  "list_templates", "get_template", "list_workflows", "get_workflow",
  "get_run", "get_run_results", "list_schedules", "list_workflow_runs",
]);

export function isPiWorkflowReadTool(name: string): boolean {
  return WORKFLOW_READ_TOOLS.has(name);
}

export function isPiWorkflowToolLoad(call: ToolCall, lifecycle: boolean, authoring: boolean): boolean {
  const names = call.arguments?.names;
  return call.name === LOAD_TOOL_NAME && Array.isArray(names) && names.length > 0
    && names.every(name => typeof name === "string"
      && ((lifecycle && isPiWorkflowReadTool(name)) || (authoring && name === "console_list_workflows")));
}

function explicitSkillAllowList(config: ConsoleSessionConfig): string[] | undefined {
  const options = config.skillDiscoveryOptions;
  const ids = (typeof options === "function" ? options() : options)?.allowedSkillIds;
  return Array.isArray(ids) ? ids : undefined;
}

export function scopePiReviewSkillTools(tools: NativeToolDef[], config: ConsoleSessionConfig): NativeToolDef[] {
  return tools.flatMap(tool => {
    if (tool.name !== "load_skill") return [tool];
    const { input_schema } = tool;
    const { skill_id: skillId, ...otherProperties } = input_schema.properties;
    if (!skillId || typeof skillId !== "object") return [tool];
    const allowed = explicitSkillAllowList(config);
    if (allowed === undefined) return [tool];
    const offered = "enum" in skillId && Array.isArray(skillId.enum) ? skillId.enum : undefined;
    const ids = [...new Set(allowed)].filter(id => !offered || offered.includes(id));
    if (!ids.length && input_schema.required?.includes("skill_id")) return [];
    const properties = ids.length ? { ...otherProperties, skill_id: { ...skillId, enum: ids } } : otherProperties;
    return [{ ...tool, input_schema: { ...input_schema, properties } }];
  });
}

export function isDefensiveConsoleRole(role: AgentRole): boolean {
  return role === "review" || role === "report" || role === "audit";
}

function isSkillDiscoveryOnly(config: ConsoleSessionConfig): boolean {
  const tool = config.tools?.find(candidate => candidate.name === "load_skill");
  return !!tool && Object.keys(tool.parameters).length === 0 && !tool.required?.length;
}

function hasListedSkillSelection(config: ConsoleSessionConfig): boolean {
  const tool = config.tools?.find(candidate => candidate.name === "load_skill");
  const ids = tool?.parameters.skill_id?.enum;
  return !!tool?.required?.includes("skill_id") && !!ids?.length
    && ids.every(id => typeof id === "string" && id.trim().length > 0);
}

export function isScopedReviewTool(name: string, config: ConsoleSessionConfig): boolean {
  const parameters = config.tools?.find(tool => tool.name === name)?.parameters;
  if (name === "bash") return hasListedPiWorkspaceReads(parameters?.command);
  if (name === "str_replace") return hasPiWorkspaceEditSchema(parameters?.path);
  return name === "finding" || name === LIST_TOOLS_NAME || isPiCodeIndexRead(name)
    || (name === "ask_operator" && !!config.askOperator)
    || (name === "read_skill" && !!config.skillEditor && !!config.skillAuthoring)
    || (name === "load_skill" && (isSkillDiscoveryOnly(config) || hasListedSkillSelection(config) || explicitSkillAllowList(config) !== undefined))
    || (!!config.conversationHistory && isPiReviewHistoryTool(name))
    || (config.workflowLifecycle?.readOnly === true && (isPiWorkflowReadTool(name) || name === LOAD_TOOL_NAME));
}

export function hasScopedReviewTools(config: ConsoleSessionConfig, role: AgentRole, webSearchEnabled: boolean,
  tools: readonly ToolDefinition[] | undefined = config.tools): boolean {
  return isDefensiveConsoleRole(role)
    && tools !== undefined && tools.every(tool =>
      (tool.name === "web_search" && !webSearchEnabled) || isScopedReviewTool(tool.name, config))
    && !config.workflowAuthoring && (!config.workflowLifecycle || config.workflowLifecycle.readOnly === true)
    && (!config.skillEditor || !!config.skillAuthoring) && !config.mcpHost;
}

const REVIEW_TOOL_SUBJECTS = new Map([
  ["console_list_workflows", "workflow listing"],
  ["ask_operator", "operator question"],
  ["load_skill", "skill loading"],
  ["read_skill", "skill read"],
  ["finding", "finding save"],
  ["bash", "workspace read"],
  ["web_search", "web search"],
  ["str_replace", "workspace edit"],
  ["console_set_conversation_title", "conversation title"],
  [LIST_TOOLS_NAME, "tool listing"],
  [LOAD_TOOL_NAME, "workflow tool loading"],
]);

const LOCAL_MCP_METADATA = new Set(["mcp__zeroverse__get_capabilities", "mcp__zeroverse__list_bug_classes"]);

function reviewToolSubject(name: string): string | undefined {
  if (LOCAL_MCP_METADATA.has(name)) return "local metadata lookup";
  if (isPiWorkflowReadTool(name)) return "workflow lookup";
  if (isPiReviewHistoryTool(name)) return "review history";
  if (isPiCodeIndexRead(name)) return "code index lookup";
  return REVIEW_TOOL_SUBJECTS.get(name);
}

export function piReviewArgumentError(name: string): string {
  if (name === "load_skill") return "Pi rejected the skill loading arguments for the offered skill allow-list or schema.";
  return `Pi rejected the ${reviewToolSubject(name) ?? "review tool"} arguments.`;
}

// The SDK can coerce input types. Check the original provider values before dispatch.
function validPiReviewInput(block: NativeCall, definition: NativeToolDef, allowDraftTools: boolean, scoped = false): boolean {
  const codeIndexSchema = piCodeIndexReadSchemas.get(block.name);
  if (codeIndexSchema) return codeIndexSchema.safeParse(block.input).success;
  if (block.name === "finding") {
    const input = block.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    const { source_start_line, source_end_line } = input;
    return [source_start_line, source_end_line].every(line =>
      line === undefined || (typeof line === "number" && Number.isSafeInteger(line) && line > 0));
  }
  if (block.name === "ask_operator") {
    const input = block.input;
    return !!input && typeof input === "object" && !Array.isArray(input)
      && Object.keys(input).every(key => key === "questions")
      && buildOperatorQuestionRequest(input, () => "").ok;
  }
  if (block.name === "web_search") {
    const input = block.input;
    return !!input && typeof input === "object" && !Array.isArray(input)
      && Object.keys(input).every(key => key === "query")
      && typeof input.query === "string" && input.query.trim().length > 0;
  }
  if (block.name === "bash") return validPiWorkspaceRead(block, definition);
  if (block.name === "str_replace") return validPiWorkspaceEdit(block, definition);
  if (isPiReviewHistoryTool(block.name) || isPiWorkflowReadTool(block.name) || block.name === "console_list_workflows") {
    const input = block.input;
    const properties = definition.input_schema.properties ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.entries(input).some(([key, value]) => {
          if (!Object.hasOwn(properties, key)) return true;
          const property = properties[key];
          if (!property || typeof property !== "object" || !("type" in property)) return true;
          switch (property.type) {
            case "integer":
            case "number": return !Number.isSafeInteger(value);
            case "boolean": return typeof value !== "boolean";
            default: return typeof value !== "string";
          }
        })) {
      return false;
    }
  }
  if (block.name === "read_skill") {
    const input = block.input;
    return !!input && typeof input === "object" && !Array.isArray(input)
      && Object.keys(input).every(key => key === "skill_id") && typeof input.skill_id === "string";
  }
  if (block.name === "load_skill") return validPiSkillLoad(block.input, definition);
  if (block.name === LOAD_TOOL_NAME) {
    const input = block.input;
    if (!input || Object.keys(input).some(key => key !== "names") || !Array.isArray(input.names)
        || !input.names.length || new Set(input.names).size !== input.names.length) return false;
    const namesSchema = definition.input_schema.properties.names;
    const allowed = namesSchema && typeof namesSchema === "object" && "items" in namesSchema ? namesSchema.items : undefined;
    if (scoped && allowed && typeof allowed === "object" && "enum" in allowed && Array.isArray(allowed.enum)) {
      const names = allowed.enum;
      return input.names.every(name => typeof name === "string" && names.includes(name));
    }
    return isPiWorkflowToolLoad({ name: block.name, arguments: input }, true, allowDraftTools);
  }
  if (block.name === LIST_TOOLS_NAME) {
    const input = block.input;
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some(key => key !== "query")
        || (Object.hasOwn(input, "query") && (!Object.hasOwn(definition.input_schema.properties, "query")
          || typeof input.query !== "string"))) {
      return false;
    }
  }
  return true;
}

function piReviewToolParameters(definition: NativeToolDef): NativeToolDef["input_schema"] {
  const schema = definition.input_schema;
  if (definition.name !== "finding" || !Object.hasOwn(schema.properties, "category")) return schema;
  // The advertised enum guides the model, but the host accepts and records category aliases.
  return { ...schema, properties: { ...schema.properties, category: { type: "string" } } };
}

export async function dispatchPiReviewTool(
  block: NativeCall,
  definition: NativeToolDef,
  dispatchAuthorized: (call: ToolCall) => Promise<ToolResult>,
  signal?: AbortSignal,
  boundedLoad = false,
): Promise<ToolResult> {
  const workflowRead = isPiWorkflowReadTool(block.name);
  const subject = reviewToolSubject(block.name);
  const draftRead = block.name === "console_list_workflows";
  const toolDefinition = workflowRead ? getWorkflowLifecycleTool(block.name)
    : draftRead ? WORKFLOW_AUTHORING_TOOLS.find(tool => tool.name === block.name) : definition;
  if (definition.name !== block.name || !subject || !toolDefinition) {
    return { success: false, output: null, error: "The tool is outside Pi console review." };
  }
  if (!validPiReviewInput(block, toolDefinition, true, boundedLoad)) {
    return { success: false, output: null, error: piReviewArgumentError(block.name) };
  }
  return runPiHostTool(block, toolDefinition, piReviewToolParameters(toolDefinition),
    () => dispatchAuthorized({ name: block.name, arguments: block.input }),
    { rejected: piReviewArgumentError(block.name), failed: "Review tool dispatch failed.", preserveArguments: block.name.startsWith("mcp__") }, signal);
}

interface PiReviewLoopHooks {
  prepareRound(): Promise<boolean>;
  toolsForRound(): NativeToolDef[];
  request(definitions: NativeToolDef[]): Promise<NativeContentBlock[] | undefined>;
  dispatch(block: NativeCall): Promise<ToolResult>;
  finishRound(): AgentTurnDecision | undefined;
  allowDraftTools?: boolean;
  signal?: AbortSignal;
}

/** Apply the console review contracts to the shared Pi scheduler. */
export async function runPiReviewLoop(hooks: PiReviewLoopHooks): Promise<void> {
  return runPiHostLoop({
    ...hooks,
    parameters: piReviewToolParameters,
    rejection: (block, definition, args) =>
      !validPiReviewInput(block, definition, hooks.allowDraftTools === true, true)
        || (block.name.startsWith("mcp__") && !isDeepStrictEqual(block.input, args))
        ? piReviewArgumentError(block.name) : undefined,
  });
}


function restrictLookupLoad(tool: NativeToolDef, names: string[]) {
  return { ...tool, input_schema: { ...tool.input_schema, additionalProperties: false, properties: {
    names: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: names } },
  } } };
}

export function createPiReviewCatalog(options: {
  config: ConsoleSessionConfig;
  workflowLimitsTurnTools: boolean;
  webSearchEnabled: boolean;
  deferredDefinitions(): readonly ToolDefinition[];
  requestTools(): NativeToolDef[];
  isTitleMetadata(name: string): boolean | undefined;
}) {
  const { config, workflowLimitsTurnTools } = options;
  const allowsWorkflowDraftRead = workflowLimitsTurnTools && !!config.workflowAuthoring;
  const allowsWorkflowReads = config.workflowLifecycle?.readOnly === true
    || (workflowLimitsTurnTools && !!config.workflowLifecycle);
  const isPolicyWorkflowRead = (name: string) => (allowsWorkflowDraftRead && name === "console_list_workflows")
    || (allowsWorkflowReads && isPiWorkflowReadTool(name));
  const deferredLookupCatalog = () => filterWorkflowAgentTools(options.deferredDefinitions());
  const isLocalMcpMetadata = (name: string): boolean => {
    if (!LOCAL_MCP_METADATA.has(name)) return false;
    const flags = config.mcpHost?.toolGateFlags?.(name);
    return flags?.readOnly === true && flags.networkCapable === false;
  };
  const isPassiveLookup = (name: string) => isPolicyWorkflowRead(name) || isLocalMcpMetadata(name);
  const metadataAuthorityRevoked = (name: string) => LOCAL_MCP_METADATA.has(name) && !isLocalMcpMetadata(name);
  const scopedLookupCatalog = () => deferredLookupCatalog().filter(tool => !metadataAuthorityRevoked(tool.name));
  const isPiReviewCatalog = (definitions: readonly NativeToolDef[], scopedTurn = false) => definitions.every(tool => {
    if (tool.name === LOAD_TOOL_NAME) {
      const catalog = scopedTurn ? scopedLookupCatalog() : deferredLookupCatalog();
      return (allowsWorkflowDraftRead || allowsWorkflowReads || catalog.length > 0)
        && catalog.every(candidate => isPassiveLookup(candidate.name));
    }
    return options.isTitleMetadata(tool.name) || isScopedReviewTool(tool.name, config) || isPolicyWorkflowRead(tool.name)
      || (tool.name === "web_search" && options.webSearchEnabled) || isLocalMcpMetadata(tool.name);
  });
  const piToolsForRound = () => {
    // The scoped turn can still finish using retained results after a metadata grant is withdrawn.
    const tools = options.requestTools().filter(tool => !metadataAuthorityRevoked(tool.name));
    const catalog = scopedLookupCatalog();
    if (catalog.some(tool => !isPassiveLookup(tool.name))) return tools;
    const passiveNames = catalog.map(tool => tool.name);
    return tools.flatMap(tool => tool.name !== LOAD_TOOL_NAME ? [tool]
      : passiveNames.length ? [restrictLookupLoad(tool, passiveNames)] : []);
  };
  const canLoadPassiveLookups = (call: ToolCall) => {
    if (call.name !== LOAD_TOOL_NAME) return true;
    const available = new Set(deferredLookupCatalog().filter(tool => isPassiveLookup(tool.name)).map(tool => tool.name));
    return Array.isArray(call.arguments.names) && call.arguments.names.every(name => typeof name === "string" && available.has(name));
  };
  const mixedMetadataLoad = (call: ToolCall, definition: NativeToolDef | undefined): NativeToolDef | undefined => {
    const names = call.arguments.names;
    if (definition?.name !== LOAD_TOOL_NAME || !Array.isArray(names)
        || !names.some(name => typeof name === "string" && isLocalMcpMetadata(name))
        || !canLoadPassiveLookups(call)) return;
    const advertised = definition.input_schema.properties.names;
    const items = advertised && typeof advertised === "object" && "items" in advertised ? advertised.items : undefined;
    const allowed = items && typeof items === "object" && "enum" in items ? items.enum : undefined;
    if (Array.isArray(allowed) && names.some(name => !allowed.includes(name))) return;
    return restrictLookupLoad(definition, names);
  };
  const assertLookupAuthority = (call: ToolCall, localMetadata: boolean, boundedLoad: boolean) => {
    if (localMetadata && !isLocalMcpMetadata(call.name)) throw new Error("MCP metadata access changed.");
    if (boundedLoad && !canLoadPassiveLookups(call)) throw new Error("Lookup availability changed.");
  };
  return { allowsWorkflowDraftRead, isLocalMcpMetadata, isPiReviewCatalog, piToolsForRound, assertLookupAuthority, mixedMetadataLoad };
}
