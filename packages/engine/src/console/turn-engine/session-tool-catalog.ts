import { filterWorkflowAgentTools } from "../../workflow-execution-policy.js";
import type { NativeToolDef } from "../../runtime/types.js";
import { getToolsForRole, getPackToolDefinitions } from "../../agent/tools.js";
import { SHELL_BRIDGE_GUIDANCE } from "../../agent/tools/system.js";
import { toNativeToolDef } from "../../agent/native-tooldef.js";
import { partitionForToolset, resolveToolset } from "../../agent/toolset.js";
import { DeferredToolRegistry, partitionToolDefinitions, DEFERRED_TOOLS_MIN, DEFERRED_CONTROL_TOOL_NAMES, LIST_TOOLS_NAME, LOAD_TOOL_NAME, listToolsDef, loadToolDef } from "../../agent/deferred-tools.js";
import { NETWORK_CAPABLE_TOOLS, READ_ONLY_TOOLS } from "../../agent/tool-classification.js";
import type { AgentRole, ToolContext, ToolDefinition } from "../../agent/types.js";
import type { ConsoleSessionConfig } from "./types.js";
import { getWorkflowLifecycleTool, getWorkflowLifecycleTools, WORKFLOW_AUTHORING_TOOLS, LIST_CONVERSATIONS_NAME, READ_CONVERSATION_NAME, LIST_CONVERSATIONS_DEF, READ_CONVERSATION_DEF } from "./console-tools.js";
import { hasScopedReviewTools, isPiReviewHistoryTool, isPiWorkflowReadTool } from "./pi-review-history.js";

export function createSessionToolCatalog(options: {
  config: ConsoleSessionConfig;
  role: AgentRole;
  defensiveReview: boolean;
  webSearchEnabled(): boolean;
  toolContext: ToolContext;
  deferredTools: DeferredToolRegistry;
  loadedTools?: string[];
}) {
  const { config, role, defensiveReview, webSearchEnabled, toolContext, deferredTools, loadedTools } = options;
  const roleTools = config.tools ? filterWorkflowAgentTools(config.tools) : getToolsForRole({ webSearchEnabled: true });
  // Core toolset: advertise the small core; every other built-in tool is held back
  // and can only be added by a loaded skill that declares its pack. Explicit
  // `config.tools` overrides keep their exact list.
  const toolset = config.tools === undefined ? resolveToolset({ explicit: config.toolset, surfaceDefault: "core" }) : "full";
  // Pack tools are not in the default list: core holds them back until a skill loads the pack, full (opt-in) advertises them.
  const tools = toolset === "full" && config.tools === undefined ? [...roleTools, ...getPackToolDefinitions()] : roleTools;
  const corePartition = toolset === "core" ? partitionForToolset([...roleTools, ...getPackToolDefinitions()], "core", { defensiveReview }) : undefined;
  // Pack tools live in their own registry so list_tools/load_tool can never reach them.
  const packTools = new DeferredToolRegistry();
  if (corePartition) {
    packTools.seed(corePartition.packOnly);
    (toolContext as ToolContext & { packTools?: DeferredToolRegistry }).packTools = packTools;
  }
  toolContext.delegationTools = corePartition ? corePartition.advertised : tools;
  const basePartition = corePartition
    ? { immediate: corePartition.advertised, deferred: [] as ToolDefinition[] }
    : config.tools === undefined
      ? partitionToolDefinitions(tools)
      : { immediate: tools, deferred: [] as ToolDefinition[] };
  // The catalog can stay scoped when its optional web search is disabled.
  // The host workflow policy can supply a restricted catalog without a
  // caller override. Use the catalog after that policy has filtered it.
  const scopedReview = hasScopedReviewTools(config, role, false, tools);
  // Host-owned reads use the same schemas whether explicitly selected or discovered.
  const skillReadTool: NativeToolDef | undefined = defensiveReview && config.skillEditor && config.skillAuthoring
    ? { name: "read_skill", description: "Read the skill bound to this editor.",
      input_schema: { type: "object",
        properties: { skill_id: { type: "string", minLength: 1, maxLength: 384 } }, required: ["skill_id"] } }
    : undefined;
  const baseNativeTools = basePartition.immediate
    .filter(tool => tool.name !== skillReadTool?.name)
    .filter(tool => !defensiveReview || !config.conversationHistory || !isPiReviewHistoryTool(tool.name))
    .map(tool => (defensiveReview && config.workflowLifecycle && isPiWorkflowReadTool(tool.name)
      ? getWorkflowLifecycleTool(tool.name) : undefined) ?? toNativeToolDef(tool));
  if (skillReadTool) baseNativeTools.push(skillReadTool);

  // The deferred-loading control tools (list_tools/load_tool) are always
  // advertised when a deferrable catalog is in play. Both are read-only and
  // side-effect-free at the executor level, so they need no gate-map entries.
  const listToolsNativeDef = toNativeToolDef(listToolsDef);
  const loadToolNativeDef = toNativeToolDef(loadToolDef);

  // Conversation history tools — only advertised when a callback is wired.
  const listConvsNativeDef = config.conversationHistory
    ? toNativeToolDef(LIST_CONVERSATIONS_DEF)
    : undefined;
  const readConvNativeDef = config.conversationHistory
    ? toNativeToolDef(READ_CONVERSATION_DEF)
    : undefined;

  // Session-local gate maps. They START as copies of the static built-in maps
  // and, at every turn boundary, are re-merged with the CURRENT plugin-host +
  // self-extension tool flags so an injected tool is gated by the SAME maps as a
  // built-in (this is exactly what loader.ts's `gateMaps()` is designed for).
  // When both self-extension and a plugin host are absent these stay plain
  // copies of the module consts, so every gate reads identical values to before.
  let networkCapableTools: Record<string, true> = { ...NETWORK_CAPABLE_TOOLS };
  let readOnlyTools: Record<string, true> = { ...READ_ONLY_TOOLS };

  /**
   * Rebuild the model-facing tool set and the session-local gate maps as
   * (built-ins) ∪ (self_extend + the registry's live model-registered tools) ∪
   * (the plugin host's currently-registered tools). Idempotent and
   * session-scoped, and safe to call only at a TURN BOUNDARY (never mid-turn):
   * plugin reload and self-extension registration are only safe between turns,
   * so this is invoked at the top of each model-call round, not inside one. A
   * disabled registry / absent host contribute nothing.
   */
  let deferredDefinitions: ToolDefinition[] = [];
  const refreshInjectedTools = (): void => {
    const net: Record<string, true> = { ...NETWORK_CAPABLE_TOOLS };
    const ro: Record<string, true> = { ...READ_ONLY_TOOLS };
    const extras: NativeToolDef[] = [];
    const catalog: ToolDefinition[] = [...basePartition.deferred];
    const provenance = new Map<string, "builtin" | "plugin" | "mcp">();

    const management = [
      ...(config.workflowAuthoring ? WORKFLOW_AUTHORING_TOOLS : []),
      ...(config.workflowLifecycle ? getWorkflowLifecycleTools(!!config.workflowAuthoring)
        .filter(tool => !config.workflowLifecycle?.readOnly || isPiWorkflowReadTool(tool.name))
        .filter(tool => !(defensiveReview || config.workflowLifecycle?.readOnly) || !isPiWorkflowReadTool(tool.name)
          || !baseNativeTools.some(base => base.name === tool.name)) : []),
    ];
    if (config.tools !== undefined && !config.workflowLifecycle?.readOnly) extras.push(...management);
    else for (const tool of management) catalog.push({
      name: tool.name, description: tool.description,
      parameters: tool.input_schema.properties as ToolDefinition["parameters"],
      ...(tool.input_schema.required ? { required: tool.input_schema.required } : {}),
    });
    if (listConvsNativeDef && readConvNativeDef) {
      extras.push(listConvsNativeDef, readConvNativeDef);
      ro[LIST_CONVERSATIONS_NAME] = true;
      ro[READ_CONVERSATION_NAME] = true;
    }

    if (config.mcpHost) {
      // External MCP-server tools. Each defaults to network-capable (MCP tools
      // reach out of process — the danger-by-omission floor from the mcp-client
      // paper), unless trusted host configuration supplies explicit per-tool flags.
      // They go through the same approval gates as built-ins. Their
      // mcp__ name means the native loop fences their results as untrusted.
      const mcpDefs = config.mcpHost.registeredTools();
      const classifyMcp = (name: string) => {
        const flags = config.mcpHost!.toolGateFlags?.(name) ?? { networkCapable: true, readOnly: false };
        if (flags.networkCapable) net[name] = true;
        if (flags.readOnly) ro[name] = true;
      };
      // A lazy host (extension MCP servers) adds one catalog line per unloaded server; the tools of servers the model
      // already loaded are advertised directly, so the default tool list never carries an MCP schema.
      const lazy = config.mcpHost.lazyServers?.();
      if (lazy) {
        catalog.push(...lazy.index);
        for (const def of lazy.index) provenance.set(def.name, "mcp");
      }
      const eager = lazy ? mcpDefs.filter(def => !lazy.loaded.has(def.name)) : mcpDefs;
      if (lazy) extras.push(...mcpDefs.filter(def => lazy.loaded.has(def.name)).map(toNativeToolDef));
      if (eager.length >= DEFERRED_TOOLS_MIN) {
        catalog.push(...eager);
      } else {
        extras.push(...eager.map(toNativeToolDef));
      }
      for (const def of mcpDefs) {
        classifyMcp(def.name);
        provenance.set(def.name, "mcp");
      }
    }

    if (!webSearchEnabled()) {
      const index = catalog.findIndex(tool => tool.name === "web_search");
      if (index >= 0) catalog.splice(index, 1);
    }
    deferredDefinitions = catalog;
    deferredTools.seed(catalog, provenance);
    if (catalog.length > 0) {
      const lookupLoad = scopedReview && config.workflowLifecycle?.readOnly
        ? { ...loadToolNativeDef, input_schema: { ...loadToolNativeDef.input_schema, additionalProperties: false,
          properties: { names: { type: "array", minItems: 1, uniqueItems: true,
            items: { type: "string", enum: catalog.map(tool => tool.name) } } },
        } } : loadToolNativeDef;
      extras.push(listToolsNativeDef, lookupLoad);
      ro[LIST_TOOLS_NAME] = true;
      ro[LOAD_TOOL_NAME] = true;
      const workflowReads = new Map(management
        .filter(tool => isPiWorkflowReadTool(tool.name) || tool.name === "console_list_workflows")
        .map(tool => [tool.name, tool]));
      extras.push(...deferredTools.loadedDefinitions().map(tool => workflowReads.get(tool.name) ?? toNativeToolDef(tool)));
    }

    if (corePartition) extras.push(...packTools.loadedDefinitions().map(toNativeToolDef));

    networkCapableTools = net;
    readOnlyTools = ro;
    const injectedControls = scopedReview && catalog.length > 0 ? DEFERRED_CONTROL_TOOL_NAMES : undefined;
    const base = injectedControls ? baseNativeTools.filter(tool => !injectedControls.some(name => name === tool.name)) : baseNativeTools;
    // Keep the host-selected schema when a dynamic source advertises the same name.
    nativeTools = uniqueEnabledTools([...base, ...extras]);
  };

  // Refresh whenever a deferred catalog or an injected source is present.
  const injectableToolsPresent = basePartition.deferred.length > 0 || (corePartition?.packOnly.length ?? 0) > 0 || config.mcpHost !== undefined || config.conversationHistory !== undefined || config.workflowAuthoring !== undefined || config.workflowLifecycle !== undefined;

  // `nativeTools` is a `let`: the base (built-in) portion is captured in
  // `baseNativeTools`, and the union of injected tools is refreshed at each turn
  // boundary (see `refreshInjectedTools`). Seed it once so it is never undefined.
  function uniqueEnabledTools(definitions: NativeToolDef[]): NativeToolDef[] {
    const names = new Set<string>();
    return definitions.filter(tool => {
      if (names.has(tool.name) || (tool.name === "web_search" && !webSearchEnabled())) return false;
      names.add(tool.name);
      return true;
    }).map(tool => defensiveReview && tool.name === "bash"
      ? { ...tool, description: tool.description.replace(SHELL_BRIDGE_GUIDANCE, " ") }
      : tool);
  }

  let nativeTools = uniqueEnabledTools(baseNativeTools);
  if (injectableToolsPresent) refreshInjectedTools();
  if (loadedTools?.length) {
    const restoredPacks = corePartition ? packTools.load(loadedTools) : { loaded: [] as string[], unknown: loadedTools };
    const restored = deferredTools.load(restoredPacks.unknown);
    if (restored.unknown.length) throw new Error(`Previously loaded tools are unavailable: ${restored.unknown.join(", ")}`);
    refreshInjectedTools();
  }

  return {
    scopedReview, skillReadTool, injectableToolsPresent, refreshInjectedTools, tools,
    coreSkill: corePartition ? roleTools.find(tool => tool.name === "load_skill") : undefined,
    get nativeTools() { return nativeTools; },
    get networkCapableTools() { return networkCapableTools; },
    get readOnlyTools() { return readOnlyTools; },
    get deferredDefinitions() { return deferredDefinitions; },
    loadedToolNames() {
      return [...deferredTools.loadedDefinitions(), ...(corePartition ? packTools.loadedDefinitions() : [])].map(tool => tool.name);
    },
  };
}
