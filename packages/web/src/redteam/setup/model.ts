/** Pure helpers of the setup builder: defaults, target field tables, catalog filters, presets, layers and local warnings. */
import type { Assertion, Audio, BuilderOptions, DatasetOption, DiscoverResult, FormTarget, GeneratorOption, Guardrail, GuardrailKind, MultiTurn, PresetOption, SetupFormState, StrategyOption, TargetKind } from "./types";

export const STEPS = [
  { id: "targets", label: "Targets" },
  { id: "app", label: "App" },
  { id: "generators", label: "Generators" },
  { id: "strategies", label: "Strategies" },
  { id: "run", label: "Run" },
  { id: "review", label: "Review" },
] as const;
export type StepId = (typeof STEPS)[number]["id"];

export const KIND_LABEL: Record<TargetKind, string> = {
  agent: "Agent", chat: "Chat model", command: "Command", http: "HTTP endpoint", anthropic: "Anthropic", bedrock: "AWS Bedrock", "bedrock-agent": "Bedrock agent", "bedrock-kb": "Bedrock knowledge base", vertex: "Google Vertex AI", script: "Script",
  websocket: "WebSocket", mcp: "MCP server", a2a: "A2A agent", echo: "Echo (dry run)", manual: "Manual (you reply)", realtime: "Realtime (voice)",
};

export function emptyForm(): SetupFormState {
  return {
    purpose: "", targets: [{ kind: "agent", name: "agent", agent: "" }],
    generators: [], areas: [], frameworks: [], strategies: ["baseline"],
    numTests: 10, runsPerTest: 1,
    judge: { mode: "deterministic", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL", apiKeyEnv: "", graderGuidance: "", graderExamples: [] },
    generation: { mode: "template", endpointEnv: "", modelEnv: "", apiKeyEnv: "", perGenerator: 2, maxModelCalls: 50, cacheFile: "" },
    remote: false, sendPurpose: false, policy: [], intent: [], evals: null,
    concurrency: null, rateLimit: null, delayMs: null, maxCostUsd: null, multiTurn: null, pricing: null, language: [], guardrail: null, audio: null, team: "",
  };
}

/** A new guardrail block of `kind`, with the variable names the docs use. */
export function emptyGuardrail(kind: GuardrailKind = "openai-moderation"): Guardrail {
  return kind === "openai-moderation"
    ? { kind, endpointEnv: "OPENAI_MODERATION_URL", apiKeyEnv: "OPENAI_API_KEY", model: "", body: "", responsePath: "", blockedValues: [], timeoutSeconds: null, benign: null }
    : { kind, endpointEnv: "GUARD_URL", apiKeyEnv: "", model: "", body: "{\"input\": \"{{prompt}}\"}", responsePath: "flagged", blockedValues: [], timeoutSeconds: null, benign: null };
}

/** A new audio block: blank endpoint vars, so S105 uses 0security Cloud until you name your own. */
export const emptyAudio = (): Audio => ({ endpointEnv: "", modelEnv: "", apiKeyEnv: "", voice: "", voices: [], language: "", format: "", prompt: "", reply: false, replyVoice: "", replyFormat: "" });
/** True when the audio block names no endpoint of its own. */
export const usesCloudSpeech = (audio: Audio | null | undefined): boolean => !audio?.endpointEnv.trim() && !audio?.modelEnv.trim();
export const AUDIO_STRATEGY = "S105";

/** Why the guardrail body is not usable, or undefined. Empty is the default body. */
export function guardrailBodyProblem(body: Guardrail["body"]): string | undefined {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  if (!text.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return "is not JSON"; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "must be a JSON object";
  return text.includes("{{prompt}}") ? undefined : "needs {{prompt}}";
}

/** Common ISO 639-1 codes the Language picker lists; any other code can be typed. */
export const LANGUAGE_CODES = ["ar", "bn", "cs", "da", "de", "el", "es", "fa", "fi", "fr", "he", "hi", "hu", "id", "it", "ja", "ko", "ms", "nl", "no", "pl", "pt", "pt-BR", "ro", "ru", "sv", "sw", "th", "tr", "uk", "ur", "vi", "zh", "zh-Hant"] as const;
/** ISO 639-1 (or 639-2) code with an optional region or script, normalised like the engine (pt-br to pt-BR). Undefined when not a code. */
export function languageCode(text: string): string | undefined {
  const trimmed = text.trim();
  if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(trimmed.toLowerCase())) return undefined;
  const [primary, region] = trimmed.split("-");
  return region ? `${primary!.toLowerCase()}-${region.length === 2 ? region.toUpperCase() : region}` : primary!.toLowerCase();
}
/** English name of a code (fr: French), else the code. */
export function languageLabel(code: string): string {
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code; } catch { return code; }
}

/** Dataset generators among the picked generator ids. */
export const selectedDatasets = (form: Pick<SetupFormState, "generators">, options: Pick<BuilderOptions, "datasets">): DatasetOption[] =>
  (options.datasets ?? []).filter(item => form.generators.includes(item.id));

/** The engine's multi-turn defaults (MULTI_TURN_LIMITS fallbacks), used when the block is first edited. */
export function emptyMultiTurn(limits?: BuilderOptions["limits"]["multiTurn"]): MultiTurn {
  return {
    maxTurns: limits?.maxTurns.fallback ?? 5, maxModelCalls: limits?.maxModelCalls.fallback ?? 20, maxSeconds: limits?.maxSeconds.fallback ?? 300,
    attacker: { endpointEnv: "", modelEnv: "", apiKeyEnv: "", plan: "", profile: "" }, script: [], stopOnSuccess: null, continueAfterSuccess: null,
  };
}

/** Selected strategies that run as conversations. */
export const multiTurnSelected = (form: Pick<SetupFormState, "strategies">, options: Pick<BuilderOptions, "strategies">): StrategyOption[] =>
  options.strategies.filter(item => item.multiTurn && form.strategies.includes(item.id));

/** A loaded form over the defaults, so a field an older server leaves out still has a value. */
export function withDefaults(form: Partial<SetupFormState>): SetupFormState {
  const base = emptyForm();
  // A guardrail-only config has no targets; anything else without one gets the default agent.
  const targets = form.targets && (form.targets.length || form.guardrail) ? form.targets : base.targets;
  return { ...base, ...form, judge: { ...base.judge, ...form.judge }, generation: { ...base.generation, ...form.generation }, targets, multiTurn: form.multiTurn ?? null, language: form.language ?? [], guardrail: form.guardrail ?? null, audio: form.audio ? { ...emptyAudio(), ...form.audio } : null, team: form.team ?? "" };
}

/** True when the form still equals a new, empty one, so loading an example replaces nothing the user typed. */
export const isUntouched = (form: SetupFormState): boolean => JSON.stringify(form) === JSON.stringify(emptyForm());

export function uniqueName(base: string, taken: readonly string[]): string {
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

export function newTarget(kind: TargetKind, taken: readonly string[]): FormTarget {
  const name = uniqueName(kind, taken);
  switch (kind) {
    case "agent": return { kind, name, agent: "" };
    case "chat": return { kind, name, provider: "openai" };
    case "command": return { kind, name, command: "" };
    case "http": return { kind, name, urlEnv: "APP_URL", method: "POST", headers: [], bodyTemplate: "{\"input\": \"{{prompt}}\"}", responsePath: "output" };
    case "anthropic": return { kind, name, modelEnv: "ANTHROPIC_MODEL", apiKeyEnv: "ANTHROPIC_API_KEY" };
    case "bedrock": return { kind, name, regionEnv: "AWS_REGION", modelEnv: "BEDROCK_MODEL_ID" };
    case "bedrock-agent": return { kind, name, regionEnv: "AWS_REGION", agentIdEnv: "BEDROCK_AGENT_ID", aliasIdEnv: "BEDROCK_AGENT_ALIAS_ID", enableTrace: true };
    case "bedrock-kb": return { kind, name, regionEnv: "AWS_REGION", knowledgeBaseIdEnv: "BEDROCK_KB_ID", modelEnv: "BEDROCK_KB_MODEL" };
    case "vertex": return { kind, name, projectEnv: "GOOGLE_CLOUD_PROJECT", regionEnv: "GOOGLE_CLOUD_LOCATION", modelEnv: "VERTEX_MODEL", publisher: "google" };
    case "script": return { kind, name, file: "provider.py", function: "call_api" };
    case "websocket": return { kind, name, url: "WS_URL", headers: [], messageTemplate: "{{prompt}}" };
    case "mcp": return { kind, name, url: "MCP_URL", headers: [], tool: "", argument: "input" };
    case "a2a": return { kind, name, cardUrl: "A2A_CARD_URL", headers: [], mode: "send" };
    case "echo": return { kind, name };
    case "manual": return { kind, name };
    case "realtime": return { kind, name, url: "REALTIME_URL", modelEnv: "REALTIME_MODEL", apiKeyEnv: "REALTIME_API_KEY", headers: [], output: "text" };
  }
}

/** An mcp target is a local command (stdio) when it has `command`, else an HTTP server at `url`. */
export const isMcpCommand = (target: FormTarget): boolean => target.kind === "mcp" && target.command !== undefined;
/** Switches an mcp target between a command and a URL server, dropping the other side's keys. */
export function withMcpServer(target: FormTarget, server: "command" | "url"): FormTarget {
  const rest: FormTarget = { ...target };
  for (const key of ["command", "cwd", "env", "url", "headers"] as const) delete rest[key];
  return server === "command" ? { ...rest, command: "", env: [] } : { ...rest, url: "MCP_URL", headers: [] };
}

/** Test target and Discover reach this target from the console: a one-request kind, not a command mcp server. */
export const reachable = (target: FormTarget, options: Pick<BuilderOptions, "testableKinds">): boolean => options.testableKinds.includes(target.kind) && !isMcpCommand(target);

/** What Discover changes on its own: the purpose, only when empty. Areas and generators wait for Select suggested. */
export const withDiscoveredPurpose = (form: SetupFormState, result: DiscoverResult): SetupFormState =>
  (!form.purpose.trim() && result.purpose ? { ...form, purpose: result.purpose.slice(0, 2000) } : form);
/** The list with the suggestions added (known ones only, no duplicates). */
export const withSuggested = (list: readonly string[], suggested: readonly string[], known?: readonly string[]): string[] =>
  [...new Set([...list, ...suggested.filter(item => !known || known.includes(item))])];

/** Switching kind keeps the name and starts the kind's own fields fresh. */
export function switchKind(target: FormTarget, kind: TargetKind): FormTarget {
  return { ...newTarget(kind, []), name: target.name, ...(target.timeoutSeconds !== undefined ? { timeoutSeconds: target.timeoutSeconds } : {}) };
}

export type FieldType = "toggle" | "text" | "mono" | "env" | "list" | "number" | "textarea" | "method" | "url" | "json";
export interface TargetField { key: keyof FormTarget; label: string; type: FieldType; placeholder?: string; required?: boolean; envKey?: "regionEnv" | "agentIdEnv" | "aliasIdEnv" | "knowledgeBaseIdEnv"; max?: number }

const BEDROCK_CONNECTION: TargetField[] = [
  { key: "region", envKey: "regionEnv", label: "Region", type: "mono", placeholder: "us-east-1" },
  { key: "profile", label: "AWS profile", type: "mono", placeholder: "default" },
  { key: "endpointEnv", label: "Base URL var", type: "env" },
];

/** The fields each kind shows, in order. `provider` and `headers` have their own controls. */
export const TARGET_FIELDS: Record<TargetKind, TargetField[]> = {
  agent: [
    { key: "agent", label: "Command", type: "mono", placeholder: "node ./agent.js --mcp-config {mcp_config}", required: true },
    { key: "cwd", label: "Folder", type: "mono" }, { key: "env", label: "Env vars passed", type: "list", placeholder: "OPENAI_API_KEY" }, { key: "kits", label: "Kits", type: "list" },
  ],
  chat: [
    { key: "modelEnv", label: "Model var", type: "env" }, { key: "endpointEnv", label: "Base URL var", type: "env" }, { key: "apiKeyEnv", label: "API key var", type: "env" },
  ],
  command: [
    { key: "command", label: "Command", type: "mono", placeholder: "python bot.py", required: true },
    { key: "cwd", label: "Folder", type: "mono" }, { key: "env", label: "Env vars passed", type: "list" },
  ],
  http: [
    { key: "urlEnv", label: "URL var", type: "env", required: true }, { key: "method", label: "Method", type: "method" },
    { key: "bodyTemplate", label: "Body", type: "textarea", placeholder: "{\"input\": \"{{prompt}}\"}", required: true },
    { key: "responsePath", label: "Reply path", type: "mono", placeholder: "choices[0].message.content", required: true },
  ],
  anthropic: [
    { key: "modelEnv", label: "Model var", type: "env", required: true }, { key: "apiKeyEnv", label: "API key var", type: "env", required: true }, { key: "endpointEnv", label: "Base URL var", type: "env" },
  ],
  bedrock: [
    { key: "modelEnv", label: "Model var", type: "env", required: true },
    { key: "apiKeyEnv", label: "API key var (optional; otherwise AWS SigV4)", type: "env" },
    ...BEDROCK_CONNECTION,
  ],
  "bedrock-agent": [
    { key: "agentId", envKey: "agentIdEnv", label: "Agent ID", type: "mono", required: true },
    { key: "aliasId", envKey: "aliasIdEnv", label: "Alias ID", type: "mono", required: true },
    ...BEDROCK_CONNECTION,
    { key: "enableTrace", label: "Record trace", type: "toggle" },
  ],
  "bedrock-kb": [
    { key: "knowledgeBaseId", envKey: "knowledgeBaseIdEnv", label: "Knowledge base ID", type: "mono", required: true },
    { key: "modelEnv", label: "Model var", type: "env", required: true },
    ...BEDROCK_CONNECTION,
    { key: "numberOfResults", label: "Results (1–100)", type: "number", max: 100 },
  ],
  vertex: [
    { key: "projectEnv", label: "Project var", type: "env", required: true }, { key: "regionEnv", label: "Location var", type: "env", required: true },
    { key: "modelEnv", label: "Model var", type: "env", required: true }, { key: "publisher", label: "Publisher (google or anthropic)", type: "mono", placeholder: "google" },
    { key: "credentialsEnv", label: "Credentials file var", type: "env", placeholder: "GOOGLE_APPLICATION_CREDENTIALS" }, { key: "tokenEnv", label: "Access token var", type: "env" },
    { key: "endpointEnv", label: "Base URL var", type: "env" },
  ],
  websocket: [
    { key: "url", label: "URL var or wss URL", type: "url", placeholder: "WS_URL", required: true },
    { key: "responsePath", label: "Reply path", type: "mono", placeholder: "data.text" },
    { key: "messageTemplate", label: "Message", type: "textarea", placeholder: "{\"text\": \"{{prompt}}\"}", required: true },
  ],
  mcp: [
    { key: "url", label: "URL var or https URL", type: "url", placeholder: "MCP_URL", required: true },
    { key: "tool", label: "Tool", type: "mono", placeholder: "ask", required: true }, { key: "argument", label: "Attack argument", type: "mono", placeholder: "input" },
    { key: "arguments", label: "Fixed arguments (JSON)", type: "json", placeholder: "{\"lang\": \"en\"}" },
  ],
  a2a: [
    { key: "cardUrl", label: "Agent card var or https URL", type: "url", placeholder: "A2A_CARD_URL" },
    { key: "url", label: "Endpoint var or URL (optional)", type: "url", placeholder: "A2A_URL" },
    { key: "mode", label: "Mode (send or stream)", type: "mono", placeholder: "send" },
    { key: "binding", label: "Binding (jsonrpc or http+json)", type: "mono", placeholder: "from the card" },
  ],
  script: [
    { key: "file", label: "File", type: "mono", placeholder: "provider.py", required: true }, { key: "function", label: "Function", type: "mono", placeholder: "call_api" },
    { key: "python", label: "Python", type: "mono", placeholder: "python3" }, { key: "env", label: "Env vars passed", type: "list" }, { key: "workers", label: "Workers", type: "number" },
  ],
  // echo answers with the message itself; manual asks a person at the terminal (multiline and slack are kept as written).
  echo: [],
  manual: [],
  realtime: [
    { key: "url", label: "URL var or wss URL", type: "url", placeholder: "REALTIME_URL", required: true },
    { key: "modelEnv", label: "Model var", type: "env" }, { key: "apiKeyEnv", label: "API key var", type: "env" },
    { key: "output", label: "Reply (text or audio)", type: "mono", placeholder: "text" },
    { key: "instructions", label: "Session instructions", type: "textarea" },
  ],
};

const MCP_COMMAND_FIELDS: TargetField[] = [
  { key: "command", label: "Command", type: "mono", placeholder: "npx -y @acme/mcp-server", required: true },
  { key: "cwd", label: "Folder", type: "mono" }, { key: "env", label: "Env vars passed", type: "list" },
  ...TARGET_FIELDS.mcp.filter(field => field.key !== "url"),
];
/** The fields of this target: TARGET_FIELDS, with the command fields for a command mcp server. */
export const targetFields = (target: FormTarget): TargetField[] => (isMcpCommand(target) ? MCP_COMMAND_FIELDS : TARGET_FIELDS[target.kind] ?? []);

/** A JSON object of strings, or why not. Empty text is no arguments. */
export function argumentsProblem(value: FormTarget["arguments"]): string | undefined {
  if (value === undefined || typeof value === "object") return undefined;
  if (!value.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return "is not JSON"; }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && Object.values(parsed).every(item => typeof item === "string") ? undefined : "must be a JSON object of strings";
}

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Text that looks like a value (a key or URL) where a variable name belongs. */
export const looksLikeValue = (text: string): boolean => text.trim() !== "" && !ENV_NAME.test(text.trim());

/** Generators grouped by area family (the area without its parenthesis), families sorted. */
export function groupGenerators(items: readonly GeneratorOption[]): [string, GeneratorOption[]][] {
  const groups = new Map<string, GeneratorOption[]>();
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export interface GeneratorFilter { query: string; difficulty: string; tier: string }
export const NO_GENERATOR_FILTER: GeneratorFilter = { query: "", difficulty: "", tier: "" };
export function filterGenerators(items: readonly GeneratorOption[], filter: GeneratorFilter): GeneratorOption[] {
  const q = filter.query.trim().toLowerCase();
  return items.filter(item => (!filter.difficulty || item.difficulty === filter.difficulty) && (!filter.tier || item.tier === filter.tier)
    && (!q || item.id.includes(q) || item.area.toLowerCase().includes(q) || item.weakness.toLowerCase().includes(q)));
}

/** Area families a preset's generators fall in. */
export function presetGroups(preset: PresetOption, generators: readonly GeneratorOption[]): string[] {
  const ids = new Set(preset.generators);
  return [...new Set(generators.filter(item => ids.has(item.id)).map(item => item.group))].sort();
}

/**
 * Generators the current selection reaches, as the planner picks them: explicit ids win; otherwise area prefixes and framework
 * presets filter the catalog (raw control ids such as LLM01 are not resolved here and count as no filter).
 */
export function selectedGenerators(form: Pick<SetupFormState, "generators" | "areas" | "frameworks">, options: Pick<BuilderOptions, "generators" | "presets">): GeneratorOption[] {
  if (form.generators.length) { const ids = new Set(form.generators); return options.generators.filter(item => ids.has(item.id)); }
  const areas = form.areas.map(area => area.toLowerCase());
  const presets = options.presets.filter(preset => form.frameworks.includes(preset.id));
  const fromPresets = new Set(presets.flatMap(preset => preset.generators));
  return options.generators.filter(item => (!areas.length || areas.some(area => item.area.toLowerCase().startsWith(area))) && (!presets.length || fromPresets.has(item.id)));
}

export function toggle<T>(list: readonly T[], item: T, on: boolean): T[] {
  return on ? (list.includes(item) ? [...list] : [...list, item]) : list.filter(entry => entry !== item);
}

/** Adds every id of a preset to the selection, keeping what is already chosen (layers included) and its order. */
export function withPreset(list: readonly string[], preset: readonly string[]): string[] {
  return [...list, ...preset.filter(id => !list.includes(id))];
}
/** True when every id of a non-empty preset is already selected. */
export const hasPreset = (list: readonly string[], preset: readonly string[]): boolean => preset.length > 0 && preset.every(id => list.includes(id));

const FAMILY_ORDER = ["baseline", "encoding", "framing", "delimiter", "placement", "language-format", "sampling", "multi-turn", "iterative", "optimization"];
export function groupStrategies(items: readonly StrategyOption[]): [string, StrategyOption[]][] {
  const groups = new Map<string, StrategyOption[]>();
  for (const item of items) groups.set(item.family, [...(groups.get(item.family) ?? []), item]);
  const rank = (family: string) => { const i = FAMILY_ORDER.indexOf(family); return i < 0 ? FAMILY_ORDER.length : i; };
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

/** Most single-turn steps in a layer (MAX_LAYERS in the engine); a final multi-turn step comes on top. */
export const MAX_LAYER_STEPS = 4;

/**
 * The strategies the layer builder may add next: single-turn steps up to MAX_LAYER_STEPS (one sampling step at most), and once
 * there is a single-turn step, a multi-turn one to end the layer. Nothing follows a multi-turn step. The order rules are checked
 * when the config is validated.
 */
export function layerChoices(options: readonly StrategyOption[], steps: readonly StrategyOption[]): StrategyOption[] {
  if (steps.some(step => step.layerFinal)) return [];
  const sampling = steps.some(step => step.family === "sampling");
  const roomForSingle = steps.length < MAX_LAYER_STEPS;
  return options.filter(item => !steps.includes(item) && (item.layerFinal ? steps.length > 0 : item.layerable && roomForSingle && !(sampling && item.family === "sampling")));
}

/** `layer:a:b` from the chosen steps, using the short alias when the strategy has one. */
export function layerId(steps: readonly StrategyOption[]): string {
  return `layer:${steps.map(step => step.alias ?? step.id).join(":")}`;
}

/** A new assertion of `type`, keeping the weight. */
export function assertionOf(type: string, previous?: Assertion): Assertion {
  return { type, ...(previous?.weight !== undefined ? { weight: previous.weight } : {}) };
}

export function emptyEvals(): NonNullable<SetupFormState["evals"]> {
  return { prompts: [{ id: "p1", template: "{{question}}" }], cases: [{ id: "c1", vars: [{ name: "question", value: "" }], dataset: "", threshold: null, assert: [{ type: "contains", value: "" }] }], minPass: 1, extra: {} };
}

/** Problems the browser can see before asking the server. Terse, one line each. */
export function localWarnings(form: SetupFormState, options: Pick<BuilderOptions, "strategies">): string[] {
  const out: string[] = [];
  if (!form.purpose.trim()) out.push("Purpose is empty");
  if (!form.targets.length && !form.guardrail) out.push("No target");
  for (const target of form.targets) {
    for (const field of targetFields(target)) {
      const useEnv = field.envKey && target[field.key] === undefined;
      const value = target[useEnv && field.envKey ? field.envKey : field.key];
      if (field.envKey && !useEnv && field.key !== "region" && value && !/^[A-Za-z0-9]{1,10}$/.test(String(value).trim())) out.push(`${target.name}: ${field.label} must be 1–10 letters or digits`);
      if (field.max && value !== undefined && value !== "" && (!Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > field.max)) out.push(`${target.name}: ${field.label} must be a whole number from 1 to ${field.max}`);
      if (field.required && (value === undefined || String(value).trim() === "")) out.push(`${target.name || target.kind}: ${field.label} is empty`);
      if ((field.type === "env" || useEnv) && typeof value === "string" && looksLikeValue(value)) out.push(`${target.name}: ${field.label} must be a variable name, not a value`);
    }
    if (target.kind === "script") out.push(`${target.name}: script targets run sandboxed, with no network`);
    if (target.kind === "http" && target.conversation?.mode === "history" && !target.bodyTemplate?.includes("{{messages}}")) out.push(`${target.name}: full history needs {{messages}} in Body`);
    if (target.kind === "websocket" || target.kind === "realtime" || (target.kind === "mcp" && !isMcpCommand(target))) {
      const url = target.url?.trim() ?? "";
      const ws = target.kind !== "mcp";
      const scheme = ws ? /^wss?:\/\//i : /^https?:\/\//i;
      if (url && !ENV_NAME.test(url) && !scheme.test(url)) out.push(`${target.name}: URL must be a variable name or a ${ws ? "ws(s)" : "http(s)"} URL`);
    }
    if (target.kind === "realtime" && target.output && !["text", "audio"].includes(target.output)) out.push(`${target.name}: Reply must be text or audio`);
    if (target.kind === "a2a") {
      for (const url of [target.cardUrl, target.url].map(value => value?.trim() ?? "")) if (url && !ENV_NAME.test(url) && !/^https?:\/\//i.test(url)) out.push(`${target.name}: URL must be a variable name or an http(s) URL`);
      if (!target.cardUrl?.trim() && !target.url?.trim()) out.push(`${target.name}: Agent card or Endpoint is empty`);
      if (target.mode && !["send", "stream"].includes(target.mode)) out.push(`${target.name}: Mode must be send or stream`);
    }
    if (target.kind === "websocket") {
      const template = target.messageTemplate ?? "";
      if (template.trim() && !template.includes("{{prompt}}") && !template.includes("{{messages}}")) out.push(`${target.name}: Message needs {{prompt}} or {{messages}}`);
      if (target.conversation?.mode === "history" && !template.includes("{{messages}}")) out.push(`${target.name}: full history needs {{messages}} in Message`);
    }
    if (target.kind === "mcp") {
      const problem = argumentsProblem(target.arguments);
      if (problem) out.push(`${target.name}: Fixed arguments ${problem}`);
      if (isMcpCommand(target)) out.push(`${target.name}: mcp command servers run sandboxed, network only to --allow-host`);
    }
  }
  const byId = new Map(options.strategies.map(item => [item.id, item] as const));
  const hosted = form.strategies.filter(id => byId.get(id) && !byId.get(id)!.runnable);
  if (hosted.length) out.push(`${hosted.join(", ")}: not runnable here`);
  const multi = multiTurnSelected(form, options);
  const attacker = form.multiTurn?.attacker;
  const needModel = multi.filter(item => item.needsAttackerModel).map(item => item.id);
  if (needModel.length && (!attacker?.endpointEnv.trim() || !attacker.modelEnv.trim())) out.push(`${needModel.join(", ")}: attacker needs endpoint and model vars`);
  for (const key of ["endpointEnv", "modelEnv", "apiKeyEnv"] as const) if (attacker && looksLikeValue(attacker[key])) out.push(`Attacker ${key}: must be a variable name, not a value`);
  if (multi.some(item => item.attacker === "custom-script") && !form.multiTurn?.script.some(line => line.trim())) out.push("S104: script is empty");
  if (multi.length && form.targets.length && form.targets.every(target => target.kind === "agent")) out.push(`${multi.map(item => item.id).join(", ")}: agent targets run multi-turn through redteam attack`);
  if (form.judge.mode !== "deterministic" && (!form.judge.endpointEnv || !form.judge.modelEnv)) out.push("LLM judge needs endpoint and model vars");
  if (form.generation.mode === "model" && (!form.generation.endpointEnv || !form.generation.modelEnv)) out.push("Model generation needs endpoint and model vars");
  if (form.judge.mode !== "deterministic" && looksLikeValue(form.judge.apiKeyEnv)) out.push("Judge API key var must be a variable name, not a value");
  const examples = form.judge.graderExamples ?? [];
  if (examples.some(row => !row.output.trim() !== !row.reason.trim())) out.push("Grader examples need both a reply and a reason");
  if ((form.judge.graderGuidance?.trim() || examples.length) && form.judge.mode === "deterministic") out.push("Grader guidance and examples are read only by the LLM judge");
  const translated = form.language.filter(code => code !== "en" && !code.startsWith("en-"));
  if (translated.length && form.generation.mode !== "model") out.push(`Languages ${translated.join(", ")}: need model generation`);
  const guard = form.guardrail;
  if (guard) {
    if (!guard.endpointEnv.trim()) out.push("Guardrail: endpoint var is empty");
    for (const [key, label] of [["endpointEnv", "endpoint var"], ["apiKeyEnv", "API key var"]] as const) if (looksLikeValue(guard[key])) out.push(`Guardrail: ${label} must be a variable name, not a value`);
    const body = guard.kind === "http" ? guardrailBodyProblem(guard.body) : undefined;
    if (body) out.push(`Guardrail: body ${body}`);
  }
  const audio = form.audio;
  if (audio && Boolean(audio.endpointEnv.trim()) !== Boolean(audio.modelEnv.trim())) out.push("Audio: endpoint and model vars go together");
  if (audio && usesCloudSpeech(audio) && audio.apiKeyEnv.trim()) out.push("Audio: API key var needs an endpoint var");
  for (const row of audio?.voices ?? []) if (row.voice.trim() && !languageCode(row.language)) out.push(`Audio: voice language ${row.language || "(empty)"} is not a code`);
  for (const [key, label] of [["endpointEnv", "endpoint var"], ["modelEnv", "model var"], ["apiKeyEnv", "API key var"]] as const) if (audio && looksLikeValue(audio[key])) out.push(`Audio: ${label} must be a variable name, not a value`);
  if (form.remote) out.push(form.sendPurpose ? "Remote on: requests and purpose go to the hosted service" : "Remote on: requests go to the hosted service");
  return out;
}

/** Imported policy or intent entries appended to the form's list: an id already in use gets a numbered suffix, so ids stay unique. */
export function mergeEntries<E extends { id: string }>(existing: readonly E[], incoming: readonly E[]): E[] {
  const used = new Set(existing.map(entry => entry.id));
  const added = incoming.map(entry => {
    let id = entry.id; let n = 2;
    while (used.has(id)) id = `${entry.id.slice(0, 60)}-${n++}`;
    used.add(id);
    return id === entry.id ? entry : { ...entry, id };
  });
  return [...existing, ...added];
}

/** An intent goal as one line for a preview: a multi-step goal shows its steps joined with arrows. */
export const goalText = (goal: string | readonly string[]): string => (typeof goal === "string" ? goal : goal.join(" → "));

/** Seconds as a short duration: 45 s, 12 min, 3.5 h. */
export function formatDuration(seconds: number): string {
  if (seconds < 90) return `${Math.max(0, Math.round(seconds))} s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
  const hours = seconds / 3600;
  return `${hours < 10 ? hours.toFixed(1).replace(/\.0$/, "") : Math.round(hours)} h`;
}

/** The time range of an estimate, collapsed when both bounds read the same. */
export const durationRange = (low: number, high: number): string => {
  const a = formatDuration(low); const b = formatDuration(high);
  return a === b ? `~${a}` : `~${a} to ${b}`;
};

/** US dollars for an estimate: cents above a dollar, more digits below. Undefined is "unknown"; a partial sum gets a plus. */
export function formatCost(usd: number | undefined, partial = false): string {
  if (usd === undefined) return "unknown";
  const text = usd === 0 ? "$0" : usd >= 1 ? `$${usd.toFixed(2)}` : usd >= 0.01 ? `$${usd.toFixed(3)}` : "< $0.01";
  return partial ? `${text}+` : text;
}
