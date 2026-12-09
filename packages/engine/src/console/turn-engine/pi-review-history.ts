import { runPiHostTool } from "../../runtime/pi/host-tool.js";
import { isDeepStrictEqual } from "node:util";
import type { AgentTurnDecision } from "@earendil-works/pi-agent-core";
import { runPiHostLoop } from "../../runtime/pi/host-loop.js";
import { LIST_TOOLS_NAME, LOAD_TOOL_NAME } from "../../agent/deferred-tools.js";
import { piCodeIndexReadSchemas } from "../../agent/tools/code-index.js";
import { buildOperatorQuestionRequest } from "../../agent/tools/agent-args.js";
import { features } from "../../config/features.js";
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

/** Select literal local reads for scheduling. This does not authorize shell execution. */
export function isPiWorkspaceRead(call: ToolCall): boolean {
  if (call.name !== "bash" || typeof call.arguments?.command !== "string") return false;
  const command = call.arguments.command;
  if (command === "pwd" || command === "ls"
      || command === "GIT_NO_LAZY_FETCH=1 git --no-pager rev-parse --verify HEAD") return true;
  const prefix = /^(?:cat(?: -n)?|(?:head|tail)(?: -[nc] [1-9][0-9]{0,5})?|ls(?: -d)?|wc -[cl]|nl -ba) (?:-- )?/.exec(command)
    ?? /^grep -Fn -- '[a-zA-Z0-9_ .:/=-]{1,128}' /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs diff (?:--cached --no-ext-diff --no-textconv|--no-ext-diff --no-textconv HEAD~1 HEAD) -- /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs -c core\.fsmonitor=false ls-files --stage -- /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager --literal-pathspecs ls-tree (?:-l )?HEAD -- /.exec(command)
    ?? /^GIT_NO_LAZY_FETCH=1 git --no-pager cat-file blob HEAD:/.exec(command)
    ?? /^sed -n '[1-9][0-9]{0,5}(?:,[1-9][0-9]{0,5})?p' (?:-- )?/.exec(command);
  if (!prefix) return false;
  const operand = command.slice(prefix[0].length);
  if (operand.startsWith("'") && operand.endsWith("'")) {
    return isListedWorkspaceEditPath(operand.slice(1, -1));
  }
  return isLiteralWorkspacePath(operand);
}

/** A literal relative file path. The host still resolves and authorizes it. */
export function isLiteralWorkspacePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const path = value.replace(/^\.\//, "");
  return /^[a-zA-Z0-9_]/.test(path) && !/[^a-zA-Z0-9_./-]/.test(path)
    && path.split("/").every(segment => segment.length > 0 && !segment.startsWith("."));
}

/** File edit paths are passed directly to the host, without shell parsing. */
export function isListedWorkspaceEditPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const path = value.replace(/^\.\//, "");
  return /^[\p{L}\p{N}_]/u.test(path) && !/[^\p{L}\p{N}\p{M}_./ ()\[\]-]/u.test(path)
    && path.split("/").every(segment => segment.length > 0 && !segment.startsWith(".") && !/[. ]$/.test(segment));
}

function hasExplicitSkillAllowList(config: ConsoleSessionConfig): boolean {
  const options = config.skillDiscoveryOptions;
  return Array.isArray((typeof options === "function" ? options() : options)?.allowedSkillIds);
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
  if (name === "bash") {
    const commands = parameters?.command?.enum;
    return !!commands?.length && commands.every(command => isPiWorkspaceRead({ name, arguments: { command } }));
  }
  if (name === "str_replace") {
    const paths = parameters?.path?.enum;
    return !!paths?.length && paths.every(isListedWorkspaceEditPath);
  }
  return name === "finding" || name === LIST_TOOLS_NAME || isPiCodeIndexRead(name)
    || (name === "ask_operator" && !!config.askOperator)
    || (name === "read_skill" && !!config.skillEditor && !!config.skillAuthoring)
    || (name === "load_skill" && (isSkillDiscoveryOnly(config) || hasListedSkillSelection(config) || hasExplicitSkillAllowList(config)))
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

/** Scoped defensive sessions have no ambient extension tools. */
export function usesScopedPiReview(config: ConsoleSessionConfig): boolean {
  return config.runtime.type === "api" && (config.analysisOnly === true || config.initialCheckpoint?.analysisOnly === true
    || hasScopedReviewTools(config, config.initialCheckpoint?.role ?? config.role ?? "audit",
      config.webSearchEnabled ?? config.initialCheckpoint?.webSearchEnabled ?? features.webSearch));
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

function reviewToolSubject(name: string): string | undefined {
  if (isPiWorkflowReadTool(name)) return "workflow lookup";
  if (isPiReviewHistoryTool(name)) return "review history";
  if (isPiCodeIndexRead(name)) return "code index lookup";
  return REVIEW_TOOL_SUBJECTS.get(name);
}

export function piReviewArgumentError(name: string): string {
  return `Pi rejected the ${reviewToolSubject(name) ?? "review tool"} arguments.`;
}

// The SDK can coerce input types. Check the original provider values before dispatch.
function validPiReviewInput(block: NativeCall, definition: NativeToolDef, allowDraftTools: boolean): boolean {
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
  if (block.name === "bash") {
    if (!isPiWorkspaceRead({ name: block.name, arguments: block.input })) return false;
    const properties = definition.input_schema.properties;
    if (Object.keys(block.input).some(key => (key !== "command" && key !== "timeout") || !Object.hasOwn(properties, key))) return false;
    if (Object.hasOwn(block.input, "timeout") && !Number.isFinite(block.input.timeout)) return false;
    const command = properties.command;
    return !command || typeof command !== "object" || !("enum" in command)
      || (Array.isArray(command.enum) && command.enum.includes(block.input.command));
  }
  if (block.name === "str_replace") {
    const { path, old_string, new_string, replace_all } = block.input;
    const properties = definition.input_schema.properties;
    const schema = properties.path;
    return isListedWorkspaceEditPath(path) && !!schema && typeof schema === "object" && "enum" in schema
      && Array.isArray(schema.enum) && schema.enum.includes(path)
      && typeof old_string === "string" && typeof new_string === "string"
      && (replace_all === undefined || typeof replace_all === "boolean")
      && Object.keys(block.input).every(key => Object.hasOwn(properties, key)
        && ["path", "old_string", "new_string", "replace_all"].includes(key));
  }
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
  if (block.name === "load_skill") {
    const input = block.input;
    const skillId = definition.input_schema.properties.skill_id;
    if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some(key => key !== "skill_id")
        || (Object.hasOwn(input, "skill_id") && (!Object.hasOwn(definition.input_schema.properties, "skill_id")
          || typeof input.skill_id !== "string"))) return false;
    if ((Object.hasOwn(input, "skill_id") || definition.input_schema.required?.includes("skill_id"))
        && skillId && typeof skillId === "object" && "enum" in skillId
        && (!Array.isArray(skillId.enum) || !skillId.enum.includes(input.skill_id))) return false;
  }
  if (block.name === LOAD_TOOL_NAME && (!isPiWorkflowToolLoad({ name: block.name, arguments: block.input }, true, allowDraftTools)
      || Object.keys(block.input).some(key => key !== "names"))) {
    return false;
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
): Promise<ToolResult> {
  const workflowRead = isPiWorkflowReadTool(block.name);
  const subject = reviewToolSubject(block.name);
  const draftRead = block.name === "console_list_workflows";
  const toolDefinition = workflowRead ? getWorkflowLifecycleTool(block.name)
    : draftRead ? WORKFLOW_AUTHORING_TOOLS.find(tool => tool.name === block.name) : definition;
  if (definition.name !== block.name || !subject || !toolDefinition) {
    return { success: false, output: null, error: "The tool is outside Pi console review." };
  }
  if (!validPiReviewInput(block, toolDefinition, true)) {
    return { success: false, output: null, error: piReviewArgumentError(block.name) };
  }
  return runPiHostTool(block, toolDefinition, piReviewToolParameters(toolDefinition),
    () => dispatchAuthorized({ name: block.name, arguments: block.input }),
    { rejected: piReviewArgumentError(block.name), failed: "Review tool dispatch failed." }, signal);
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
      !validPiReviewInput(block, definition, hooks.allowDraftTools === true)
        || (block.name.startsWith("mcp__") && !isDeepStrictEqual(block.input, args))
        ? piReviewArgumentError(block.name) : undefined,
  });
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
  const limitsWorkflowLoads = allowsWorkflowDraftRead || allowsWorkflowReads;
  const workflowLoadCatalog = () => filterWorkflowAgentTools(options.deferredDefinitions());
  const isLocalMcpMetadata = (name: string): boolean => {
    if (name !== "mcp__zeroverse__get_capabilities" && name !== "mcp__zeroverse__list_bug_classes") return false;
    const flags = config.mcpHost?.toolGateFlags?.(name);
    return flags?.readOnly === true && flags.networkCapable === false;
  };
  const isPiReviewCatalog = (definitions: readonly NativeToolDef[]) => definitions.every(tool => {
    if (tool.name === LOAD_TOOL_NAME) {
      return limitsWorkflowLoads && workflowLoadCatalog().every(candidate => isPolicyWorkflowRead(candidate.name));
    }
    return options.isTitleMetadata(tool.name) || isScopedReviewTool(tool.name, config) || isPolicyWorkflowRead(tool.name)
      || (tool.name === "web_search" && options.webSearchEnabled) || isLocalMcpMetadata(tool.name);
  });
  const piToolsForRound = () => {
    const tools = options.requestTools();
    if (!limitsWorkflowLoads || !isPiReviewCatalog(tools)) return tools;
    const passiveNames = workflowLoadCatalog().filter(tool => isPolicyWorkflowRead(tool.name)).map(tool => tool.name);
    return tools.flatMap(tool => tool.name !== LOAD_TOOL_NAME ? [tool] : passiveNames.length ? [{
      ...tool, input_schema: { ...tool.input_schema, additionalProperties: false, properties: {
        names: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: passiveNames } },
      } },
    }] : []);
  };
  return { allowsWorkflowDraftRead, allowsWorkflowReads, isLocalMcpMetadata, isPiReviewCatalog, piToolsForRound };
}
