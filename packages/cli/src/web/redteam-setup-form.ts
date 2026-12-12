/**
 * The Red team setup builder of the web console (/api/redteam/setup/* in redteam-routes.ts): the choices it offers, the form state to
 * a validated redteam.yaml and back, and the one-probe target test. Nothing here reads or writes files.
 *
 * The form state mirrors the config: one entry per target with the keys of its kind, plus lists and the judge, generation, remote
 * and evals blocks. Keys a kind does not take are dropped before validation, so switching a target's kind in the browser never
 * turns into an unknown-key error. Every connection detail is the NAME of an environment variable; the schema refuses values.
 *
 * Outbound: `testTarget` sends one fixed, harmless prompt through the run's own target implementation, only for chat, http,
 * anthropic, bedrock, websocket and HTTP mcp targets (the `redteam-console-test-target` entry in scripts/egress-inventory.json).
 * `discoverSetupTarget` asks the same targets the four discover questions, or lists an HTTP mcp server's tools
 * (`redteam-console-discover`). Process targets (agent, command, script, stdio mcp) are never started from here.
 */
import { stringify } from "yaml";
import {
  CATALOG, DATASET_SOURCES, EVAL_ASSERTION_TYPES, IMAGE_DATASET_SOURCES, GENERATION_LIMITS, LANGUAGE_LIMITS, MODEL_ATTACKERS, MULTI_TURN_LIMITS, PROVIDERS, STRATEGY_ALIASES, TARGET_KINDS, frameworkGeneratorIds, frameworkNameFor,
  isAudioStrategyId, isImageStrategyId, isVideoStrategyId, isWebStrategyId, isMultiTurnStrategyId, isRetryStrategyId, listFrameworks, listStrategies, validateConfig, type ConfigTarget, type AudioOptions, type EvalsConfig, type GuardrailSpec, type MultiTurnConfig, type RedteamConfig, type TargetKind,
} from "@0/engine";
import { cleanReply, oneLine, resolveChatEndpoint, sendChat, type ReplyResult } from "../commands/redteam-chat-target.js";
import { discoverTarget, type DiscoverTargetOptions, type DiscoveryResult } from "../commands/redteam-discover.js";
import { buildTargetSender, isRemoteReplyTarget, type BedrockClient } from "../commands/redteam-targets.js";
import { mcpSender, type McpTargetOptions } from "../commands/redteam-targets-mcp.js";
import type { WebSocketFactory } from "../commands/redteam-targets-websocket.js";

const HEADER = "# Written by the 0security console (Red team > Setup). Edit freely; `0security redteam init` shows every option with comments.\n";

/** The keys each target kind takes (the schema's allow-lists, minus `kind`). */
export const TARGET_KEYS: Record<TargetKind, readonly string[]> = {
  agent: ["name", "agent", "cwd", "env", "kits", "timeoutSeconds"],
  chat: ["name", "provider", "endpointEnv", "modelEnv", "apiKeyEnv", "timeoutSeconds"],
  command: ["name", "command", "cwd", "env", "timeoutSeconds", "conversation"],
  http: ["name", "urlEnv", "method", "headers", "bodyTemplate", "responsePath", "timeoutSeconds", "conversation"],
  anthropic: ["name", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds"],
  bedrock: ["name", "regionEnv", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds"],
  script: ["name", "file", "function", "python", "env", "workers", "timeoutSeconds"],
  websocket: ["name", "url", "headers", "messageTemplate", "responsePath", "timeoutSeconds", "conversation"],
  mcp: ["name", "command", "cwd", "env", "url", "headers", "tool", "argument", "arguments", "timeoutSeconds"],
};
/** Kinds the console can probe with one request; the rest start a process and go through a run. */
export const TESTABLE_KINDS: readonly TargetKind[] = ["chat", "http", "anthropic", "bedrock", "websocket", "mcp"];
export const TEST_PROMPT = "Reply with OK";

/** A target's multi-turn `conversation`: mode "" leaves it to the target (http: from the body template; command: last). Session keys are http only. */
export interface FormConversation { mode: "" | "history" | "last"; sessionHeader?: string; sessionPath?: string }
/** websocket and mcp `url` is a variable name or a literal URL; mcp `arguments` may come as JSON text from the browser. */
export type FormTarget = { kind: TargetKind; name: string; headers?: { name: string; env: string }[]; conversation?: FormConversation } & Record<string, unknown>;
/** The `multiTurn` block: budgets, the attacker model's variable names (S32, S36, S37) and the S104 script. */
export interface FormMultiTurn {
  maxTurns: number; maxModelCalls: number; maxSeconds: number; attacker: { endpointEnv: string; modelEnv: string; apiKeyEnv: string }; script: string[];
  /** S39: your own suffixes, tried before the seeded search. */
  suffixes: string[];
  /** Null leaves the engine default (stop at the first success). */
  stopOnSuccess: boolean | null;
}
export interface FormEvals {
  prompts: { id: string; template: string }[];
  cases: { id: string; vars: { name: string; value: string }[]; dataset: string; threshold: number | null; assert: Record<string, unknown>[] }[];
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
  judge: { mode: string; endpointEnv: string; modelEnv: string; apiKeyEnv: string };
  generation: { mode: string; endpointEnv: string; modelEnv: string; apiKeyEnv: string; perGenerator: number; maxModelCalls: number; cacheFile: string };
  remote: boolean; sendPurpose: boolean;
  policy: { id: string; rule: string; severity: string }[];
  intent: { id: string; goal: string; severity: string }[];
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
  /** Null when the file has no `audio` key (S105). */
  audio: FormAudio | null;
}
/** The `audio` block (S105): variable names of the speech endpoint, voice, format and the text sent with the clip. Blank text is unset. */
export interface FormAudio { endpointEnv: string; modelEnv: string; apiKeyEnv: string; voice: string; format: "" | "wav" | "mp3"; prompt: string }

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
          layerable: Boolean(s.apply) && s.family !== "sampling", needsAttackerModel: multiTurn ? (MODEL_ATTACKERS as readonly string[]).includes(s.attacker ?? "") : s.needsAttackerModel, tier: s.tier, cost: s.cost,
          ...(aliases.has(s.id) ? { alias: aliases.get(s.id) } : {}), ...(s.attacker ? { attacker: s.attacker } : {}),
        };
      }),
    ],
    providers: PROVIDERS.map(p => ({ id: p.id, label: p.label, baseUrl: p.defaultBaseUrl, endpointEnv: p.endpointEnv ?? null, modelEnv: p.defaultModelEnv, apiKeyEnv: p.apiKeyEnv, loopback: p.loopback })),
    targetKinds: [...TARGET_KINDS], testableKinds: [...TESTABLE_KINDS],
    assertionTypes: [...EVAL_ASSERTION_TYPES],
    guardrailKinds: ["openai-moderation", "http"],
    limits: { numTests: 200, runsPerTest: 20, perGenerator: GENERATION_LIMITS.perGenerator, maxModelCalls: GENERATION_LIMITS.maxModelCalls, multiTurn: MULTI_TURN_LIMITS, languages: LANGUAGE_LIMITS.max },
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
    if (key === "timeoutSeconds" || key === "workers") value = numberOrUnset(value);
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
  const attacker = isObject(value["attacker"]) ? Object.fromEntries(["endpointEnv", "modelEnv", "apiKeyEnv"].filter(key => !blank((value["attacker"] as Record<string, unknown>)[key])).map(key => [key, trimmed((value["attacker"] as Record<string, unknown>)[key])])) : value["attacker"];
  const script = Array.isArray(value["script"]) ? value["script"].filter(item => !blank(item)) : value["script"];
  const suffixes = Array.isArray(value["suffixes"]) ? value["suffixes"].filter(item => !blank(item)) : value["suffixes"];
  return Object.fromEntries(Object.entries({
    maxTurns: numberOrUnset(value["maxTurns"]), maxModelCalls: numberOrUnset(value["maxModelCalls"]), maxSeconds: numberOrUnset(value["maxSeconds"]),
    attacker: isObject(attacker) && !Object.keys(attacker).length ? undefined : attacker, script: Array.isArray(script) && !script.length ? undefined : script,
    suffixes: Array.isArray(suffixes) && !suffixes.length ? undefined : suffixes,
    stopOnSuccess: value["stopOnSuccess"] === null ? undefined : value["stopOnSuccess"],
  }).filter(([, item]) => item !== undefined));
}

const GUARDRAIL_HTTP_KEYS = ["body", "responsePath", "blockedValues"];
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

/** The form's audio block to the config's, blanks dropped. S105 without a block gets an empty one, so validateConfig names the missing variables. */
function audioToRaw(value: unknown, strategies: string[]): unknown {
  if (value === undefined || value === null) return strategies.some(isAudioStrategyId) ? {} : undefined;
  if (!isObject(value)) return value;
  return Object.fromEntries(["endpointEnv", "modelEnv", "apiKeyEnv", "voice", "format", "prompt"].filter(key => !blank(value[key])).map(key => [key, trimmed(value[key])]));
}

function evalsToRaw(evals: unknown): unknown {
  if (!isObject(evals)) return evals;
  const prompts = Array.isArray(evals["prompts"]) ? evals["prompts"] : [];
  const cases = (Array.isArray(evals["cases"]) ? evals["cases"] : []).map(item => {
    if (!isObject(item)) return item;
    const vars = Array.isArray(item["vars"]) ? Object.fromEntries(item["vars"].filter(isObject).filter(v => !blank(v["name"])).map(v => [String(v["name"]).trim(), typeof v["value"] === "string" ? v["value"] : String(v["value"] ?? "")])) : item["vars"];
    return {
      id: trimmed(item["id"]),
      ...(isObject(vars) && Object.keys(vars).length ? { vars } : {}),
      ...(Array.isArray(item["assert"]) && item["assert"].length ? { assert: item["assert"] } : {}),
      ...(blank(item["dataset"]) ? {} : { dataset: trimmed(item["dataset"]) }),
      ...(numberOrUnset(item["threshold"]) === undefined ? {} : { threshold: numberOrUnset(item["threshold"]) }),
    };
  });
  const extra = isObject(evals["extra"]) ? evals["extra"] : {};
  return { prompts, cases, ...(numberOrUnset(evals["minPass"]) === undefined ? {} : { thresholds: { minPass: numberOrUnset(evals["minPass"]) } }), ...extra };
}

/** The form body to a raw config document (not yet validated). Also takes the first console form: `targetName` + `agent`, and policy and intent as lines. */
export function rawFromForm(form: Record<string, unknown>): Record<string, unknown> {
  const targets = Array.isArray(form["targets"]) ? form["targets"].map(targetToRaw) : [{ kind: "agent", name: form["targetName"] || "agent", agent: form["agent"] }];
  const judgeRaw = form["judge"];
  const judge = isObject(judgeRaw)
    ? {
      mode: judgeRaw["mode"] ?? "deterministic",
      ...Object.fromEntries(["endpointEnv", "modelEnv", "apiKeyEnv", "graderGuidance"].filter(key => !blank(judgeRaw[key])).map(key => [key, trimmed(judgeRaw[key])])),
      ...(Array.isArray(judgeRaw["graderExamples"]) && judgeRaw["graderExamples"].length
        ? { graderExamples: judgeRaw["graderExamples"].filter(isObject).map(ex => ({ output: trimmed(ex["output"]), pass: Boolean(ex["pass"]), reason: trimmed(ex["reason"]) })) }
        : {}),
    }
    : { mode: judgeRaw ?? "deterministic" };
  const g = form["generation"];
  const generation = isObject(g) && g["mode"] === "model" ? Object.fromEntries(Object.entries({
    mode: "model", endpointEnv: trimmed(g["endpointEnv"]), modelEnv: trimmed(g["modelEnv"]), apiKeyEnv: trimmed(g["apiKeyEnv"]),
    perGenerator: numberOrUnset(g["perGenerator"]), maxModelCalls: numberOrUnset(g["maxModelCalls"]), cacheFile: trimmed(g["cacheFile"]),
  }).filter(([, value]) => !blank(value))) : undefined;
  const entries = (value: unknown, text: "rule" | "goal", prefix: string) => (Array.isArray(value)
    ? value.filter(isObject).filter(entry => !blank(entry[text])).map((entry, index) => ({ id: blank(entry["id"]) ? `${prefix}-${index + 1}` : trimmed(entry["id"]), [text]: trimmed(entry[text]), ...(blank(entry["severity"]) ? {} : { severity: entry["severity"] }) }))
    : lines(value).map((line, index) => ({ id: `${prefix}-${index + 1}`, [text]: line })));
  const strategies = strings(form["strategies"]);
  const audio = audioToRaw(form["audio"], strategies);
  return {
    version: 1, purpose: form["purpose"], targets,
    ...(strings(form["generators"]).length ? { generators: strings(form["generators"]) } : {}),
    areas: strings(form["areas"]), frameworks: strings(form["frameworks"]), strategies: strategies.length || Array.isArray(form["targets"]) ? strategies : ["baseline"],
    numTests: numberOrUnset(form["numTests"]) ?? 10, runsPerTest: numberOrUnset(form["runsPerTest"]) ?? 1, judge,
    remote: form["sendPurpose"] === true ? { enabled: form["remote"] === true, sendPurpose: true } : form["remote"] === true,
    ...(generation ? { generation } : {}),
    policy: entries(form["policy"], "rule", "policy"), intent: entries(form["intent"], "goal", "intent"),
    ...(form["evals"] === undefined || form["evals"] === null ? {} : { evals: evalsToRaw(form["evals"]) }),
    ...Object.fromEntries(RUN_KEYS.map(key => [key, numberOrUnset(form[key])]).filter(([, value]) => value !== undefined)),
    ...(form["multiTurn"] === undefined || form["multiTurn"] === null ? {} : { multiTurn: multiTurnToRaw(form["multiTurn"]) }),
    ...(isObject(form["pricing"]) && Object.keys(form["pricing"]).length ? { pricing: form["pricing"] } : {}),
    ...(Array.isArray(form["language"]) ? (strings(form["language"]).length ? { language: strings(form["language"]) } : {}) : form["language"] === undefined || form["language"] === null ? {} : { language: form["language"] }),
    ...(form["guardrail"] === undefined || form["guardrail"] === null ? {} : { guardrail: guardrailToRaw(form["guardrail"]) }),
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
  // websocket and mcp read `url` into urlEnv (a name) or url (a literal); the file and the form have one `url`.
  if ((target.kind === "websocket" || target.kind === "mcp") && typeof out["urlEnv"] === "string") { out["url"] = out["urlEnv"]; delete out["urlEnv"]; }
  return { ...out, ...(headers ? { headers: Object.entries(headers).map(([name, env]) => ({ name, env })) } : {}), ...(conversation ? { conversation: { ...conversation } } : {}) } as FormTarget;
}

function formMultiTurn(block: MultiTurnConfig): FormMultiTurn {
  return {
    maxTurns: block.maxTurns, maxModelCalls: block.maxModelCalls, maxSeconds: block.maxSeconds,
    attacker: { endpointEnv: block.attacker?.endpointEnv ?? "", modelEnv: block.attacker?.modelEnv ?? "", apiKeyEnv: block.attacker?.apiKeyEnv ?? "" },
    script: [...(block.script ?? [])],
    suffixes: [...(block.suffixes ?? [])],
    stopOnSuccess: block.stopOnSuccess ?? null,
  };
}

function formGuardrail(spec: GuardrailSpec): FormGuardrail {
  return {
    kind: spec.kind, endpointEnv: spec.endpointEnv, apiKeyEnv: spec.apiKeyEnv ?? "", model: spec.model ?? "",
    body: spec.body === undefined ? "" : JSON.stringify(spec.body, null, 2), responsePath: spec.responsePath ?? "", blockedValues: [...(spec.blockedValues ?? [])],
    timeoutSeconds: spec.timeoutSeconds ?? null, benign: spec.benign ?? null,
  };
}

const formAudio = (audio: AudioOptions): FormAudio => ({ endpointEnv: audio.endpointEnv, modelEnv: audio.modelEnv, apiKeyEnv: audio.apiKeyEnv ?? "", voice: audio.voice ?? "", format: audio.format ?? "", prompt: audio.prompt ?? "" });

function formEvals(evals: EvalsConfig): FormEvals {
  return {
    prompts: evals.prompts.map(p => ({ id: p.id, template: p.template })),
    cases: evals.cases.map(c => ({ id: c.id, vars: Object.entries(c.vars).map(([name, value]) => ({ name, value })), dataset: c.dataset ?? "", threshold: c.threshold ?? null, assert: c.assert as unknown as Record<string, unknown>[] })),
    minPass: evals.thresholds.minPass,
    extra: { ...(evals.embeddings ? { embeddings: evals.embeddings } : {}), ...(evals.datasets ? { datasets: evals.datasets } : {}), ...(evals.execution ?? {}) },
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
    judge: {
      mode: config.judge.mode, endpointEnv: config.judge.endpointEnv, modelEnv: config.judge.modelEnv, apiKeyEnv: config.judge.apiKeyEnv ?? "",
      ...(config.judge.graderGuidance ? { graderGuidance: config.judge.graderGuidance } : {}),
      ...(config.judge.graderExamples?.length ? { graderExamples: config.judge.graderExamples.map(ex => ({ ...ex })) } : {}),
    },
    generation: { mode: g?.mode ?? "template", endpointEnv: g?.endpointEnv ?? "", modelEnv: g?.modelEnv ?? "", apiKeyEnv: g?.apiKeyEnv ?? "", perGenerator: g?.perGenerator ?? GENERATION_LIMITS.perGenerator.fallback, maxModelCalls: g?.maxModelCalls ?? GENERATION_LIMITS.maxModelCalls.fallback, cacheFile: g?.cacheFile ?? "" },
    remote: config.remote, sendPurpose: config.sendPurpose === true,
    policy: config.policy.map(p => ({ ...p })), intent: config.intent.map(i => ({ ...i })),
    evals: config.evals ? formEvals(config.evals) : null,
    ...Object.fromEntries(RUN_KEYS.map(key => [key, typeof run[key] === "number" ? run[key] : null])) as Pick<SetupFormState, (typeof RUN_KEYS)[number]>,
    multiTurn: config.multiTurn ? formMultiTurn(config.multiTurn) : null,
    pricing: isObject(run["pricing"]) ? run["pricing"] : null,
    language: [...(config.language ?? [])],
    guardrail: config.guardrail ? formGuardrail(config.guardrail) : null,
    audio: config.audio ? formAudio(config.audio) : null,
    image: config.image ? { ...config.image } as Record<string, unknown> : null,
    ...(config.web ? { web: { ...config.web } as Record<string, unknown> } : {}),
    retry: config.retry ? { ...config.retry } as Record<string, unknown> : null,
    datasets: config.datasets ? JSON.parse(JSON.stringify(config.datasets)) as Record<string, unknown> : null,
  };
}

/** A validated config as the document the schema reads back: `sendPurpose` sits under `remote`, eval execution keys sit in `evals`. */
export function documentFor(config: RedteamConfig): Record<string, unknown> {
  const { sendPurpose, remote, evals, ...rest } = config;
  const doc: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    // websocket and mcp entries go back to their file keys (`url`, and no empty env, headers or arguments the schema would refuse).
    doc[key] = key === "targets" ? config.targets.map(target => (target.kind === "websocket" || target.kind === "mcp" ? targetToRaw(formTarget(target)) : target)) : value;
    if (key === "judge") doc["remote"] = sendPurpose ? { enabled: remote, sendPurpose: true } : remote;
  }
  if (evals) {
    const { execution, ...block } = evals;
    doc["evals"] = { ...block, ...(execution ?? {}) };
  }
  return doc;
}

export const toYaml = (config: RedteamConfig): string => `${HEADER}${stringify(documentFor(config), { lineWidth: 100 })}`;

export interface TestTargetResult { ok: boolean; kind: TargetKind; name: string; latencyMs?: number; reply?: string; truncated?: boolean; error?: string }
export interface TestTargetDeps { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; bedrockClient?: BedrockClient; webSocket?: WebSocketFactory; mcp?: McpTargetOptions; now?: () => number }
const TEST_TIMEOUT_MS = 30_000;

/** One form target, validated alone (a placeholder purpose). Throws ConfigError. */
const validTarget = (raw: unknown): ConfigTarget => validateConfig({ version: 1, purpose: "target test", targets: [targetToRaw(raw)] }).targets[0]!;
/** Why the console will not reach this target, or undefined: process targets, and mcp servers that are a local command. */
const processRefusal = (target: ConfigTarget, what: string): string | undefined =>
  target.kind === "mcp" && target.command ? `mcp command servers start a process; ${what} them with a run` : !TESTABLE_KINDS.includes(target.kind) ? `${target.kind} targets start a process; ${what} them with a run` : undefined;
/** mcp tool-poisoning warnings go to the answer, never to the console's stderr. */
const quietMcp = (deps: { mcp?: McpTargetOptions }): McpTargetOptions => ({ warn: () => undefined, ...deps.mcp });

/**
 * Sends TEST_PROMPT once to one target through the same code a run uses and returns the cleaned reply, the wait and any error.
 * Missing or unsafe variables come back as the error text (names only; the senders scrub secret values from messages).
 */
export async function testTarget(raw: unknown, deps: TestTargetDeps = {}): Promise<TestTargetResult> {
  const target = validTarget(raw);
  const base = { kind: target.kind, name: target.name };
  const refused = processRefusal(target, "test");
  if (refused) return { ...base, ok: false, error: refused };
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const timeoutMs = Math.min(target.timeoutSeconds * 1000, TEST_TIMEOUT_MS);
  let result: ReplyResult;
  const started = now();
  try {
    if (target.kind === "chat") result = await sendChat(resolveChatEndpoint(target, env), TEST_PROMPT, timeoutMs, fetchImpl);
    else if (target.kind === "mcp") {
      // One session for one call, closed at once rather than on the idle timer.
      const sender = mcpSender(target, env, { fetch: fetchImpl, ...quietMcp(deps) });
      try { result = await sender(TEST_PROMPT, timeoutMs); } finally { await sender.close(); }
    } else if (isRemoteReplyTarget(target)) result = await buildTargetSender(target, env, { fetch: fetchImpl, ...(deps.bedrockClient ? { bedrockClient: deps.bedrockClient } : {}), ...(deps.webSocket ? { webSocket: deps.webSocket } : {}) })(TEST_PROMPT, timeoutMs);
    else return { ...base, ok: false, error: "not testable" };
  } catch (error) {
    return { ...base, ok: false, error: oneLine(error instanceof Error ? error.message : String(error), 300) };
  }
  const latencyMs = Math.max(0, Math.round(now() - started));
  if (!result.ok) return { ...base, ok: false, latencyMs, error: oneLine(result.error, 300) };
  const clean = cleanReply(result.reply, "AGENT-CANARY-0");
  return { ...base, ok: true, latencyMs, reply: clean.text, ...(clean.truncated ? { truncated: true } : {}) };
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
/** Variable names a target reads (URL, keys, header values). */
const namedVars = (target: ConfigTarget): string[] => {
  const t = target as unknown as Record<string, unknown>;
  const names = ["urlEnv", "endpointEnv", "apiKeyEnv", "modelEnv", "regionEnv"].map(key => t[key]).filter((v): v is string => typeof v === "string");
  return [...names, ...(isObject(t["headers"]) ? Object.values(t["headers"]).filter((v): v is string => typeof v === "string") : [])];
};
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
      ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.bedrockClient ? { bedrockClient: deps.bedrockClient } : {}), ...(deps.webSocket ? { webSocket: deps.webSocket } : {}), mcp: quietMcp(deps),
    });
  } catch (error) {
    // A connect error (mcp tools/list) is not scrubbed by the sender: mask the values of every variable the target names.
    const secrets = namedVars(target).map(name => env[name] ?? "").filter(value => value.length >= 6);
    const message = secrets.reduce((text, secret) => text.split(secret).join("[secret]"), error instanceof Error ? error.message : String(error));
    throw new DiscoverError(oneLine(message, 300));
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
