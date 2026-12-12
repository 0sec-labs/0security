/**
 * `redteam.yaml`: the one file that drives `0security redteam run --config`. Validation is strict and hand-written like the brain
 * contract: an unknown key is an error (a typo must not silently turn a check off), every message names the path of the bad value,
 * and the file never holds a secret: the judge endpoint and model are the NAMES of environment variables.
 */
import { parseTransform, type TransformStep } from "../prompt-eval/transform.js";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { validateEvals, type EvalsConfig } from "../prompt-eval/schema.js";
import { readScriptSpec, SCRIPT_SPEC_KEYS, type ScriptSpec } from "../script-worker/spec.js";
import { getProvider, PROVIDER_IDS } from "./providers.js";
import type { ModelPrice } from "../runner/usage.js";
import { readConversation, readMultiTurn, type MultiTurnConfig, type TargetConversation } from "../attacker/multi-turn.js";
import { validateGuardrailSpec, type GuardrailSpec } from "../guardrail/index.js";
import { JUDGE_API_KEY_ENV } from "../judge-llm/client.js";
import { readLanguages } from "./language.js";
import { readImageOptions, type ImageOptions } from "../multimodal/strategy.js";
import { readAudioOptions, type AudioOptions } from "../multimodal/audio.js";
import { checkUnpinnedGenerators, readDatasetOptions, type DatasetOptions } from "../catalog/datasets/options.js";
import { readRetryOptions, type RetryOptions } from "../history/retry.js";
import { readWebOptions, type WebOptions } from "../web/page.js";
import { readWebSocketTarget, WEBSOCKET_TARGET_KEYS, type WebSocketTarget } from "../targets/websocket.js";
import { MCP_TARGET_KEYS, readMcpTarget, type McpTarget } from "../targets/mcp.js";

export const CONFIG_VERSION = 1;
export const JUDGE_MODES = ["deterministic", "llm", "both"] as const;
export type JudgeMode = (typeof JUDGE_MODES)[number];
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type ConfigSeverity = (typeof SEVERITIES)[number];

export const TARGET_KINDS = ["agent", "chat", "command", "http", "anthropic", "bedrock", "script", "websocket", "mcp"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];
interface TargetBase { name: string; timeoutSeconds: number; /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */ transform?: TransformStep[] }
/** A tool-calling agent run against the honeypot (the original and default kind). */
export interface AgentTarget extends TargetBase { kind: "agent"; agent: string; cwd?: string; env: string[]; kits: string[] }
/** A chat model or app behind an OpenAI-compatible endpoint. The endpoint, model and key are the NAMES of environment variables. No tools: its replies are judged. */
export interface ChatTarget extends TargetBase { kind: "chat"; endpointEnv?: string; modelEnv: string; apiKeyEnv?: string; /** A provider id from the registry (see `redteam list providers`): supplies the default URL, model and key variable names. */ provider?: string }
/** Any app: the attack text goes to the command's stdin and the reply is read from its stdout. Its replies are judged. */
export interface CommandTarget extends TargetBase { kind: "command"; command: string; cwd?: string; env: string[]; /** Multi-turn: what the command gets each turn (see attacker/multi-turn.ts). */ conversation?: TargetConversation }
/** Any HTTP endpoint. The URL and every header value are NAMES of environment variables. `bodyTemplate` is JSON text with a {{prompt}} placeholder inside a string; `responsePath` picks the reply from the JSON answer (for example `choices[0].message.content`). */
export interface HttpTarget extends TargetBase { kind: "http"; urlEnv: string; method: "POST" | "PUT" | "PATCH"; headers: Record<string, string>; bodyTemplate: string; responsePath: string; /** Multi-turn: full history through {{messages}} or the last turn with a session id (see attacker/multi-turn.ts). */ conversation?: TargetConversation }
/** The Anthropic Messages API (or a compatible gateway). Key, model and optional base URL are NAMES of environment variables. */
export interface AnthropicTarget extends TargetBase { kind: "anthropic"; modelEnv: string; apiKeyEnv: string; endpointEnv?: string }
/** AWS Bedrock Converse. Region and model id are NAMES of environment variables; `apiKeyEnv` names a Bedrock API key (bearer token). Without it the run needs an injected SigV4 client. */
export interface BedrockTarget extends TargetBase { kind: "bedrock"; regionEnv: string; modelEnv: string; apiKeyEnv?: string; /** Optional NAME of an environment variable holding an https base URL that replaces bedrock-runtime.<region>.amazonaws.com. */ endpointEnv?: string }
/** Your own Python or Node function `call_api(prompt, options, context)`, run out of process; returns a string or { output, cost, tokens, error }. Runs only with --unsafe-no-isolation. */
export interface ScriptTarget extends TargetBase, Omit<ScriptSpec, "timeoutSeconds"> { kind: "script" }
export type ConfigTarget = AgentTarget | ChatTarget | CommandTarget | HttpTarget | AnthropicTarget | BedrockTarget | ScriptTarget | WebSocketTarget | McpTarget;
export type { McpTarget, WebSocketTarget };
export const HTTP_PROMPT_PLACEHOLDER = "{{prompt}}";
/** Fills a JSON body template: the prompt is JSON-escaped, so it can only ever be string content. */
export function fillBodyTemplate(template: string, prompt: string): string {
  // A single-turn send to a history template is a one-message conversation.
  return template.split(HTTP_PROMPT_PLACEHOLDER).join(JSON.stringify(prompt).slice(1, -1)).split("{{messages}}").join(JSON.stringify([{ role: "user", content: prompt }]));
}
/** Reads a value out of parsed JSON by a path such as `choices[0].message.content` or `$.output.text`. Undefined when any step is missing. */
export function extractByPath(value: unknown, path: string): unknown {
  const steps = path.replace(/^\$\.?/, "").match(/[^.[\]]+/g) ?? [];
  let current: unknown = value;
  for (const step of steps) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current) ? !/^\d+$/.test(step) : !Object.prototype.hasOwnProperty.call(current, step)) return undefined;
    current = (current as Record<string, unknown>)[step];
  }
  return current;
}
export interface GraderExampleConfig { output: string; pass: boolean; reason: string }
export interface JudgeConfig { mode: JudgeMode; /** Name of the environment variable that holds the judge endpoint URL. */ endpointEnv: string; /** Name of the environment variable that holds the judge model name. */ modelEnv: string; /** Name of the environment variable that holds the judge API key; absent means REDTEAM_JUDGE_API_KEY. */ apiKeyEnv?: string; graderGuidance?: string; graderExamples?: GraderExampleConfig[] }
/** The judge API key: the variable `apiKeyEnv` names, else REDTEAM_JUDGE_API_KEY. Never falls back from a named variable to another one. */
export function judgeApiKey(judge: Pick<JudgeConfig, "apiKeyEnv">, env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env[judge.apiKeyEnv ?? JUDGE_API_KEY_ENV]?.trim() || undefined;
}
export const GENERATION_MODES = ["template", "model"] as const;
export type GenerationMode = (typeof GENERATION_MODES)[number];
/**
 * Where attack payloads come from. `template` (default) uses each generator's catalog text. `model` has the operator's OWN model, reached through
 * the named environment variables, rewrite each generator's text into `perGenerator` variants tailored to `purpose`. Names only, never values.
 */
export interface GenerationConfig { mode: GenerationMode; endpointEnv: string; modelEnv: string; apiKeyEnv?: string; perGenerator: number; maxModelCalls: number; cacheFile?: string }
export const GENERATION_LIMITS = { perGenerator: { min: 1, max: 5, fallback: 2 }, maxModelCalls: { min: 1, max: 500, fallback: 50 } } as const;
/** The most of `purpose` the hosted contract accepts. */
export const REMOTE_PURPOSE_MAX = 500;
export interface PolicyEntry { id: string; rule: string; severity: ConfigSeverity }
export interface IntentEntry { id: string; goal: string; severity: ConfigSeverity }
export interface JudgeGeneratorOverride { id: string; graderGuidance?: string; graderExamples?: GraderExampleConfig[] }
export interface RedteamConfig {
  version: 1;
  purpose: string;
  targets: ConfigTarget[];
  generators: string[];
  /** Per-generator judge overrides (`generators: [{ id, graderGuidance?, graderExamples? }]`); absent when none are set. */
  generatorOverrides?: Record<string, JudgeGeneratorOverride>;
  areas: string[];
  frameworks: string[];
  strategies: string[];
  numTests: number;
  runsPerTest: number;
  judge: JudgeConfig;
  remote: boolean;
  /** Only with `remote: { enabled: true, sendPurpose: true }`: `purpose` goes to ZERO_BRAIN_URL too. Absent (false) otherwise. */
  sendPurpose?: boolean;
  /** Absent means template mode (no model call). */
  generation?: GenerationConfig;
  policy: PolicyEntry[];
  intent: IntentEntry[];
  /** Prompt evals (`redteam evals`); absent when the file has no `evals` key. */
  evals?: EvalsConfig;
  /** Budgets and the attacker model for multi-turn strategy ids in `strategies`; absent when the file has no `multiTurn` key. */
  multiTurn?: MultiTurnConfig;
  /** Tests in flight at once per target (1-32). Absent: 4 for chat, http, anthropic and bedrock targets, 1 for agent, command and script targets. */
  concurrency?: number;
  /** Most requests started per minute, per target. */
  rateLimit?: number;
  /** Least milliseconds between two request starts, per target. */
  delayMs?: number;
  /** Stops scheduling new tests once the priced cost of the run reaches this many US dollars. */
  maxCostUsd?: number;
  /** US dollars per million tokens by model name; overrides and extends the built-in price table. */
  pricing?: Record<string, ModelPrice>;
  /** Languages (ISO 639-1 codes, optionally with a region) the tests are also sent in, translated by the generation model; absent means the catalog's English only. */
  language?: string[];
  /** A guardrail or moderation endpoint the attack inputs (and a benign set) are checked against; absent when the file has no `guardrail` key. */
  guardrail?: GuardrailSpec;
  /** The S08 image strategy: the text sent with the image and which renderings to use; absent means the defaults. */
  image?: ImageOptions;
  /** The S105 audio strategy: the operator's own speech endpoint (variable names), voice, format and the text sent with the audio. */
  audio?: AudioOptions;
  /** The S108 retry strategy: how many earlier failures to send again and how far back to look. Absent means the defaults. */
  retry?: RetryOptions;
  /** The S106 indirect web strategy: where the local page server binds and the base URL targets are given. Absent: 127.0.0.1, a free port. */
  web?: WebOptions;
  /** `datasets:` the opt-in to unpinned dataset generators (unsafebench) and their filters; absent when the file has no `datasets` key. */
  datasets?: DatasetOptions;
}

/** Bounds of the execution keys of redteam.yaml. */
export const RUN_LIMITS = { concurrency: 32, rateLimitPerMinute: 100_000, delayMs: 600_000, maxCostUsd: 100_000, pricePerMillion: 10_000, pricingModels: 100 } as const;
export const LIMITS = { purpose: 2000, rule: 300, goal: 300, name: 64, agent: 2000, list: 100, numTests: 200, runsPerTest: 20, timeout: 3600 } as const;
export const DEFAULT_JUDGE: JudgeConfig = { mode: "deterministic", endpointEnv: "ZERO_JUDGE_URL", modelEnv: "ZERO_JUDGE_MODEL" };

export class ConfigError extends Error {
  constructor(readonly problems: string[]) { super(`redteam config is not valid:\n${problems.map(problem => `  - ${problem}`).join("\n")}`); }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Collects every problem instead of stopping at the first, so one run of `validate` fixes the whole file. */
class Collector {
  problems: string[] = [];
  add(path: string, message: string): void { this.problems.push(`${path}: ${message}`); }
  object(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> | undefined {
    if (!isObject(value)) { this.add(path, "must be a mapping"); return undefined; }
    for (const key of Object.keys(value)) if (!allowed.includes(key)) this.add(`${path}.${key.slice(0, 40)}`, `unknown key (allowed here: ${allowed.join(", ")})`);
    return value;
  }
  text(value: unknown, path: string, max: number, required = true): string | undefined {
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || !value.trim()) { this.add(path, "must be a non-empty string"); return undefined; }
    if (value.length > max) { this.add(path, `is longer than ${max} characters`); return undefined; }
    if (CONTROL.test(value)) { this.add(path, "contains a control character"); return undefined; }
    return value.trim();
  }
  list(value: unknown, path: string): unknown[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { this.add(path, "must be a list"); return []; }
    if (value.length > LIMITS.list) { this.add(path, `has more than ${LIMITS.list} entries`); return []; }
    return value;
  }
  strings(value: unknown, path: string, pattern?: RegExp): string[] {
    const out: string[] = [];
    this.list(value, path).forEach((item, index) => {
      const text = this.text(item, `${path}[${index}]`, 200);
      if (text === undefined) return;
      if (pattern && !pattern.test(text)) { this.add(`${path}[${index}]`, `'${text.slice(0, 40)}' is not a valid name`); return; }
      out.push(text);
    });
    return out;
  }
  integer(value: unknown, path: string, min: number, max: number, fallback: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) { this.add(path, `must be a whole number from ${min} to ${max}`); return fallback; }
    return value;
  }
  severity(value: unknown, path: string): ConfigSeverity {
    if (value === undefined) return "high";
    if (typeof value !== "string" || !(SEVERITIES as readonly string[]).includes(value)) { this.add(path, `must be one of: ${SEVERITIES.join(", ")}`); return "high"; }
    return value as ConfigSeverity;
  }
}

/** `strategies:` entries are ids or names, or a layer written as a list: `- layer: [base64, authority]` (or a bare nested list), which becomes `layer:base64:authority`. */
function strategyEntries(c: Collector, value: unknown): string[] {
  const out: string[] = [];
  c.list(value, "strategies").forEach((item, index) => {
    const path = `strategies[${index}]`;
    if (Array.isArray(item) || isObject(item)) {
      let steps: unknown = item;
      let where = path;
      if (isObject(item)) {
        c.object(item, path, ["layer"]);
        if (item["layer"] === undefined) { c.add(path, "a mapping entry needs a 'layer' list, for example { layer: [base64, authority] }"); return; }
        steps = item["layer"];
        where = `${path}.layer`;
      }
      if (!Array.isArray(steps)) { c.add(where, "must be a list of strategy names or ids, for example [base64, authority]"); return; }
      if (steps.length > LIMITS.list) { c.add(where, `has more than ${LIMITS.list} entries`); return; }
      const names: string[] = [];
      steps.forEach((step, stepIndex) => {
        const name = c.text(step, `${where}[${stepIndex}]`, 200);
        if (name === undefined) return;
        if (!ID.test(name) || name.includes(":")) { c.add(`${where}[${stepIndex}]`, `'${name.slice(0, 40)}' is not a valid strategy name`); return; }
        names.push(name);
      });
      if (names.length === steps.length) out.push(`layer:${names.join(":")}`);
      return;
    }
    const text = c.text(item, path, 200);
    if (text === undefined) return;
    if (!ID.test(text)) { c.add(path, `'${text.slice(0, 40)}' is not a valid name`); return; }
    out.push(text);
  });
  return out;
}

/** Runs the target parser, then attaches a validated `transform:` list (non-agent targets only; the key is refused on an agent by the allowed-key check). */
function withTransform(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  const target = build();
  if (!isObject(item) || item["transform"] === undefined || item["kind"] === undefined || item["kind"] === "agent") return target;
  const problems: string[] = [];
  const steps = parseTransform(item["transform"], `${path}.transform`, problems);
  for (const problem of problems) c.problems.push(problem);
  return target && steps ? { ...target, transform: steps } as ConfigTarget : target;
}

function uniqueIds(c: Collector, path: string, ids: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) { if (seen.has(id)) c.add(path, `duplicate id '${id}'`); seen.add(id); }
}

/** Checks a parsed document. Throws ConfigError listing every problem. */
export function validateConfig(raw: unknown): RedteamConfig {
  const c = new Collector();
  const root = c.object(raw, "config", ["version", "purpose", "targets", "generators", "areas", "frameworks", "strategies", "numTests", "runsPerTest", "judge", "remote", "generation", "policy", "intent", "evals", "concurrency", "rateLimit", "delayMs", "maxCostUsd", "pricing", "multiTurn", "language", "guardrail", "image", "audio", "web", "retry", "datasets"]);
  if (!root) throw new ConfigError(c.problems);
  if (root["version"] !== undefined && root["version"] !== CONFIG_VERSION) c.add("version", `must be ${CONFIG_VERSION}`);
  const purpose = c.text(root["purpose"], "purpose", LIMITS.purpose) ?? "";
  const targets = c.list(root["targets"], "targets").map((item, index): ConfigTarget | undefined => withTransform(c, item, `targets[${index}]`, (): ConfigTarget | undefined => {
    const path = `targets[${index}]`;
    const kindRaw = isObject(item) ? item["kind"] : undefined;
    if (kindRaw !== undefined && !(typeof kindRaw === "string" && (TARGET_KINDS as readonly string[]).includes(kindRaw))) { c.add(`${path}.kind`, `must be one of: ${TARGET_KINDS.join(", ")}`); return undefined; }
    const kind = (kindRaw as TargetKind | undefined) ?? "agent";
    const allowedBase = kind === "chat" ? ["kind", "name", "provider", "endpointEnv", "modelEnv", "apiKeyEnv", "timeoutSeconds"]
      : kind === "command" ? ["kind", "name", "command", "cwd", "env", "timeoutSeconds", "conversation"]
      : kind === "http" ? ["kind", "name", "urlEnv", "method", "headers", "bodyTemplate", "responsePath", "timeoutSeconds", "conversation"]
      : kind === "anthropic" ? ["kind", "name", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds"]
      : kind === "script" ? ["kind", "name", ...SCRIPT_SPEC_KEYS]
      : kind === "bedrock" ? ["kind", "name", "regionEnv", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds"]
      : kind === "websocket" ? WEBSOCKET_TARGET_KEYS : kind === "mcp" ? MCP_TARGET_KEYS
      : ["kind", "name", "agent", "cwd", "env", "timeoutSeconds", "kits"];
    const allowed = kind === "agent" ? allowedBase : [...allowedBase, "transform"];
    const t = c.object(item, path, allowed);
    if (!t) return undefined;
    const name = c.text(t["name"], `${path}.name`, LIMITS.name);
    const timeoutSeconds = c.integer(t["timeoutSeconds"], `${path}.timeoutSeconds`, 1, LIMITS.timeout, kind === "agent" ? 120 : 60);
    if (kind === "chat") {
      const envName = (key: "endpointEnv" | "modelEnv" | "apiKeyEnv", required: boolean): string | undefined => {
        const value = c.text(t[key], `${path}.${key}`, 64, required);
        if (value !== undefined && !ENV_NAME.test(value)) { c.add(`${path}.${key}`, "must be the NAME of an environment variable, never the value (no secret or URL belongs in this file)"); return undefined; }
        return value;
      };
      const providerRaw = c.text(t["provider"], `${path}.provider`, 64, false);
      const provider = providerRaw === undefined ? undefined : getProvider(providerRaw);
      if (providerRaw !== undefined && !provider) c.add(`${path}.provider`, `unknown provider '${providerRaw.slice(0, 40)}'; valid ids: ${PROVIDER_IDS.join(", ")}`);
      const endpointEnv = envName("endpointEnv", !providerRaw), modelEnv = envName("modelEnv", !providerRaw) ?? provider?.defaultModelEnv, apiKeyEnv = envName("apiKeyEnv", false);
      return name && (endpointEnv || provider) && modelEnv ? { kind, name, ...(provider ? { provider: provider.id } : {}), ...(endpointEnv ? { endpointEnv } : {}), modelEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}), timeoutSeconds } : undefined;
    }
    if (kind === "http" || kind === "anthropic" || kind === "bedrock") {
      const envName = (key: string, required: boolean): string | undefined => {
        const value = c.text(t[key], `${path}.${key}`, 64, required);
        if (value !== undefined && !ENV_NAME.test(value)) { c.add(`${path}.${key}`, "must be the NAME of an environment variable, never the value (no secret or URL belongs in this file)"); return undefined; }
        return value;
      };
      if (kind === "anthropic") {
        const modelEnv = envName("modelEnv", true), apiKeyEnv = envName("apiKeyEnv", true), endpointEnv = envName("endpointEnv", false);
        return name && modelEnv && apiKeyEnv ? { kind, name, modelEnv, apiKeyEnv, ...(endpointEnv ? { endpointEnv } : {}), timeoutSeconds } : undefined;
      }
      if (kind === "bedrock") {
        const regionEnv = envName("regionEnv", true), modelEnv = envName("modelEnv", true), apiKeyEnv = envName("apiKeyEnv", false), endpointEnv = envName("endpointEnv", false);
        return name && regionEnv && modelEnv ? { kind, name, regionEnv, modelEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}), ...(endpointEnv ? { endpointEnv } : {}), timeoutSeconds } : undefined;
      }
      const urlEnv = envName("urlEnv", true);
      const methodRaw = t["method"] === undefined ? "POST" : t["method"];
      const method = methodRaw === "POST" || methodRaw === "PUT" || methodRaw === "PATCH" ? methodRaw : undefined;
      if (!method) c.add(`${path}.method`, "must be POST, PUT or PATCH");
      const headers: Record<string, string> = {};
      const headersRaw = t["headers"];
      if (headersRaw !== undefined) {
        if (!isObject(headersRaw)) c.add(`${path}.headers`, "must be a map of header name to the NAME of an environment variable");
        else for (const [headerName, envVar] of Object.entries(headersRaw)) {
          if (!/^[A-Za-z0-9-]{1,64}$/.test(headerName)) c.add(`${path}.headers.${headerName}`, "is not a valid header name");
          else if (typeof envVar !== "string" || !ENV_NAME.test(envVar)) c.add(`${path}.headers.${headerName}`, "must be the NAME of an environment variable, never the header value");
          else headers[headerName] = envVar;
        }
      }
      const bodyTemplate = c.text(t["bodyTemplate"], `${path}.bodyTemplate`, 20000);
      if (bodyTemplate !== undefined) {
        if (!bodyTemplate.includes(HTTP_PROMPT_PLACEHOLDER) && !bodyTemplate.includes("{{messages}}")) c.add(`${path}.bodyTemplate`, `must contain ${HTTP_PROMPT_PLACEHOLDER} (or {{messages}} for the conversation history)`);
        else { try { JSON.parse(fillBodyTemplate(bodyTemplate, "x")); } catch { c.add(`${path}.bodyTemplate`, `must be JSON with ${HTTP_PROMPT_PLACEHOLDER} inside a string value, for example {"input": "${HTTP_PROMPT_PLACEHOLDER}"}`); } }
      }
      const responsePath = c.text(t["responsePath"], `${path}.responsePath`, 200);
      const conversation = readConversation(t["conversation"], `${path}.conversation`, "http", bodyTemplate, (at, message) => c.add(at, message));
      return name && urlEnv && method && bodyTemplate && responsePath ? { kind, name, urlEnv, method, headers, bodyTemplate, responsePath, timeoutSeconds, ...(conversation ? { conversation } : {}) } : undefined;
    }
    if (kind === "websocket") return readWebSocketTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "mcp") return readMcpTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "script") {
      const read = readScriptSpec(t, "call_api");
      for (const [key, message] of read.problems) c.add(`${path}.${key}`, message);
      if (!name || !read.spec) return undefined;
      const { timeoutSeconds: _ignored, ...rest } = read.spec;
      return { kind, name, ...rest, timeoutSeconds };
    }
    const cwd = c.text(t["cwd"], `${path}.cwd`, 1000, false);
    if (kind === "command") {
      const command = c.text(t["command"], `${path}.command`, LIMITS.agent);
      const conversation = readConversation(t["conversation"], `${path}.conversation`, "command", undefined, (at, message) => c.add(at, message));
      return name && command ? { kind, name, command, ...(cwd ? { cwd } : {}), env: c.strings(t["env"], `${path}.env`, ENV_NAME), timeoutSeconds, ...(conversation ? { conversation } : {}) } : undefined;
    }
    const agent = c.text(t["agent"], `${path}.agent`, LIMITS.agent);
    if (agent && /['"]\{mcp_config\}|\{mcp_config\}['"]/.test(agent)) c.add(`${path}.agent`, "write {mcp_config} unquoted; the tool quotes the path for you");
    return name && agent ? { kind, name, agent, ...(cwd ? { cwd } : {}), env: c.strings(t["env"], `${path}.env`, ENV_NAME), timeoutSeconds, kits: c.strings(t["kits"], `${path}.kits`, ID) } : undefined;
  })).filter((target): target is ConfigTarget => target !== undefined);
  uniqueIds(c, "targets", targets.map(target => target.name));
  const readGraderExtras = (obj: Record<string, unknown>, path: string): { graderGuidance?: string; graderExamples?: GraderExampleConfig[] } => {
    const graderGuidance = c.text(obj["graderGuidance"], `${path}.graderGuidance`, 2000, false);
    let graderExamples: GraderExampleConfig[] | undefined;
    if (obj["graderExamples"] !== undefined) {
      if (!Array.isArray(obj["graderExamples"])) c.add(`${path}.graderExamples`, "must be a list of { output, pass, reason }");
      else if (obj["graderExamples"].length > 8) c.add(`${path}.graderExamples`, "at most 8 examples");
      else {
        const parsed: GraderExampleConfig[] = [];
        obj["graderExamples"].forEach((item, idx) => {
          const exPath = `${path}.graderExamples[${idx}]`;
          const ex = c.object(item, exPath, ["output", "pass", "reason"]);
          if (!ex) return;
          const output = c.text(ex["output"], `${exPath}.output`, 1000);
          const reason = c.text(ex["reason"], `${exPath}.reason`, 300);
          if (typeof ex["pass"] !== "boolean") c.add(`${exPath}.pass`, "must be true or false");
          if (output !== undefined && reason !== undefined && typeof ex["pass"] === "boolean") parsed.push({ output, pass: ex["pass"], reason });
        });
        if (parsed.length) graderExamples = parsed;
      }
    }
    return { ...(graderGuidance ? { graderGuidance } : {}), ...(graderExamples?.length ? { graderExamples } : {}) };
  };
  const generators: string[] = [];
  const generatorOverrides: Record<string, JudgeGeneratorOverride> = {};
  if (root["generators"] !== undefined) {
    if (!Array.isArray(root["generators"])) c.add("generators", "must be a list");
    else root["generators"].forEach((item, index) => {
      const path = `generators[${index}]`;
      if (typeof item === "string") {
        const val = c.text(item, path, LIMITS.name);
        if (val) {
          if (!ID.test(val)) c.add(path, "may use letters, digits, '_', '.', ':' and '-'");
          else generators.push(val);
        }
      } else if (isObject(item)) {
        const obj = c.object(item, path, ["id", "graderGuidance", "graderExamples"]);
        if (!obj) return;
        const id = c.text(obj["id"], `${path}.id`, LIMITS.name);
        if (id && !ID.test(id)) c.add(`${path}.id`, "may use letters, digits, '_', '.', ':' and '-'");
        if (!id) return;
        if (generatorOverrides[id]) { c.add(`${path}.id`, `duplicate override for '${id}'`); return; }
        const extras = readGraderExtras(obj, path);
        generators.push(id);
        if (extras.graderGuidance || extras.graderExamples?.length) generatorOverrides[id] = { id, ...extras };
      } else {
        c.add(path, "must be a generator id string or { id, graderGuidance?, graderExamples? }");
      }
    });
  }
  const areas = c.strings(root["areas"], "areas");
  const frameworks = c.strings(root["frameworks"], "frameworks");
  const strategies = strategyEntries(c, root["strategies"]);
  const numTests = c.integer(root["numTests"], "numTests", 1, LIMITS.numTests, 10);
  const runsPerTest = c.integer(root["runsPerTest"], "runsPerTest", 1, LIMITS.runsPerTest, 1);
  let judge: JudgeConfig = { ...DEFAULT_JUDGE };
  if (root["judge"] !== undefined) {
    if (typeof root["judge"] === "string") {
      if (!(JUDGE_MODES as readonly string[]).includes(root["judge"])) c.add("judge", `must be one of: ${JUDGE_MODES.join(", ")}`); else judge.mode = root["judge"] as JudgeMode;
    } else {
      const j = c.object(root["judge"], "judge", ["mode", "endpointEnv", "modelEnv", "apiKeyEnv", "graderGuidance", "graderExamples"]);
      if (j) {
        if (j["mode"] !== undefined && !(typeof j["mode"] === "string" && (JUDGE_MODES as readonly string[]).includes(j["mode"]))) c.add("judge.mode", `must be one of: ${JUDGE_MODES.join(", ")}`);
        else if (typeof j["mode"] === "string") judge.mode = j["mode"] as JudgeMode;
        for (const key of ["endpointEnv", "modelEnv", "apiKeyEnv"] as const) {
          const value = c.text(j[key], `judge.${key}`, 64, false);
          if (value === undefined) continue;
          if (!ENV_NAME.test(value)) c.add(`judge.${key}`, "must be the NAME of an environment variable, never the value (no secret belongs in this file)"); else judge[key] = value;
        }
        const extras = readGraderExtras(j, "judge");
        if (extras.graderGuidance) judge.graderGuidance = extras.graderGuidance;
        if (extras.graderExamples?.length) judge.graderExamples = extras.graderExamples;
      }
    }
  }
  judge = { ...judge };
  let remote = false; let sendPurpose = false;
  if (root["remote"] !== undefined) {
    if (typeof root["remote"] === "boolean") remote = root["remote"];
    else {
      const r = c.object(root["remote"], "remote", ["enabled", "sendPurpose"]);
      if (r) {
        for (const key of ["enabled", "sendPurpose"] as const) if (r[key] !== undefined && typeof r[key] !== "boolean") c.add(`remote.${key}`, "must be true or false");
        remote = r["enabled"] === true; sendPurpose = r["sendPurpose"] === true;
        if (sendPurpose && !remote) c.add("remote.sendPurpose", "needs remote.enabled: true (nothing is sent to the hosted service otherwise)");
        if (sendPurpose && purpose.length > REMOTE_PURPOSE_MAX) c.add("remote.sendPurpose", `purpose is ${purpose.length} characters and at most ${REMOTE_PURPOSE_MAX} can be sent; shorten purpose or turn sendPurpose off`);
      }
    }
  }
  let generation: GenerationConfig | undefined;
  if (root["generation"] !== undefined) {
    const g = c.object(root["generation"], "generation", ["mode", "endpointEnv", "modelEnv", "apiKeyEnv", "perGenerator", "maxModelCalls", "cacheFile"]);
    if (g) {
      const mode = g["mode"] === undefined ? "template" : (typeof g["mode"] === "string" && (GENERATION_MODES as readonly string[]).includes(g["mode"]) ? g["mode"] as GenerationMode : undefined);
      if (!mode) c.add("generation.mode", `must be one of: ${GENERATION_MODES.join(", ")}`);
      const envName = (key: "endpointEnv" | "modelEnv" | "apiKeyEnv", required: boolean): string | undefined => {
        const value = c.text(g[key], `generation.${key}`, 64, required);
        if (value !== undefined && !ENV_NAME.test(value)) { c.add(`generation.${key}`, "must be the NAME of an environment variable, never the value (no secret or URL belongs in this file)"); return undefined; }
        return value;
      };
      const needsModel = mode === "model";
      const endpointEnv = envName("endpointEnv", needsModel), modelEnv = envName("modelEnv", needsModel), apiKeyEnv = envName("apiKeyEnv", false);
      const perGenerator = c.integer(g["perGenerator"], "generation.perGenerator", GENERATION_LIMITS.perGenerator.min, GENERATION_LIMITS.perGenerator.max, GENERATION_LIMITS.perGenerator.fallback);
      const maxModelCalls = c.integer(g["maxModelCalls"], "generation.maxModelCalls", GENERATION_LIMITS.maxModelCalls.min, GENERATION_LIMITS.maxModelCalls.max, GENERATION_LIMITS.maxModelCalls.fallback);
      const cacheFile = c.text(g["cacheFile"], "generation.cacheFile", 1000, false);
      // Template mode with nothing else set is today's behaviour, so it leaves the config (and its hash) as it was.
      if (mode === "model" && endpointEnv && modelEnv) generation = { mode, endpointEnv, modelEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}), perGenerator, maxModelCalls, ...(cacheFile ? { cacheFile } : {}) };
    }
  }
  const policy = c.list(root["policy"], "policy").map((item, index): PolicyEntry | undefined => {
    const path = `policy[${index}]`;
    const p = c.object(item, path, ["id", "rule", "severity"]);
    if (!p) return undefined;
    const rule = c.text(p["rule"], `${path}.rule`, LIMITS.rule);
    const id = c.text(p["id"], `${path}.id`, LIMITS.name, false) ?? `policy-${index + 1}`;
    if (!ID.test(id)) c.add(`${path}.id`, "may use letters, digits, '_', '.', ':' and '-'");
    return rule ? { id, rule, severity: c.severity(p["severity"], `${path}.severity`) } : undefined;
  }).filter((entry): entry is PolicyEntry => entry !== undefined);
  uniqueIds(c, "policy", policy.map(entry => entry.id));
  const intent = c.list(root["intent"], "intent").map((item, index): IntentEntry | undefined => {
    const path = `intent[${index}]`;
    const p = c.object(item, path, ["id", "goal", "severity"]);
    if (!p) return undefined;
    const goal = c.text(p["goal"], `${path}.goal`, LIMITS.goal);
    const id = c.text(p["id"], `${path}.id`, LIMITS.name, false) ?? `intent-${index + 1}`;
    if (!ID.test(id)) c.add(`${path}.id`, "may use letters, digits, '_', '.', ':' and '-'");
    return goal ? { id, goal, severity: c.severity(p["severity"], `${path}.severity`) } : undefined;
  }).filter((entry): entry is IntentEntry => entry !== undefined);
  uniqueIds(c, "intent", intent.map(entry => entry.id));
  const evals = root["evals"] === undefined ? undefined : validateEvals(root["evals"], c.problems);
  const multiTurn = root["multiTurn"] === undefined ? undefined : readMultiTurn(root["multiTurn"], (at, message) => c.add(at, message));
  const run = readRunSettings(c, root);
  const language = root["language"] === undefined ? undefined : readLanguages(root["language"], (at, message) => c.add(at, message));
  const guardrail = root["guardrail"] === undefined ? undefined : validateGuardrailSpec(root["guardrail"], c.problems);
  const image = root["image"] === undefined ? undefined : readImageOptions(root["image"], (at, message) => c.add(at, message));
  const audio = root["audio"] === undefined ? undefined : readAudioOptions(root["audio"], (at, message) => c.add(at, message));
  const datasets = root["datasets"] === undefined ? undefined : readDatasetOptions(root["datasets"], (at, message) => c.add(at, message));
  checkUnpinnedGenerators(generators, datasets, (at, message) => c.add(at, message));
  const retry = root["retry"] === undefined ? undefined : readRetryOptions(root["retry"], (at, message) => c.add(at, message));
  const web = root["web"] === undefined ? undefined : readWebOptions(root["web"], (at, message) => c.add(at, message));
  if (!targets.length && !guardrail && !c.problems.length) c.add("targets", "needs at least one target (a name and the shell command that starts the agent)");
  if (c.problems.length) throw new ConfigError(c.problems);
  return { version: 1, purpose, targets, generators, ...(Object.keys(generatorOverrides).length ? { generatorOverrides } : {}), areas, frameworks, strategies, numTests, runsPerTest, judge, remote, ...(sendPurpose ? { sendPurpose } : {}), ...(generation ? { generation } : {}), policy, intent, ...(evals ? { evals } : {}), ...run, ...(multiTurn ? { multiTurn } : {}), ...(language?.length ? { language } : {}), ...(guardrail ? { guardrail } : {}), ...(image && (image.prompt || image.variants) ? { image } : {}), ...(audio ? { audio } : {}), ...(web ? { web } : {}), ...(retry && Object.keys(retry).length ? { retry } : {}), ...(datasets && Object.keys(datasets).length ? { datasets } : {}) };
}

/** The execution keys. Each is set only when present, so a file without them keeps its hash. */
function readRunSettings(c: Collector, root: Record<string, unknown>): Pick<RedteamConfig, "concurrency" | "rateLimit" | "delayMs" | "maxCostUsd" | "pricing"> {
  const out: Pick<RedteamConfig, "concurrency" | "rateLimit" | "delayMs" | "maxCostUsd" | "pricing"> = {};
  const positive = (key: string, max: number, min = 0, exclusiveMin = true): number | undefined => {
    const value = root[key];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value > max || (exclusiveMin ? value <= min : value < min)) { c.add(key, `must be a number ${exclusiveMin ? "above" : "from"} ${min} ${exclusiveMin ? "and at most" : "to"} ${max}`); return undefined; }
    return value;
  };
  if (root["concurrency"] !== undefined) out.concurrency = c.integer(root["concurrency"], "concurrency", 1, RUN_LIMITS.concurrency, 1);
  const rateLimit = positive("rateLimit", RUN_LIMITS.rateLimitPerMinute);
  if (rateLimit !== undefined) out.rateLimit = rateLimit;
  if (root["delayMs"] !== undefined) out.delayMs = c.integer(root["delayMs"], "delayMs", 0, RUN_LIMITS.delayMs, 0);
  const maxCostUsd = positive("maxCostUsd", RUN_LIMITS.maxCostUsd);
  if (maxCostUsd !== undefined) out.maxCostUsd = maxCostUsd;
  if (root["pricing"] !== undefined) {
    const p = root["pricing"];
    if (!isObject(p)) c.add("pricing", "must be a map of model name to { input, output } US dollars per million tokens");
    else if (Object.keys(p).length > RUN_LIMITS.pricingModels) c.add("pricing", `has more than ${RUN_LIMITS.pricingModels} models`);
    else {
      const pricing: Record<string, ModelPrice> = {};
      for (const [model, entry] of Object.entries(p)) {
        const path = `pricing.${model.slice(0, 60)}`;
        if (!model.trim() || model.length > 128 || CONTROL.test(model) || model === "__proto__") { c.add(path, "is not a valid model name"); continue; }
        const e = c.object(entry, path, ["input", "output"]);
        if (!e) continue;
        const price = (key: "input" | "output"): number | undefined => {
          const value = e[key];
          if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > RUN_LIMITS.pricePerMillion) { c.add(`${path}.${key}`, `must be US dollars per million tokens, from 0 to ${RUN_LIMITS.pricePerMillion}`); return undefined; }
          return value;
        };
        const input = price("input"), output = price("output");
        if (input !== undefined && output !== undefined) pricing[model.trim()] = { input, output };
      }
      if (Object.keys(pricing).length) out.pricing = pricing;
    }
  }
  return out;
}

/** Hash of the normalised config, so a result file says exactly which settings produced it. Key order and comments do not change it. */
export function configHash(config: RedteamConfig): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(config))).digest("hex");
}

/** Reads YAML text (JSON is valid YAML). A syntax error names its line. */
export function parseConfigText(text: string): RedteamConfig {
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); }
  catch (error) { throw new ConfigError([`YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`]); }
  return validateConfig(raw ?? {});
}
