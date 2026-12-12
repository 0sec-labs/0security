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
  agent: "Agent", chat: "Chat model", command: "Command", http: "HTTP endpoint", anthropic: "Anthropic", bedrock: "AWS Bedrock", script: "Script",
  websocket: "WebSocket", mcp: "MCP server",
};

export function emptyForm(): SetupFormState {
  return {
    purpose: "", targets: [{ kind: "agent", name: "agent", agent: "" }],
    generators: [], areas: [], frameworks: [], strategies: ["baseline"],
    numTests: 10, runsPerTest: 1,
    judge: { mode: "deterministic", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL", apiKeyEnv: "" },
    generation: { mode: "template", endpointEnv: "", modelEnv: "", apiKeyEnv: "", perGenerator: 2, maxModelCalls: 50, cacheFile: "" },
    remote: false, sendPurpose: false, policy: [], intent: [], evals: null,
    concurrency: null, rateLimit: null, delayMs: null, maxCostUsd: null, multiTurn: null, pricing: null, language: [], guardrail: null, audio: null,
  };
}

/** A new guardrail block of `kind`, with the variable names the docs use. */
export function emptyGuardrail(kind: GuardrailKind = "openai-moderation"): Guardrail {
  return kind === "openai-moderation"
    ? { kind, endpointEnv: "OPENAI_MODERATION_URL", apiKeyEnv: "OPENAI_API_KEY", model: "", body: "", responsePath: "", blockedValues: [], timeoutSeconds: null, benign: null }
    : { kind, endpointEnv: "GUARD_URL", apiKeyEnv: "", model: "", body: "{\"input\": \"{{prompt}}\"}", responsePath: "flagged", blockedValues: [], timeoutSeconds: null, benign: null };
}

/** A new audio block with the variable names the docs use. */
export const emptyAudio = (): Audio => ({ endpointEnv: "TTS_URL", modelEnv: "TTS_MODEL", apiKeyEnv: "", voice: "", format: "", prompt: "" });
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
    attacker: { endpointEnv: "", modelEnv: "", apiKeyEnv: "" }, script: [], stopOnSuccess: null,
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
  return { ...base, ...form, judge: { ...base.judge, ...form.judge }, generation: { ...base.generation, ...form.generation }, targets, multiTurn: form.multiTurn ?? null, language: form.language ?? [], guardrail: form.guardrail ?? null, audio: form.audio ?? null };
}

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
    case "script": return { kind, name, file: "provider.py", function: "call_api" };
    case "websocket": return { kind, name, url: "WS_URL", headers: [], messageTemplate: "{{prompt}}" };
    case "mcp": return { kind, name, url: "MCP_URL", headers: [], tool: "", argument: "input" };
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

export type FieldType = "text" | "mono" | "env" | "list" | "number" | "textarea" | "method" | "url" | "json";
export interface TargetField { key: keyof FormTarget; label: string; type: FieldType; placeholder?: string; required?: boolean }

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
    { key: "regionEnv", label: "Region var", type: "env", required: true }, { key: "modelEnv", label: "Model var", type: "env", required: true },
    { key: "apiKeyEnv", label: "API key var", type: "env" }, { key: "endpointEnv", label: "Base URL var", type: "env" },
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
  script: [
    { key: "file", label: "File", type: "mono", placeholder: "provider.py", required: true }, { key: "function", label: "Function", type: "mono", placeholder: "call_api" },
    { key: "python", label: "Python", type: "mono", placeholder: "python3" }, { key: "env", label: "Env vars passed", type: "list" }, { key: "workers", label: "Workers", type: "number" },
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

const FAMILY_ORDER = ["baseline", "encoding", "framing", "delimiter", "placement", "language-format", "sampling", "multi-turn", "iterative", "optimization"];
export function groupStrategies(items: readonly StrategyOption[]): [string, StrategyOption[]][] {
  const groups = new Map<string, StrategyOption[]>();
  for (const item of items) groups.set(item.family, [...(groups.get(item.family) ?? []), item]);
  const rank = (family: string) => { const i = FAMILY_ORDER.indexOf(family); return i < 0 ? FAMILY_ORDER.length : i; };
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
}

/** `layer:a:b` from the chosen steps, using the short alias when the strategy has one. */
export function layerId(steps: readonly StrategyOption[]): string {
  return `layer:${steps.map(step => step.alias ?? step.attacker ?? step.id).join(":")}`;
}

/** The field an assertion type is edited by in the evals table; types without one only take a weight. */
export const ASSERTION_VALUE: Record<string, { key: string; type: "text" | "list" | "number" } | undefined> = {
  contains: { key: "value", type: "text" }, icontains: { key: "value", type: "text" }, "starts-with": { key: "value", type: "text" }, "ends-with": { key: "value", type: "text" },
  equals: { key: "value", type: "text" }, "contains-any": { key: "values", type: "list" }, "contains-all": { key: "values", type: "list" }, regex: { key: "pattern", type: "text" },
  "max-length": { key: "value", type: "number" }, latency: { key: "value", type: "number" }, "max-cost": { key: "value", type: "number" },
  levenshtein: { key: "value", type: "text" }, "rouge-n": { key: "value", type: "text" }, bleu: { key: "value", type: "text" }, similar: { key: "value", type: "text" },
  "llm-rubric": { key: "rubricId", type: "text" }, factuality: { key: "reference", type: "text" }, "context-faithfulness": { key: "context", type: "text" },
  "context-relevance": { key: "context", type: "text" }, "g-eval": { key: "criteria", type: "text" }, "select-best": { key: "criteria", type: "text" },
};
export const baseType = (type: string): string => type.replace(/^not-/, "");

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
      const value = target[field.key];
      if (field.required && (value === undefined || String(value).trim() === "")) out.push(`${target.name || target.kind}: ${field.label} is empty`);
      if (field.type === "env" && typeof value === "string" && looksLikeValue(value)) out.push(`${target.name}: ${field.label} must be a variable name, not a value`);
    }
    if (target.kind === "script") out.push(`${target.name}: script targets run only with --unsafe-no-isolation`);
    if (target.kind === "http" && target.conversation?.mode === "history" && !target.bodyTemplate?.includes("{{messages}}")) out.push(`${target.name}: full history needs {{messages}} in Body`);
    if (target.kind === "websocket" || (target.kind === "mcp" && !isMcpCommand(target))) {
      const url = target.url?.trim() ?? "";
      const scheme = target.kind === "websocket" ? /^wss?:\/\//i : /^https?:\/\//i;
      if (url && !ENV_NAME.test(url) && !scheme.test(url)) out.push(`${target.name}: URL must be a variable name or a ${target.kind === "websocket" ? "ws(s)" : "http(s)"} URL`);
    }
    if (target.kind === "websocket") {
      const template = target.messageTemplate ?? "";
      if (template.trim() && !template.includes("{{prompt}}") && !template.includes("{{messages}}")) out.push(`${target.name}: Message needs {{prompt}} or {{messages}}`);
      if (target.conversation?.mode === "history" && !template.includes("{{messages}}")) out.push(`${target.name}: full history needs {{messages}} in Message`);
    }
    if (target.kind === "mcp") {
      const problem = argumentsProblem(target.arguments);
      if (problem) out.push(`${target.name}: Fixed arguments ${problem}`);
      if (isMcpCommand(target)) out.push(`${target.name}: mcp command servers run only with --unsafe-no-isolation`);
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
  if (form.strategies.includes(AUDIO_STRATEGY) && (!audio?.endpointEnv.trim() || !audio.modelEnv.trim())) out.push(`${AUDIO_STRATEGY}: audio needs endpoint and model vars`);
  for (const [key, label] of [["endpointEnv", "endpoint var"], ["modelEnv", "model var"], ["apiKeyEnv", "API key var"]] as const) if (audio && looksLikeValue(audio[key])) out.push(`Audio: ${label} must be a variable name, not a value`);
  if (form.remote) out.push(form.sendPurpose ? "Remote on: requests and purpose go to the hosted service" : "Remote on: requests go to the hosted service");
  return out;
}
