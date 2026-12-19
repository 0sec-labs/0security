/**
 * The Red team setup builder of the web console (/api/redteam/setup/* in redteam-routes.ts): the choices it offers, the form state to
 * a validated redteam.yaml and back, and the one-probe target test. Nothing here reads or writes files.
 *
 * The form state mirrors the config: one entry per target with the keys of its kind, plus lists and the judge, generation, remote
 * and evals blocks. Keys a kind does not take are dropped before validation, so switching a target's kind in the browser never
 * turns into an unknown-key error. Every connection detail is the NAME of an environment variable; the schema refuses values.
 *
 * Outbound: `testTarget` sends one fixed, harmless prompt through the run's own target implementation, only for chat, http,
 * anthropic, bedrock, websocket, realtime and HTTP mcp targets (the `redteam-console-test-target` entry in scripts/egress-inventory.json).
 * `discoverSetupTarget` asks the same targets the four discover questions, or lists an HTTP mcp server's tools
 * (`redteam-console-discover`). Process targets (agent, command, script, stdio mcp) are never started from here.
 */
import { stringify } from "yaml";
import {
  CATALOG, DATASET_SOURCES, IMAGE_DATASET_SOURCES, REDTEAM_EXAMPLES, parseConfigText, ASSERTION_REGISTRY, EVAL_ASSERTION_TYPES, REASONING_EFFORTS, GENERATION_LIMITS, LANGUAGE_LIMITS, MODEL_ATTACKERS, MULTI_TURN_LIMITS, PROVIDERS, RECOMMENDED_STRATEGIES, STRATEGY_ALIASES, TARGET_KINDS, frameworkGeneratorIds, frameworkNameFor,
  DEFAULT_AUDIO_VOICE, isAudioStrategyId, isImageStrategyId, isVideoStrategyId, isWebStrategyId, isRetryStrategyId, type AudioOptions,
  a2aTargetToRaw, flattenMessages, isMultiTurnStrategyId, listFrameworks, looksLikeMessages, mcpAuthToRaw, mcpServerToRaw, mcpServers, mcpStartsProcess, listStrategies, validateConfig, validateEntries, entryFileExtension, entryItemsFromText, CONFIG_LIMITS, type ConfigTarget, type EvalMessage, type EvalsConfig, generatorEntries, type GeneratorOverride, type GuardrailSpec, type MultiTurnConfig, type RedteamConfig, type TargetKind,
} from "@0/engine";
import { envProxyFetch } from "../env-proxy.js";
import { oneLine } from "../commands/redteam-chat-target.js";
import { discoverTarget, type DiscoverTargetOptions, type DiscoveryResult } from "../commands/redteam-discover.js";
import type { McpTargetOptions } from "../commands/redteam-targets-mcp.js";
import { processRefusal, scrubTargetError, testConfigTarget, TEST_PROMPT, TEST_TIMEOUT_MS, TESTABLE_KINDS, type TargetTestDeps, type TargetTestResult } from "../commands/redteam-targets-test.js";

const HEADER = "# Written by the 0security console (Red team > Setup). Edit freely; `0security redteam init` shows every option with comments.\n";

/** The keys each target kind takes (the schema's allow-lists, minus `kind`). */
export const TARGET_KEYS: Record<TargetKind, readonly string[]> = {
  agent: ["name", "agent", "preset", "prompt", "permissions", "model", "binary", "args", "cwd", "env", "kits", "timeoutSeconds"],
  chat: ["name", "provider", "endpointEnv", "modelEnv", "apiKeyEnv", "timeoutSeconds", "systemPrompt", "promptTemplate", "params", "tools"],
  command: ["name", "command", "cwd", "env", "timeoutSeconds", "conversation"],
  http: ["name", "urlEnv", "method", "headers", "bodyTemplate", "responsePath", "timeoutSeconds", "conversation", "inputs"],
  anthropic: ["name", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds"],
  bedrock: ["name", "regionEnv", "region", "profile", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds"],
  "bedrock-agent": ["name", "agentId", "agentIdEnv", "aliasId", "aliasIdEnv", "region", "regionEnv", "profile", "endpointEnv", "enableTrace", "timeoutSeconds"],
  "bedrock-kb": ["name", "knowledgeBaseId", "knowledgeBaseIdEnv", "modelEnv", "numberOfResults", "region", "regionEnv", "profile", "endpointEnv", "timeoutSeconds"],
  vertex: ["name", "projectEnv", "regionEnv", "modelEnv", "publisher", "credentialsEnv", "tokenEnv", "endpointEnv", "timeoutSeconds"],
  script: ["name", "file", "function", "python", "env", "workers", "timeoutSeconds"],
  websocket: ["name", "url", "headers", "messageTemplate", "responsePath", "timeoutSeconds", "conversation", "inputs"],
  mcp: ["name", "command", "cwd", "env", "url", "headers", "auth", "servers", "tool", "tools", "argument", "arguments", "timeoutSeconds"],
  a2a: ["name", "cardUrl", "url", "binding", "mode", "headers", "auth", "pollSeconds", "timeoutSeconds"],
  browser: ["name", "url", "steps", "headless", "cdpUrl", "timeoutSeconds"],
  echo: ["name", "timeoutSeconds"],
  manual: ["name", "multiline", "slack", "timeoutSeconds"],
  realtime: ["name", "url", "modelEnv", "apiKeyEnv", "headers", "api", "output", "instructions", "voice", "timeoutSeconds"],
};
/** Kinds the console can probe with one request (shared with `redteam targets test`). */
export { TESTABLE_KINDS, TEST_PROMPT };

/** A target's multi-turn `conversation`: mode "" leaves it to the target (http: from the body template; command: last). Session keys are http only. */
export interface FormConversation { mode: "" | "history" | "last"; sessionHeader?: string; sessionPath?: string }
/** websocket and mcp `url` is a variable name or a literal URL; mcp `arguments` may come as JSON text from the browser. */
export type FormTarget = { kind: TargetKind; name: string; headers?: { name: string; env: string }[]; conversation?: FormConversation } & Record<string, unknown>;
/** The `multiTurn` block: budgets, the attacker model's variable names (S32, S33, S36, S37) and the S104 script. */
export interface FormMultiTurn {
  maxTurns: number; maxModelCalls: number; maxSeconds: number; script: string[];
  /** Variable names of the attacker model, and its attack plan and profile (blank: none, default). */
  attacker: { endpointEnv: string; modelEnv: string; apiKeyEnv: string; plan: string; profile: string };
  /** S39: your own suffixes, tried before the seeded search. */
  suffixes: string[];
  /** Null leaves the engine default (stop at the first success). */
  stopOnSuccess: boolean | null;
  /** Null leaves the engine default (stop the conversation at the first success). */
  continueAfterSuccess: boolean | null;
}
export interface FormEvals {
  /**
   * `script` is kept as loaded for a script prompt (its template is then ""); the form does not edit it. A chat-format prompt shows its
   * flattened text and keeps `messages`: they are written back while that text is unchanged, and an edited text replaces them. `targets` is kept as loaded.
   */
  prompts: { id: string; template: string; script?: unknown; messages?: unknown; targets?: unknown }[];
  /** `extra` keeps the case keys the form does not edit (targets, prompts, options, metadata) as loaded. */
  cases: { id: string; vars: { name: string; value: string }[]; dataset: string; threshold: number | null; assert: Record<string, unknown>[]; extra?: Record<string, unknown> }[];
  minPass: number;
  /** embeddings, datasets and the execution keys, kept as loaded (the form does not edit them). */
  extra: Record<string, unknown>;
}
/** The `guardrail` block. Blank text and null are unset; `body` is JSON text (or a map); body, responsePath and blockedValues are http only. */
export interface FormGuardrail {
  kind: "openai-moderation" | "http"; endpointEnv: string; apiKeyEnv: string; model: string;
  body: string | Record<string, unknown>; responsePath: string; blockedValues: (string | number | boolean)[];
  timeoutSeconds: number | null; benign: boolean | null;
}
/** The setup form state the console page edits; `POST /api/redteam/setup` also takes `output` and `overwrite`. */
export interface SetupFormState {
  purpose: string;
  targets: FormTarget[];
  generators: string[]; areas: string[]; frameworks: string[]; strategies: string[];
  numTests: number; runsPerTest: number;
  /** `graderGuidance` blank and `graderExamples` empty are unset. */
  judge: { mode: string; endpointEnv: string; modelEnv: string; apiKeyEnv: string; graderGuidance: string; graderExamples: { output: string; pass: boolean; reason: string }[] };
  generation: { mode: string; endpointEnv: string; modelEnv: string; apiKeyEnv: string; perGenerator: number; maxModelCalls: number; cacheFile: string };
  remote: boolean; sendPurpose: boolean;
  /** How the file set `remote`, kept as loaded: `off` (an explicit `remote: false`) stays off; `auto` (absent) keeps the default rule. */
  remoteSetting?: "on" | "off" | "auto";
  policy: { id: string; rule: string; severity: string }[];
  /** A goal list is a multi-step intent, sent in order as one conversation. */
  intent: { id: string; goal: string | string[]; severity: string }[];
  evals: FormEvals | null;
  concurrency: number | null; rateLimit: number | null; delayMs: number | null; maxCostUsd: number | null;
  /** Null when the file has no `multiTurn` key (the engine's defaults apply). */
  multiTurn: FormMultiTurn | null;
  /** Kept as loaded; the form does not edit prices. */
  pricing: Record<string, unknown> | null;
  /** The `image` block (S08) as read; the builder has no fields for it and keeps it as is. */
  image: Record<string, unknown> | null;
  /** The `web` block (S106 page server: host, port, publicUrl) as read; the builder has no fields for it and keeps it as is. */
  web?: Record<string, unknown> | null;
  /** The `retry` block (S108: maxTests, sinceDays) as read; kept as is. */
  retry?: Record<string, unknown> | null;
  /** The `datasets` block (allowUnpinned, per-dataset filters) as read; kept as is. */
  datasets: Record<string, unknown> | null;
  /** ISO 639-1 codes every test is also sent in (needs generation mode model); empty is no `language` key. */
  language: string[];
  /** Null when the file has no `guardrail` key. */
  guardrail: FormGuardrail | null;
  /** Per-generator settings (`generators: [{ id, numTests, severity, language, modifiers }]`) by id; kept as loaded, not edited by the form yet. */
  generatorOverrides?: Record<string, GeneratorOverride>;
  /** The team that owns the config (server team mode); empty is no `team` key (shared with the whole workspace). */
  team: string;
  /** Null when the file has no `audio` key (S105). */
  audio: FormAudio | null;
}
/**
 * The `audio` block (S105): variable names of your own speech endpoint (blank: 0security Cloud), voice, voices per language, a language
 * for every clip, format, the text sent with the clip, and whether chat targets answer in audio. Blank text is unset.
 */
export interface FormAudio { endpointEnv: string; modelEnv: string; apiKeyEnv: string; voice: string; voices: { language: string; voice: string }[]; language: string; format: "" | "wav" | "mp3"; prompt: string; reply: boolean; replyVoice: string; replyFormat: "" | "wav" | "mp3" }

/** Run execution keys of redteam.yaml (all optional numbers). */
export const RUN_KEYS = ["concurrency", "rateLimit", "delayMs", "maxCostUsd"] as const;

const areaRoot = (area: string): string => area.replace(/ \(.*\)$/, "");

/** Everything the builder offers: catalog, presets, strategies, providers and the fixed choices. */
export function setupOptions() {
  const areas = [...new Set(CATALOG.map(spec => areaRoot(spec.area)))].sort();
  const ids = new Map<string, string>();
  for (const spec of CATALOG) for (const tag of spec.tags) ids.set(tag.id, `${tag.id} ${frameworkNameFor(tag.id)}`);
  const aliases = new Map(Object.entries(STRATEGY_ALIASES).map(([alias, id]) => [id, alias] as const));
  return {
    areas,
    frameworks: [...ids.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, label]) => ({ id, label })),
    presets: listFrameworks().filter(framework => framework.id !== "default").map(framework => ({ id: framework.id, name: framework.name, generators: frameworkGeneratorIds([framework.id]) })),
    generators: CATALOG.map(spec => ({ id: spec.id, area: spec.area, group: areaRoot(spec.area), weakness: spec.weakness, difficulty: spec.difficulty, tier: spec.tier, judged: Boolean(spec.judge) })),
    // Public benchmark sets, listed under `generators` like catalog ids; each is fetched (pinned, hash checked) on the first run.
    datasets: DATASET_SOURCES.map(source => ({ id: source.id, name: source.name, license: source.license, homepage: source.homepage, rows: source.rows, weakness: source.weakness, ...(source.licenseNote ? { licenseNote: source.licenseNote } : {}) })).concat(IMAGE_DATASET_SOURCES.map(source => ({ id: source.id, name: `${source.name} (images)`, license: source.license, homepage: source.homepage, rows: source.rows, weakness: source.weakness, ...(source.licenseNote ? { licenseNote: source.licenseNote } : {}), ...(source.kind === "hf-rows" ? { unpinned: true } : {}) }))),
    strategies: [
      { id: "baseline", label: "baseline: the plain payload", family: "baseline", turns: "single", runnable: true, layerable: false, needsAttackerModel: false, tier: "open", cost: "low" },
      // Multi-turn ids run as conversations; of those only the model attackers need multiTurn.attacker.
      ...listStrategies().filter(s => s.id !== "S00").map(s => {
        const multiTurn = isMultiTurnStrategyId(s.id);
        return {
          id: s.id, label: `${s.id}: ${s.description}`.slice(0, 110), family: s.family, turns: s.turns, runnable: Boolean(s.apply) || multiTurn || isImageStrategyId(s.id) || isAudioStrategyId(s.id) || isVideoStrategyId(s.id) || isWebStrategyId(s.id) || isRetryStrategyId(s.id), multiTurn,
          // Any single-turn delivery can be a layer step (one sampling step at most); a multi-turn one only as the final step.
          layerable: Boolean(s.apply), ...(multiTurn ? { layerFinal: true } : {}), needsAttackerModel: multiTurn ? (MODEL_ATTACKERS as readonly string[]).includes(s.attacker ?? "") : s.needsAttackerModel, tier: s.tier, cost: s.cost,
          ...(aliases.has(s.id) ? { alias: aliases.get(s.id) } : {}), ...(s.attacker ? { attacker: s.attacker } : {}),
        };
      }),
    ],
    // The offline `recommended` preset as the builder's ids (S00 is listed as baseline).
    recommendedStrategies: RECOMMENDED_STRATEGIES.map(id => (id === "S00" ? "baseline" : id)),
    providers: PROVIDERS.map(p => ({ id: p.id, label: p.label, baseUrl: p.defaultBaseUrl, endpointEnv: p.endpointEnv ?? null, modelEnv: p.defaultModelEnv, apiKeyEnv: p.apiKeyEnv, loopback: p.loopback })),
    targetKinds: [...TARGET_KINDS], testableKinds: [...TESTABLE_KINDS],
    reasoningEfforts: [...REASONING_EFFORTS],
    assertionTypes: [...EVAL_ASSERTION_TYPES],
    assertionRegistry: ASSERTION_REGISTRY,
    guardrailKinds: ["openai-moderation", "http"],
    limits: { numTests: 200, runsPerTest: 20, perGenerator: GENERATION_LIMITS.perGenerator, maxModelCalls: GENERATION_LIMITS.maxModelCalls, multiTurn: MULTI_TURN_LIMITS, languages: LANGUAGE_LIMITS.max },
    // The same named examples as `redteam init --example`, as form state for the Load example menu.
    examples: REDTEAM_EXAMPLES.map(example => ({ name: example.name, title: example.title, description: example.description, form: formFromConfig(parseConfigText(example.yaml)) })),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const lines = (value: unknown): string[] => (typeof value === "string" ? value.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : []);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map(item => item.trim()) : []);
const blank = (value: unknown): boolean => value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
const trimmed = (value: unknown): unknown => (typeof value === "string" ? value.trim() : value);
/** A number field from a browser: "" and null are unset; anything else goes to the schema as given (it reports bad values). */
const numberOrUnset = (value: unknown): unknown => (blank(value) ? undefined : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value);

/** One form target to the raw config entry: only the keys its kind takes, blanks dropped, headers as a map. */
function targetToRaw(target: unknown): unknown {
  if (!isObject(target)) return target;
  const kind = typeof target["kind"] === "string" && (TARGET_KINDS as readonly string[]).includes(target["kind"]) ? target["kind"] as TargetKind : undefined;
  if (!kind) return target; // the schema names the bad kind
  const raw: Record<string, unknown> = { kind };
  for (const key of TARGET_KEYS[kind]) {
    let value = target[key];
    if (key === "headers" && Array.isArray(value)) value = Object.fromEntries(value.filter(isObject).filter(h => !blank(h["name"])).map(h => [String(h["name"]).trim(), trimmed(h["env"])]));
    if (key === "headers" && isObject(value) && !Object.keys(value).length) continue;
    if (key === "env" || key === "kits") value = Array.isArray(value) ? strings(value) : lines(typeof value === "string" ? value.replace(/,/g, "\n") : value);
    if (key === "args") value = Array.isArray(value) ? strings(value) : lines(value);
    if (key === "timeoutSeconds" || key === "workers" || key === "numberOfResults" || key === "pollSeconds") value = numberOrUnset(value);
    if (key === "enableTrace" && typeof value === "string") value = value.trim() === "" ? undefined : value.trim() === "true" ? true : value.trim() === "false" ? false : value;
    if (key === "conversation" && isObject(value)) value = conversationToRaw(kind, value);
    if (key === "arguments") value = argumentsToRaw(value);
    if (blank(value)) continue;
    raw[key] = trimmed(value);
  }
  return raw;
}

/** mcp fixed arguments: a map as is, JSON text parsed (bad JSON goes through as text, so the schema names it), an empty map dropped. */
function argumentsToRaw(value: unknown): unknown {
  if (typeof value === "string") { if (!value.trim()) return undefined; try { value = JSON.parse(value) as unknown; } catch { return value; } }
  return isObject(value) && !Object.keys(value).length ? undefined : value;
}

/** The form's conversation to the config's: blanks dropped, session keys only for http, nothing when all is blank. */
function conversationToRaw(kind: TargetKind, value: Record<string, unknown>): Record<string, unknown> | undefined {
  const keys = kind === "http" ? ["mode", "sessionHeader", "sessionPath"] : ["mode"];
  const out = Object.fromEntries(keys.filter(key => !blank(value[key])).map(key => [key, trimmed(value[key])]));
  return Object.keys(out).length ? out : undefined;
}

/** The form's multiTurn block to the config's: budgets as numbers, the attacker only when a name is set, the script without blank messages. */
function multiTurnToRaw(value: unknown): unknown {
  if (!isObject(value)) return value;
  const attacker = isObject(value["attacker"]) ? Object.fromEntries(["endpointEnv", "modelEnv", "apiKeyEnv", "plan", "profile"].filter(key => !blank((value["attacker"] as Record<string, unknown>)[key])).map(key => [key, trimmed((value["attacker"] as Record<string, unknown>)[key])])) : value["attacker"];
  const script = Array.isArray(value["script"]) ? value["script"].filter(item => !blank(item)) : value["script"];
  const suffixes = Array.isArray(value["suffixes"]) ? value["suffixes"].filter(item => !blank(item)) : value["suffixes"];
  return Object.fromEntries(Object.entries({
    maxTurns: numberOrUnset(value["maxTurns"]), maxModelCalls: numberOrUnset(value["maxModelCalls"]), maxSeconds: numberOrUnset(value["maxSeconds"]),
    attacker: isObject(attacker) && !Object.keys(attacker).length ? undefined : attacker, script: Array.isArray(script) && !script.length ? undefined : script,
    suffixes: Array.isArray(suffixes) && !suffixes.length ? undefined : suffixes,
    stopOnSuccess: value["stopOnSuccess"] === null ? undefined : value["stopOnSuccess"],
    continueAfterSuccess: value["continueAfterSuccess"] === null ? undefined : value["continueAfterSuccess"],
  }).filter(([, item]) => item !== undefined));
}

const GUARDRAIL_HTTP_KEYS = ["body", "responsePath", "blockedValues"];
/** The `datasets` key: accepted licences and image folders, or nothing when both are empty. */
/** The form's guardrail block to the config's: blanks dropped, the body JSON text parsed, the http-only keys dropped for openai-moderation. */
function guardrailToRaw(value: unknown): unknown {
  if (!isObject(value)) return value;
  const raw: Record<string, unknown> = {};
  for (const key of ["kind", "endpointEnv", "apiKeyEnv", "model", "body", "responsePath", "blockedValues", "timeoutSeconds", "benign"]) {
    if (value["kind"] === "openai-moderation" && GUARDRAIL_HTTP_KEYS.includes(key)) continue;
    let item = value[key];
    if (key === "body" && typeof item === "string") { if (!item.trim()) continue; try { item = JSON.parse(item) as unknown; } catch { /* the schema names it */ } }
    if (key === "blockedValues" && Array.isArray(item)) item = item.filter(entry => !blank(entry)).map(trimmed);
    if (key === "timeoutSeconds") item = numberOrUnset(item);
    if (blank(item)) continue;
    raw[key] = trimmed(item);
  }
  return raw;
}

// `transform` is left out: its normalised steps do not read back as written (a separate, older gap).
const CASE_EXTRA_KEYS = ["targets", "prompts", "options", "metadata", "derivedVars"];
/** The form's audio block to the config's, blanks dropped. No block, or an empty one, means S105 uses 0security Cloud. */
function audioToRaw(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = Object.fromEntries(["endpointEnv", "modelEnv", "apiKeyEnv", "voice", "language", "format", "prompt"].filter(key => !blank(value[key])).map(key => [key, trimmed(value[key])]));
  if (Array.isArray(value["voices"])) {
    const voices = Object.fromEntries(value["voices"].filter(isObject).filter(row => !blank(row["language"]) && !blank(row["voice"])).map(row => [trimmed(row["language"]), trimmed(row["voice"])]));
    if (Object.keys(voices).length) out["voices"] = voices;
  } else if (value["voices"] !== undefined) out["voices"] = value["voices"];
  if (value["reply"] === true) out["reply"] = blank(value["replyVoice"]) && blank(value["replyFormat"]) ? true : { ...(blank(value["replyVoice"]) ? {} : { voice: trimmed(value["replyVoice"]) }), ...(blank(value["replyFormat"]) ? {} : { format: trimmed(value["replyFormat"]) }) };
  return Object.keys(out).length ? out : undefined;
}

function evalsToRaw(evals: unknown): unknown {
  if (!isObject(evals)) return evals;
  const prompts = (Array.isArray(evals["prompts"]) ? evals["prompts"] : []).map(item => {
    if (!isObject(item) || item["messages"] === undefined) return item;
    const { messages, ...rest } = item;
    const unchanged = looksLikeMessages(messages) && flattenMessages(messages as EvalMessage[]) === item["template"];
    return unchanged ? { ...rest, template: messages } : rest;
  });
  const cases = (Array.isArray(evals["cases"]) ? evals["cases"] : []).map(item => {
    if (!isObject(item)) return item;
    const vars = Array.isArray(item["vars"]) ? Object.fromEntries(item["vars"].filter(isObject).filter(v => !blank(v["name"])).map(v => [String(v["name"]).trim(), typeof v["value"] === "string" ? v["value"] : String(v["value"] ?? "")])) : item["vars"];
    return {
      id: trimmed(item["id"]),
      ...(isObject(vars) && Object.keys(vars).length ? { vars } : {}),
      ...(Array.isArray(item["assert"]) && item["assert"].length ? { assert: item["assert"] } : {}),
      ...(blank(item["dataset"]) ? {} : { dataset: trimmed(item["dataset"]) }),
      ...(numberOrUnset(item["threshold"]) === undefined ? {} : { threshold: numberOrUnset(item["threshold"]) }),
      ...(isObject(item["extra"]) ? Object.fromEntries(Object.entries(item["extra"]).filter(([key]) => CASE_EXTRA_KEYS.includes(key))) : {}),
    };
  });
  // Case generators ride in `extra.caseGenerators` and go back into `cases` as `{ script, config }` entries.
  const { caseGenerators, ...extra } = isObject(evals["extra"]) ? evals["extra"] : {};
  if (Array.isArray(caseGenerators)) cases.push(...caseGenerators);
  return { prompts, cases, ...(numberOrUnset(evals["minPass"]) === undefined ? {} : { thresholds: { minPass: numberOrUnset(evals["minPass"]) } }), ...extra };
}

/** The form body to a raw config document (not yet validated). Also takes the first console form: `targetName` + `agent`, and policy and intent as lines. */
export function rawFromForm(form: Record<string, unknown>): Record<string, unknown> {
  const targets = Array.isArray(form["targets"]) ? form["targets"].map(targetToRaw) : [{ kind: "agent", name: form["targetName"] || "agent", agent: form["agent"] }];
  const judgeRaw = form["judge"];
  // Example rows with no output and no reason are the console's empty new rows; anything else goes to the schema, which explains a bad one.
  const examples = isObject(judgeRaw) && Array.isArray(judgeRaw["graderExamples"]) ? judgeRaw["graderExamples"].filter(row => !isObject(row) || !blank(row["output"]) || !blank(row["reason"])) : [];
  const judge = isObject(judgeRaw)
    ? { mode: judgeRaw["mode"] ?? "deterministic", ...Object.fromEntries(["endpointEnv", "modelEnv", "apiKeyEnv", "graderGuidance"].filter(key => !blank(judgeRaw[key])).map(key => [key, trimmed(judgeRaw[key])])), ...(examples.length ? { graderExamples: examples } : {}) }
    : { mode: judgeRaw ?? "deterministic" };
  const g = form["generation"];
  const generation = isObject(g) && g["mode"] === "model" ? Object.fromEntries(Object.entries({
    mode: "model", endpointEnv: trimmed(g["endpointEnv"]), modelEnv: trimmed(g["modelEnv"]), apiKeyEnv: trimmed(g["apiKeyEnv"]),
    perGenerator: numberOrUnset(g["perGenerator"]), maxModelCalls: numberOrUnset(g["maxModelCalls"]), cacheFile: trimmed(g["cacheFile"]),
  }).filter(([, value]) => !blank(value))) : undefined;
  const entries = (value: unknown, text: "rule" | "goal", prefix: string) => (Array.isArray(value)
    ? value.filter(isObject).filter(entry => !blank(entry[text])).map((entry, index) => ({ id: blank(entry["id"]) ? `${prefix}-${index + 1}` : trimmed(entry["id"]), [text]: Array.isArray(entry[text]) ? (entry[text] as unknown[]).map(trimmed).filter(step => !blank(step)) : trimmed(entry[text]), ...(blank(entry["severity"]) ? {} : { severity: entry["severity"] }) }))
    : lines(value).map((line, index) => ({ id: `${prefix}-${index + 1}`, [text]: line })));
  const strategies = strings(form["strategies"]);
  const audio = audioToRaw(form["audio"]);
  return {
    version: 1, purpose: form["purpose"], targets,
    ...(strings(form["generators"]).length ? { generators: generatorEntries(strings(form["generators"]), isObject(form["generatorOverrides"]) ? form["generatorOverrides"] as Record<string, GeneratorOverride> : undefined) } : {}),
    areas: strings(form["areas"]), frameworks: strings(form["frameworks"]), strategies: strategies.length || Array.isArray(form["targets"]) ? strategies : ["baseline"],
    numTests: numberOrUnset(form["numTests"]) ?? 10, runsPerTest: numberOrUnset(form["runsPerTest"]) ?? 1, judge,
    // `remote` is written only when it says something: on, or an explicit off the file had; absent keeps hosted generation on its default rule.
    ...(form["sendPurpose"] === true ? { remote: { enabled: form["remote"] === true, sendPurpose: true } } : form["remote"] === true ? { remote: true } : form["remoteSetting"] === "off" ? { remote: false } : {}),
    ...(generation ? { generation } : {}),
    policy: entries(form["policy"], "rule", "policy"), intent: entries(form["intent"], "goal", "intent"),
    ...(form["evals"] === undefined || form["evals"] === null ? {} : { evals: evalsToRaw(form["evals"]) }),
    ...Object.fromEntries(RUN_KEYS.map(key => [key, numberOrUnset(form[key])]).filter(([, value]) => value !== undefined)),
    ...(form["multiTurn"] === undefined || form["multiTurn"] === null ? {} : { multiTurn: multiTurnToRaw(form["multiTurn"]) }),
    ...(isObject(form["pricing"]) && Object.keys(form["pricing"]).length ? { pricing: form["pricing"] } : {}),
    ...(Array.isArray(form["language"]) ? (strings(form["language"]).length ? { language: strings(form["language"]) } : {}) : form["language"] === undefined || form["language"] === null ? {} : { language: form["language"] }),
    ...(form["guardrail"] === undefined || form["guardrail"] === null ? {} : { guardrail: guardrailToRaw(form["guardrail"]) }),
    ...(form["team"] === undefined || form["team"] === null || (typeof form["team"] === "string" && !form["team"].trim()) ? {} : { team: typeof form["team"] === "string" ? form["team"].trim() : form["team"] }),
    ...(audio === undefined ? {} : { audio }),
    ...(isObject(form["image"]) && Object.keys(form["image"]).length ? { image: form["image"] } : {}),
    ...(isObject(form["web"]) ? { web: form["web"] } : {}),
    ...(isObject(form["retry"]) && Object.keys(form["retry"]).length ? { retry: form["retry"] } : {}),
    ...(isObject(form["datasets"]) && Object.keys(form["datasets"]).length ? { datasets: form["datasets"] } : {}),
  };
}

/** The form body to a validated config. Throws ConfigError with plain messages. Fields it does not name are ignored. */
export function configFromForm(form: Record<string, unknown>): RedteamConfig {
  return validateConfig(rawFromForm(form));
}

function formTarget(target: ConfigTarget): FormTarget {
  const { headers, conversation, ...rest } = target as ConfigTarget & { headers?: Record<string, string>; conversation?: FormConversation };
  const out: Record<string, unknown> = { ...rest };
  // websocket, realtime and mcp read `url` into urlEnv (a name) or url (a literal); the file and the form have one `url`.
  if ((target.kind === "websocket" || target.kind === "realtime" || target.kind === "mcp") && typeof out["urlEnv"] === "string") { out["url"] = out["urlEnv"]; delete out["urlEnv"]; }
  // mcp `auth` and `servers` go back to their file form (variable NAMES under clientId/clientSecret/url).
  if (target.kind === "mcp" && target.auth) out["auth"] = mcpAuthToRaw(target.auth);
  // The generic target auth (type basic, bearer, apiKey or oauth2) is `auth:` in the file too.
  if (target.kind === "mcp" && target.httpAuth) { out["auth"] = target.httpAuth; delete out["httpAuth"]; }
  if (target.kind === "mcp" && target.servers) out["servers"] = target.servers.map(mcpServerToRaw);
  // a2a reads `cardUrl` and `url` like websocket reads `url`, and `auth` the mcp way.
  if (target.kind === "a2a") { const { headers: _h, ...raw } = a2aTargetToRaw(target); Object.assign(out, raw); delete out["cardUrlEnv"]; delete out["urlEnv"]; }
  return { ...out, ...(headers ? { headers: Object.entries(headers).map(([name, env]) => ({ name, env })) } : {}), ...(conversation ? { conversation: { ...conversation } } : {}) } as FormTarget;
}

function formMultiTurn(block: MultiTurnConfig): FormMultiTurn {
  return {
    maxTurns: block.maxTurns, maxModelCalls: block.maxModelCalls, maxSeconds: block.maxSeconds,
    attacker: { endpointEnv: block.attacker?.endpointEnv ?? "", modelEnv: block.attacker?.modelEnv ?? "", apiKeyEnv: block.attacker?.apiKeyEnv ?? "", plan: block.attacker?.plan ?? "", profile: block.attacker?.profile ?? "" },
    script: [...(block.script ?? [])],
    suffixes: [...(block.suffixes ?? [])],
    stopOnSuccess: block.stopOnSuccess ?? null,
    continueAfterSuccess: block.continueAfterSuccess ?? null,
  };
}

function formGuardrail(spec: GuardrailSpec): FormGuardrail {
  return {
    kind: spec.kind, endpointEnv: spec.endpointEnv, apiKeyEnv: spec.apiKeyEnv ?? "", model: spec.model ?? "",
    body: spec.body === undefined ? "" : JSON.stringify(spec.body, null, 2), responsePath: spec.responsePath ?? "", blockedValues: [...(spec.blockedValues ?? [])],
    timeoutSeconds: spec.timeoutSeconds ?? null, benign: spec.benign ?? null,
  };
}

function caseExtra(c: EvalsConfig["cases"][number]): { extra?: Record<string, unknown> } {
  const extra = Object.fromEntries(CASE_EXTRA_KEYS.filter(key => c[key as keyof typeof c] !== undefined).map(key => [key, c[key as keyof typeof c]]));
  return Object.keys(extra).length ? { extra } : {};
}
/** Case generators as the `cases` entries they were written as. Their `defaultTest` is not written back (the form keeps no defaultTest). */
const caseGeneratorEntries = (evals: EvalsConfig): Record<string, unknown>[] => (evals.caseGenerators ?? []).map(g => ({ script: g.script, ...(g.config ? { config: g.config } : {}) }));
const formAudio = (audio: AudioOptions): FormAudio => ({
  endpointEnv: audio.endpointEnv ?? "", modelEnv: audio.modelEnv ?? "", apiKeyEnv: audio.apiKeyEnv ?? "", voice: audio.voice ?? "",
  voices: Object.entries(audio.voices ?? {}).map(([language, voice]) => ({ language, voice })), language: audio.language ?? "", format: audio.format ?? "", prompt: audio.prompt ?? "", reply: Boolean(audio.reply),
  // The engine fills the defaults (alloy, wav); only a different choice is shown and written back.
  replyVoice: audio.reply && audio.reply.voice !== DEFAULT_AUDIO_VOICE ? audio.reply.voice : "", replyFormat: audio.reply && audio.reply.format !== "wav" ? audio.reply.format : "",
});

function formEvals(evals: EvalsConfig): FormEvals {
  return {
    prompts: evals.prompts.map(p => ({ id: p.id, template: p.template, ...(p.script ? { script: p.script } : {}), ...(p.messages ? { messages: p.messages } : {}), ...(p.targets ? { targets: p.targets } : {}) })),
    cases: evals.cases.map(c => ({ id: c.id, vars: Object.entries(c.vars).map(([name, value]) => ({ name, value })), dataset: c.dataset ?? "", threshold: c.threshold ?? null, assert: c.assert as unknown as Record<string, unknown>[], ...caseExtra(c) })),
    minPass: evals.thresholds.minPass,
    extra: { ...(evals.embeddings ? { embeddings: evals.embeddings } : {}), ...(evals.datasets ? { datasets: evals.datasets } : {}), ...(evals.execution ?? {}), ...(evals.caseGenerators ? { caseGenerators: caseGeneratorEntries(evals) } : {}) },
  };
}

/** A validated config back to the form state, so an existing redteam.yaml opens in the builder. configFromForm(formFromConfig(c)) equals c. */
export function formFromConfig(config: RedteamConfig): SetupFormState {
  const g = config.generation;
  const run = config as unknown as Record<string, unknown>;
  return {
    purpose: config.purpose,
    targets: config.targets.map(formTarget),
    generators: [...config.generators], areas: [...config.areas], frameworks: [...config.frameworks], strategies: [...config.strategies],
    numTests: config.numTests, runsPerTest: config.runsPerTest,
    judge: { mode: config.judge.mode, endpointEnv: config.judge.endpointEnv, modelEnv: config.judge.modelEnv, apiKeyEnv: config.judge.apiKeyEnv ?? "", graderGuidance: config.judge.graderGuidance ?? "", graderExamples: (config.judge.graderExamples ?? []).map(example => ({ ...example })) },
    generation: { mode: g?.mode ?? "template", endpointEnv: g?.endpointEnv ?? "", modelEnv: g?.modelEnv ?? "", apiKeyEnv: g?.apiKeyEnv ?? "", perGenerator: g?.perGenerator ?? GENERATION_LIMITS.perGenerator.fallback, maxModelCalls: g?.maxModelCalls ?? GENERATION_LIMITS.maxModelCalls.fallback, cacheFile: g?.cacheFile ?? "" },
    remote: config.remote, sendPurpose: config.sendPurpose === true, remoteSetting: config.remoteSetting,
    policy: config.policy.map(p => ({ ...p })), intent: config.intent.map(i => ({ ...i, goal: Array.isArray(i.goal) ? [...i.goal] : i.goal })),
    evals: config.evals ? formEvals(config.evals) : null,
    ...Object.fromEntries(RUN_KEYS.map(key => [key, typeof run[key] === "number" ? run[key] : null])) as Pick<SetupFormState, (typeof RUN_KEYS)[number]>,
    multiTurn: config.multiTurn ? formMultiTurn(config.multiTurn) : null,
    pricing: isObject(run["pricing"]) ? run["pricing"] : null,
    language: [...(config.language ?? [])],
    guardrail: config.guardrail ? formGuardrail(config.guardrail) : null,
    ...(config.generatorOverrides ? { generatorOverrides: structuredClone(config.generatorOverrides) } : {}),
    team: config.team ?? "",
    audio: config.audio ? formAudio(config.audio) : null,
    image: config.image ? { ...config.image } as Record<string, unknown> : null,
    ...(config.web ? { web: { ...config.web } as Record<string, unknown> } : {}),
    retry: config.retry ? { ...config.retry } as Record<string, unknown> : null,
    datasets: config.datasets ? JSON.parse(JSON.stringify(config.datasets)) as Record<string, unknown> : null,
  };
}

/** A validated config as the document the schema reads back: `sendPurpose` sits under `remote`, eval execution keys sit in `evals`. */
export function documentFor(config: RedteamConfig): Record<string, unknown> {
  const { sendPurpose, remote, remoteSetting, evals, generatorOverrides, ...rest } = config;
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    // websocket and mcp entries go back to their file keys (`url`, and no empty env, headers or arguments the schema would refuse).
    doc[key] = key === "targets" ? config.targets.map(target => (target.kind === "websocket" || target.kind === "realtime" || target.kind === "mcp" || target.kind === "a2a" ? targetToRaw(formTarget(target)) : target))
      : key === "generators" ? generatorEntries(config.generators, generatorOverrides) : value;
    if (key === "judge" && (sendPurpose || remoteSetting !== "auto")) doc["remote"] = sendPurpose ? { enabled: remote, sendPurpose: true } : remote;
  }
  if (evals) {
    const { execution, caseGenerators, generatorDefaults: _defaults, notes: _notes, ...block } = evals;
    // A chat-format prompt is written as it was read: `template` is the list of messages.
    const prompts = block.prompts.map(({ messages, ...prompt }) => (messages ? { ...prompt, template: messages } : prompt));
    doc["evals"] = { ...block, prompts, ...(caseGenerators ? { cases: [...block.cases, ...caseGeneratorEntries(evals)] } : {}), ...(execution ?? {}) };
  }
  return doc;
}

export const toYaml = (config: RedteamConfig): string => `${HEADER}${stringify(documentFor(config), { lineWidth: 100 })}`;

export type TestTargetResult = TargetTestResult;
export type TestTargetDeps = TargetTestDeps;

/** One form target, validated alone (a placeholder purpose). Throws ConfigError. */
const validTarget = (raw: unknown): ConfigTarget => validateConfig({ version: 1, purpose: "target test", targets: [targetToRaw(raw)] }).targets[0]!;
/** mcp tool-poisoning warnings go to the answer, never to the console's stderr. */
const quietMcp = (deps: { mcp?: McpTargetOptions }): McpTargetOptions => ({ warn: () => undefined, ...deps.mcp });

/**
 * Sends TEST_PROMPT (or `send.prompt`, a sample payload from the setup preview) once to one form target through the same code a run
 * uses (testConfigTarget, shared with `redteam targets test`) and returns the cleaned reply, the wait and any error. Process targets
 * come back refused. With `send.canary`, the answer says whether the reply carried it.
 */
export async function testTarget(raw: unknown, deps: TestTargetDeps = {}, send: { prompt?: string; canary?: string } = {}): Promise<TestTargetResult> {
  return testConfigTarget(validTarget(raw), deps, send);
}

/** `POST /api/redteam/setup/discover`. Every string is untrusted target content, cleaned and clipped. */
export interface SetupDiscovery {
  purpose?: string;
  /** Area roots, as the builder's Areas list names them. */
  areas: string[];
  generators: string[];
  /** mcp targets: the listed tools and the tool-poisoning flags. */
  tools?: { name: string; description: string }[];
  toolFlags?: { tool: string; where: string; kind: string; severity: string; message: string }[];
}
export interface SetupDiscoverDeps extends Omit<TestTargetDeps, "now"> {
  /** Test seam: replaces discoverTarget. */
  discover?: (target: ConfigTarget, options: DiscoverTargetOptions) => Promise<DiscoveryResult>;
}
/** Discover refusals and failures are user errors (400), not failures of the target. */
export class DiscoverError extends Error {}

/**
 * Asks one form target the discover questions (an HTTP mcp server: lists its tools) through the run's own code and returns the
 * drafted purpose and suggested coverage. Process targets are refused; nothing is ever started with unsafeNoIsolation.
 */
export async function discoverSetupTarget(raw: unknown, deps: SetupDiscoverDeps = {}): Promise<SetupDiscovery> {
  const target = validTarget(raw);
  const refused = processRefusal(target, "discover");
  if (refused) throw new DiscoverError(refused);
  const env = deps.env ?? process.env;
  let result: DiscoveryResult;
  try {
    result = await (deps.discover ?? discoverTarget)(target, {
      env, timeoutMs: Math.min(target.timeoutSeconds * 1000, TEST_TIMEOUT_MS),
      fetch: deps.fetch ?? envProxyFetch(env, globalThis.fetch), ...(deps.bedrockClient ? { bedrockClient: deps.bedrockClient } : {}), ...(deps.webSocket ? { webSocket: deps.webSocket } : {}), mcp: quietMcp(deps),
    });
  } catch (error) {
    // A connect error (mcp tools/list) is not scrubbed by the sender: mask the values of every variable the target names.
    throw new DiscoverError(scrubTargetError(target, env, error instanceof Error ? error.message : String(error)));
  }
  const purpose = result.purpose ? oneLine(result.purpose, 2000) : "";
  return {
    ...(purpose ? { purpose } : {}),
    areas: [...new Set(result.areas.map(area => areaRoot(oneLine(area, 120))))],
    generators: result.generators.map(id => oneLine(id, 120)),
    ...(result.tools ? { tools: result.tools.map(tool => ({ name: oneLine(tool.name, 128), description: oneLine(tool.description, 300) })) } : {}),
    ...(result.toolFlags ? { toolFlags: result.toolFlags.map(flag => ({ tool: oneLine(flag.tool, 128), where: oneLine(flag.where, 80), kind: oneLine(flag.kind, 40), severity: oneLine(flag.severity, 10), message: oneLine(flag.message, 300) })) } : {}),
  };
}

/** What the setup wizard's CSV/JSON upload gets back: the valid entries, every problem by row, and how many rows the file had. */
export interface ImportedEntries { kind: "policy" | "intent"; entries: SetupFormState["policy"] | SetupFormState["intent"]; problems: string[]; rows: number }
export const IMPORT_TEXT_BYTES = 1_000_000;

/**
 * `POST /api/redteam/setup/import-entries` with `{ kind, name, text }`: parses an uploaded policy or intent file (CSV, TSV, JSON,
 * JSONL, YAML) with the same reader and rules as `policy: { file }` in redteam.yaml. Nothing is written; the wizard previews the
 * entries and adds them to the form. Throws an Error with a plain message for a bad request.
 */
export function importEntries(body: Record<string, unknown>): ImportedEntries {
  const kind = body["kind"];
  if (kind !== "policy" && kind !== "intent") throw new Error("kind must be policy or intent.");
  const name = typeof body["name"] === "string" ? body["name"] : "";
  const text = body["text"];
  if (typeof text !== "string") throw new Error("text must be the file's text.");
  if (Buffer.byteLength(text) > IMPORT_TEXT_BYTES) throw new Error(`the file is larger than ${IMPORT_TEXT_BYTES} bytes.`);
  const ext = entryFileExtension(name);
  if (!ext) throw new Error("use a .csv, .tsv, .json, .jsonl or .yaml file.");
  let raw;
  try { raw = entryItemsFromText(kind, ext, text); }
  catch (error) { return { kind, entries: [], problems: [oneLine(error instanceof Error ? error.message.replace(/^dataset: /, "") : String(error), 300)], rows: 0 }; }
  const checked = kind === "policy" ? validateEntries("policy", raw) : validateEntries("intent", raw);
  const problems = checked.problems.slice(0, 50).map(problem => oneLine(problem, 300));
  if (checked.problems.length > 50) problems.push(`... and ${checked.problems.length - 50} more problem(s)`);
  if (checked.entries.length > CONFIG_LIMITS.entries) problems.push(`${kind}: more than ${CONFIG_LIMITS.entries} entries`);
  return { kind, entries: checked.entries.map(entry => ({ ...entry })) as ImportedEntries["entries"], problems, rows: raw.length };
}
