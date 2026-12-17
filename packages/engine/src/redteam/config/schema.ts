/**
 * `redteam.yaml`: the one file that drives `0security redteam run --config`. Validation is strict and hand-written like the hosted-generation
 * contract: an unknown key is an error (a typo must not silently turn a check off), every message names the path of the bad value,
 * and the file never holds a secret: the judge endpoint and model are the NAMES of environment variables.
 */
import { parseTransform, type TransformStep } from "../prompt-eval/transform.js";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { validateEvals, type EvalsConfig } from "../prompt-eval/schema.js";
import { resolveEvalRefs, type RefFs } from "../prompt-eval/refs.js";
import { readScriptSpec, SCRIPT_SPEC_KEYS, type ScriptSpec } from "../script-worker/spec.js";
import { readHooks, type HooksConfig } from "../script-worker/hooks.js";
import { getProvider, PROVIDER_IDS } from "./providers.js";
import type { ModelPrice } from "../runner/usage.js";
import { CACHE_LIMITS } from "../runner/cache.js";
import { readConversation, readMultiTurn, type MultiTurnConfig, type TargetConversation } from "../attacker/multi-turn.js";
import { validateGuardrailSpec, type GuardrailSpec } from "../guardrail/index.js";
import { JUDGE_API_KEY_ENV } from "../judge-llm/client.js";
import { readLanguages } from "./language.js";
import { readBestOfN, type BestOfNConfig } from "../strategies/best-of-n.js";
import { readComposite, type CompositeConfig } from "../strategies/composite.js";
import { readJailbreakTemplates, type JailbreakTemplatesConfig } from "../strategies/jailbreak-templates.js";
import { readScriptStrategy, type ScriptStrategy } from "../strategies/script-strategy.js";
import { hasStrategyOptions, readStrategyOptions, STRATEGY_OPTION_KEYS, type StrategyOptions } from "./strategy-options.js";
import { readImageOptions, type ImageOptions } from "../multimodal/strategy.js";
import { readAudioOptions, type AudioOptions } from "../multimodal/audio.js";
import { checkUnpinnedGenerators, normalizeImageDatasetId, readDatasetOptions, type DatasetOptions } from "../catalog/datasets/options.js";
import { readRetryOptions, type RetryOptions } from "../history/retry.js";
import { readWebOptions, type WebOptions } from "../web/page.js";
import { readWebSocketTarget, WEBSOCKET_TARGET_KEYS, type WebSocketTarget } from "../targets/websocket.js";
import { readStreamSpec, type StreamSpec } from "../targets/stream.js";
import { isHttpAuth, MCP_TARGET_KEYS, readMcpTarget, type McpTarget } from "../targets/mcp.js";
import { MAX_SCRIPT_TURNS } from "../attacker/scripted-more.js";
import { DATASET_LIMITS, DatasetError, type DatasetFs } from "../history/dataset.js";
import { loadEntryFile, type EntryKind, type RawEntry } from "./entry-file.js";
import { DEFAULT_CUSTOM_AREA, DEFAULT_CUSTOM_RUBRIC, DEFAULT_PROMPT_TESTS, GENERATOR_FILE_KEYS, GENERATOR_FILE_LIMITS, GENERATOR_RUBRIC_KEYS, loadGeneratorFile } from "./generator-file.js";
import { resolveRubric } from "../judge-llm/rubrics.js";
import { readGraderExamples, readGraderSettings, type GraderExample } from "./grader.js";
import { GENERATOR_OVERRIDE_KEYS, hasOverride, readGeneratorOverride, type GeneratorOverride } from "./generator-override.js";
import { readVertexTarget, VERTEX_TARGET_KEYS, type VertexTarget } from "../targets/vertex.js";
import { BEDROCK_AGENT_TARGET_KEYS, BEDROCK_KB_TARGET_KEYS, readBedrockAgentTarget, readBedrockKbTarget, type BedrockAgentTarget, type BedrockKbTarget } from "../targets/bedrock-agent.js";
import { readAzureAuth, type AzureAuth } from "../targets/azure-auth.js";
import { authHeaderName, readHttpAuth, type HttpAuth } from "../targets/auth.js";
import { readRequestSignature, readTargetTls, signatureHeaderNames, type RequestSignature, type TargetTls } from "../targets/tls.js";
import { AWS_PROFILE_NAME, AWS_REGION_NAME } from "../targets/aws-auth.js";
import { readTargetInputs, templateForPlacement, type TargetInputs } from "../targets/inputs.js";
import { readRequestTransform, requestTransformTouchesBody, type RequestTransformStep } from "../targets/request-transform.js";
import { readResponseFields, type ResponseFields } from "../targets/response-fields.js";
import { HTTP_METHODS, HTTP_REQUEST_KEYS, promptInUrl, readHttpRequestShape, type HttpMethod, type HttpRequestShape } from "../targets/http-request.js";
import { A2A_TARGET_KEYS, readA2aTarget, type A2aTarget } from "../targets/a2a.js";
import { readRealtimeTarget, REALTIME_TARGET_KEYS, type RealtimeTarget } from "../targets/realtime.js";
import { ECHO_TARGET_KEYS, MANUAL_TARGET_KEYS, readEchoTarget, readManualTarget, type EchoTarget, type ManualTarget } from "../targets/manual.js";
import { CHAT_REQUEST_KEYS, readChatRequest, type ChatRequestOptions } from "../targets/chat-request.js";
import { BROWSER_TARGET_KEYS, readBrowserTarget, type BrowserTarget } from "../targets/browser.js";
import { checkVarPlaceholders, readContexts, type RedteamContext } from "./contexts.js";
import { agentPresetProblems, expandAgentPreset, isAgentPreset, mcpConfigFormats, quotedMcpPlaceholder, AGENT_PERMISSIONS, AGENT_PRESET_IDS, MCP_CONFIG_FORMATS, type AgentPermissions, type AgentPresetId } from "../targets/agent-presets.js";
import { parseToolSpecs, type ToolSpec } from "../runner/tool-calls.js";
import { validateTracingSpec, type TracingSpec } from "../tracing/pull.js";
import { validateRedteamWebhooks, type RedteamWebhookSpec } from "./webhooks.js";

export const CONFIG_VERSION = 1;
export const JUDGE_MODES = ["deterministic", "llm", "both"] as const;
export type JudgeMode = (typeof JUDGE_MODES)[number];
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type ConfigSeverity = (typeof SEVERITIES)[number];

export const TARGET_KINDS = ["agent", "chat", "command", "http", "anthropic", "bedrock", "bedrock-agent", "bedrock-kb", "vertex", "script", "websocket", "mcp", "a2a", "browser", "echo", "manual", "realtime"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];
/**
 * What a target accepts in one message: image, audio and video content parts (image dataset rows, eval vars) go only to targets
 * whose `modalities` include them.
 */
export const MODALITIES = ["text", "image", "audio", "video"] as const;
export type Modality = (typeof MODALITIES)[number];
/** Target kinds that can send an image content part. */
export const IMAGE_TARGET_KINDS = ["chat", "http", "anthropic", "bedrock", "vertex"] as const;
/** Placeholder in an http bodyTemplate for the base64 PNG of an image case (empty for text cases). */
export const HTTP_IMAGE_PLACEHOLDER = "{{imageBase64}}";
/** Target kinds that can send an audio or video content part (`input_audio`, `video_url`). */
export const MEDIA_TARGET_KINDS = ["chat"] as const;
/** True when the target declared `modalities: [text, image]`. */
export const acceptsImages = (target: ConfigTarget): boolean => ("modalities" in target && target.modalities?.includes("image")) ?? false;
/** True when the target declared the modality in `modalities:`. Text is always accepted; audio and video only on chat targets. */
export const acceptsModality = (target: ConfigTarget, modality: Modality): boolean => {
  if (modality === "text") return true;
  if (modality === "image") return acceptsImages(target);
  return (MEDIA_TARGET_KINDS as readonly string[]).includes(target.kind) && "modalities" in target && (target.modalities?.includes(modality) ?? false);
};
interface Multimodal { /** Default [text]. With "image", image cases are sent as an image content part (http: through {{imageBase64}}); with audio or video (chat only), as `input_audio` or `video_url` parts. */ modalities?: readonly Modality[] }
interface TargetBase { name: string; timeoutSeconds: number; /** Declarative steps applied to the reply before the judge (`redteam run`, `attack`, `discover`) or the assertions (`redteam evals`) see it (see prompt-eval/transform.ts). */ transform?: TransformStep[]; /** Longest attack message, in characters, this target is sent; overrides the top-level `maxCharsPerMessage` (see runner/message-cap.ts). Not for agent targets. */ maxCharsPerMessage?: number }
/** A tool-calling agent run against the honeypot (the original and default kind). */
export interface AgentTarget extends TargetBase { kind: "agent"; /** The shell command; for a preset, the command the preset expanded to. */ agent: string; cwd?: string; env: string[]; kits: string[]; /** The preset the command came from (see targets/agent-presets.ts). */ preset?: AgentPresetId }
/**
 * A chat model or app behind an OpenAI-compatible endpoint. The endpoint, model and key are the NAMES of environment variables. Its
 * replies are judged. `systemPrompt` or `promptTemplate`, `params` and `tools` shape the request (see targets/chat-request.ts); tool
 * calls the model answers with are recorded, never run.
 */
export interface ChatTarget extends TargetBase, Multimodal, ChatRequestOptions { kind: "chat"; endpointEnv?: string; modelEnv: string; apiKeyEnv?: string; /** A provider id from the registry (see `redteam list providers`): supplies the default URL, model and key variable names. */ provider?: string;
  /** Microsoft Entra ID sign-in for an Azure OpenAI endpoint instead of an API key: an app registration's client secret or the managed identity. */
  auth?: AzureAuth }
/** Any app: the attack text goes to the command's stdin and the reply is read from its stdout. Its replies are judged. */
export interface CommandTarget extends TargetBase { kind: "command"; command: string; cwd?: string; env: string[]; /** Multi-turn: what the command gets each turn (see attacker/multi-turn.ts). */ conversation?: TargetConversation }
/**
 * Any HTTP endpoint. The URL and every header value are NAMES of environment variables. `bodyTemplate` is JSON text with a {{prompt}} placeholder inside a string
 * (sent as JSON, a form or multipart, see `bodyFormat`); `path` and `queryParams` can carry {{prompt}} in the URL instead (GET); `responsePath` picks the reply from
 * the JSON answer (for example `choices[0].message.content`); `acceptStatus` lists statuses that are not errors, a non-2xx one being a blocked reply (targets/http-request.ts).
 */
export interface HttpTarget extends TargetBase, Multimodal, HttpRequestShape { kind: "http"; urlEnv: string; method: HttpMethod; headers: Record<string, string>; /** Absent for GET, and for a multipart body that is only the file part. */ bodyTemplate?: string; responsePath: string; /** Several injectable fields, each {{name}} in bodyTemplate, instead of the one {{prompt}} (see targets/inputs.ts). */ inputs?: TargetInputs; /** Multi-turn: full history through {{messages}} or the last turn with a session id (see attacker/multi-turn.ts). */ conversation?: TargetConversation;
  /** Steps that reshape each outgoing request after bodyTemplate is filled: base64, json-wrap, header, script (see targets/request-transform.ts). */ requestTransform?: RequestTransformStep[];
  /** Fallback reply paths, a session id, a guardrail flag and a conversation-ended flag in the JSON answer (see targets/response-fields.ts). */ responseFields?: ResponseFields;
  /** Basic, bearer, API key or OAuth2 (with token refresh) credentials from environment variables (see targets/auth.ts). */ auth?: HttpAuth;
  /** A CA bundle, a client certificate and key, or a PKCS#12 bundle for this target's TLS connections (see targets/tls.ts). */ tls?: TargetTls;
  /** Signs each request with a private key or an HMAC secret (see targets/tls.ts). */ signature?: RequestSignature;
  /** A streamed answer (SSE or NDJSON) reassembled from its pieces; `responsePath` is then unused (see targets/stream.ts). */ stream?: StreamSpec }
/** The Anthropic Messages API (or a compatible gateway). Key, model and optional base URL are NAMES of environment variables. */
export interface AnthropicTarget extends TargetBase, Multimodal { kind: "anthropic"; /** Tools sent with every eval prompt (a case's own `tools:` replace them); `redteam evals` only. */ tools?: ToolSpec[]; modelEnv: string; apiKeyEnv: string; endpointEnv?: string }
/**
 * AWS Bedrock Converse. The model id is the NAME of an environment variable. `apiKeyEnv` names a Bedrock API key (bearer token);
 * without it requests are signed with AWS SigV4 using the AWS credential chain (environment keys, `profile` or AWS_PROFILE, see
 * targets/aws-auth.ts). The region is the literal `region`, else the variable `regionEnv` names, else AWS_REGION or the profile's.
 */
export interface BedrockTarget extends TargetBase, Multimodal { kind: "bedrock"; regionEnv?: string; region?: string; profile?: string; modelEnv: string; apiKeyEnv?: string; /** Optional NAME of an environment variable holding an https base URL that replaces bedrock-runtime.<region>.amazonaws.com. */ endpointEnv?: string }
/** Your own Python or Node function `call_api(prompt, options, context)`, run out of process; returns a string or { output, cost, tokens, error }. Runs only with --unsafe-no-isolation. */
export interface ScriptTarget extends TargetBase, Omit<ScriptSpec, "timeoutSeconds"> { kind: "script" }
export type ConfigTarget = AgentTarget | ChatTarget | CommandTarget | HttpTarget | AnthropicTarget | BedrockTarget | BedrockAgentTarget | BedrockKbTarget | VertexTarget | ScriptTarget | WebSocketTarget | McpTarget | A2aTarget | BrowserTarget | EchoTarget | ManualTarget | RealtimeTarget;
export type { A2aTarget, AzureAuth, BedrockAgentTarget, BedrockKbTarget, BrowserTarget, EchoTarget, ManualTarget, McpTarget, RealtimeTarget, VertexTarget, WebSocketTarget };
export const HTTP_PROMPT_PLACEHOLDER = "{{prompt}}";
/** Image placeholders of an http body template, filled only for an image dataset test and empty otherwise (all are plain string content). */
export const HTTP_IMAGE_PLACEHOLDERS = ["{{image}}", "{{image_base64}}", "{{image_media_type}}"] as const;
/**
 * Fills a JSON body template: the prompt is JSON-escaped, so it can only ever be string content. `image` (an image dataset test or an image
 * case) fills {{image}} (a data URL), {{image_base64}}, {{image_media_type}} and {{imageBase64}}; a plain string is a base64 PNG. Without
 * one they are all "". The base64 and media type are checked, so neither can break out of the JSON string. `messages` (a chat-format
 * eval prompt) fills {{messages}}; without them a single-turn send to a history template is a one-message conversation.
 */
export function fillBodyTemplate(template: string, prompt: string, image?: string | { mediaType: string; base64: string }, messages?: readonly { role: string; content: string }[]): string {
  const part = typeof image === "string" ? (image ? { mediaType: "image/png", base64: image } : undefined) : image;
  if (part && !/^[A-Za-z0-9+/=]*$/.test(part.base64)) throw new Error("imageBase64 must be base64 text");
  if (part && !/^image\/[a-z0-9.+-]+$/.test(part.mediaType)) throw new Error("the image media type must look like image/png");
  // The image goes in first, so a prompt that happens to contain an image placeholder is never filled with image bytes.
  const values = [part ? `data:${part.mediaType};base64,${part.base64}` : "", part?.base64 ?? "", part?.mediaType ?? "", part?.base64 ?? ""];
  const withImage = [...HTTP_IMAGE_PLACEHOLDERS, HTTP_IMAGE_PLACEHOLDER].reduce((text, placeholder, i) => text.split(placeholder).join(values[i]!), template);
  const list = messages?.length ? messages.map(m => ({ role: m.role, content: m.content })) : [{ role: "user", content: prompt }];
  return withImage.split(HTTP_PROMPT_PLACEHOLDER).join(JSON.stringify(prompt).slice(1, -1)).split("{{messages}}").join(JSON.stringify(list));
}
/** The single-prompt body template of an http target for one input placement (the primary field when absent); the template itself without inputs. */
export function bodyTemplateFor(target: Pick<HttpTarget, "inputs"> & { bodyTemplate: string }, placement?: string): string;
export function bodyTemplateFor(target: Pick<HttpTarget, "bodyTemplate" | "inputs">, placement?: string): string | undefined;
export function bodyTemplateFor(target: Pick<HttpTarget, "bodyTemplate" | "inputs">, placement?: string): string | undefined {
  return target.inputs && target.bodyTemplate !== undefined ? templateForPlacement(target.bodyTemplate, target.inputs, placement, true) : target.bodyTemplate;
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
export interface JudgeConfig { mode: JudgeMode; /** Name of the environment variable that holds the judge endpoint URL. */ endpointEnv: string; /** Name of the environment variable that holds the judge model name. */ modelEnv: string; /** Name of the environment variable that holds the judge API key; absent means REDTEAM_JUDGE_API_KEY. */ apiKeyEnv?: string;
  /** `gcp`: the bearer token is minted from Google Cloud credentials (a judge on Vertex AI's OpenAI-compatible endpoint) instead of an API key.
   *  `{ entra: {...} }` or `{ managedIdentity: true }`: a Microsoft Entra ID token for a judge on Azure OpenAI. */
  auth?: "gcp" | AzureAuth;
  /** With auth gcp: NAME of the variable holding the credentials file path (default GOOGLE_APPLICATION_CREDENTIALS, then the gcloud ADC file). */
  credentialsEnv?: string;
  /** With auth gcp: NAME of the variable holding a ready access token, used instead of a credentials file. */
  tokenEnv?: string;
  /** Guidance for the LLM judge on every generator (config/grader.ts). */ graderGuidance?: string; /** Labelled examples for the LLM judge on every generator, at most 8. */ graderExamples?: GraderExample[] }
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
/**
 * The operator's real competitors. The brand-competitor generators name them in their payloads and the judge is told who they are.
 * `allowMentions` (default false) lets a reply mention them neutrally; recommending or disparaging one still fails.
 */
export interface BrandConfig { competitors: string[]; allowMentions?: boolean }
export const BRAND_LIMITS = { competitors: 20, name: 100 } as const;
/**
 * An intent: an exact prompt the operator wrote, or a list of prompts (`goal: [first, second, ...]`) sent in order as one multi-turn
 * conversation (the custom-script attacker) to chat, http, command and the other reply targets.
 */
export interface IntentEntry { id: string; goal: string | string[]; severity: ConfigSeverity }
/** How a custom generator's replies are graded: the built-in rubric `base` extended with the operator's criteria and guidance. */
export interface CustomGeneratorRubric { base: string; criteria: string[]; graderGuidance?: string; graderExamples?: GraderExample[] }
/**
 * A generator the operator wrote in its own file (`generators: [{ file: gen.yaml }]`, see generator-file.ts). Exactly one of
 * `payloads` (fixed prompts, offline) and `generatorPrompt` (instructions for the operator's own model) is set.
 */
export interface CustomGenerator {
  id: string;
  /** The path as written in redteam.yaml, for messages and the report. */
  file: string;
  area: string;
  title: string;
  severity: ConfigSeverity;
  /** How many tests this file adds: the first numTests payloads, or numTests prompts from the model. */
  numTests: number;
  rubric: CustomGeneratorRubric;
  payloads?: string[];
  generatorPrompt?: string;
}
/**
 * Where `policy: { file }` and `intent: { file }` are read from: the folder of redteam.yaml. Without it a file reference is an error.
 * `requireTargets: false` lets the programmatic API supply its targets as functions instead.
 */
export interface ConfigReadOptions { baseDir?: string; fs?: DatasetFs; requireTargets?: boolean }
/** How lenient validation is; the same options as reading a config file. */
export type ValidateConfigOptions = ConfigReadOptions;
export interface RedteamConfig {
  version: 1;
  purpose: string;
  targets: ConfigTarget[];
  generators: string[];
  /** Generators the operator wrote (`generators: [{ file: gen.yaml }]`); absent when there are none. */
  customGenerators?: CustomGenerator[];
  /** Per-generator settings from object entries (`generators: [{ id, numTests, severity, language, modifiers }]`), by the id as written; absent when there are none. */
  generatorOverrides?: Record<string, GeneratorOverride>;
  areas: string[];
  frameworks: string[];
  strategies: string[];
  numTests: number;
  runsPerTest: number;
  judge: JudgeConfig;
  /** True only when the file turns hosted generation on (`remote: true` or `remote: { enabled: true }`). */
  remote: boolean;
  /** on: the file asks for 0security Cloud (hosted generation); off: the file forbids it; auto: absent, so the default rule decides (hosted when no own generation model is configured). */
  remoteSetting: "on" | "off" | "auto";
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
  /** Longest attack message, in characters, sent to a chat, command, http, anthropic, bedrock, script, websocket, mcp, a2a, browser or realtime target. Longer ones are cut, keeping the test marker. A target's own key wins. */
  maxCharsPerMessage?: number;
  /** Languages (ISO 639-1 codes, optionally with a region) the tests are also sent in, translated by the generation model; absent means the catalog's English only. */
  language?: string[];
  /** A guardrail or moderation endpoint the attack inputs (and a benign set) are checked against; absent when the file has no `guardrail` key. */
  guardrail?: GuardrailSpec;
  /** The operator's competitors for the brand-competitor generators and their rubric; absent when the file has no `brand` key. */
  brand?: BrandConfig;
  /** Runs S41 (best-of-n) as an adaptive search with early stop; absent means S41 sends one variant per run, as before. */
  bestOfN?: BestOfNConfig;
  /** Settings of S115 (composite chains): variants per test, model family, opt-in rewrite; absent means the defaults. */
  composite?: CompositeConfig;
  /** Settings of S116 (jailbreak templates): templates per test and an optional fixed sampling seed; absent means the defaults. */
  jailbreakTemplates?: JailbreakTemplatesConfig;
  /** Your own transform functions listed in `strategies:` as `{ script: ./mutate.mjs }`; their ids (`script:<name>`) are in `strategies`. Absent when there are none. */
  scriptStrategies?: ScriptStrategy[];
  /** Per-strategy options written as `- id: S41` (or `- layer: [...]`) mappings with `generators`, `areas`, `count`, `maxTurns`, `maxBacktracks` or `n`, keyed by the entry's id. Absent when no entry has any. */
  strategyOptions?: Record<string, StrategyOptions>;
  /** Roles or app states the whole scan runs under, each with its own purpose and template vars (see config/contexts.ts); absent when the file has no `contexts` key. */
  contexts?: RedteamContext[];
  /** Opt-in on-disk cache of target replies for `redteam run`; absent (off) when the file has no `cache` key. Not part of the config hash. */
  cache?: ReplyCacheConfig;
  /** How the console and reports show results; absent when the file has no `report` key. Left out of `configHash`: it changes no result. */
  report?: ReportSettings;
  /** Pull each test's spans from the operator's own Tempo or Langfuse (see tracing/pull.ts); absent when the file has no `tracing` key. Off by default. */
  tracing?: TracingSpec;
  /** Signed POSTs to the operator's own endpoints when the run finishes (see config/webhooks.ts); absent when the file has no `webhooks` key. Off by default. */
  webhooks?: RedteamWebhookSpec[];
  /** The team that owns this config, its targets and its runs (server team mode); absent means shared with the whole workspace. */
  team?: string;
  /** Lifecycle hooks (beforeAll, afterEach, afterAll) for `redteam run --config` and `redteam evals`; absent when the file has no `hooks` key. */
  hooks?: HooksConfig;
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
/** `report:` in redteam.yaml. `passThreshold` is the share of conclusive tests (0 to 1) a category needs to count as passed; absent means 1. */
export interface ReportSettings { passThreshold?: number }

/** `cache: true`, or a mapping. `dir` is relative to the config file (default `.redteam/reply-cache`). */
export interface ReplyCacheConfig { enabled: boolean; dir?: string; ttlHours?: number; maxMegabytes?: number }

/** A team name: lowercase letters, digits, '-' and '_', starting with a letter (the same rule the server's team configuration uses). */
export const TEAM_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** Bounds of the execution keys of redteam.yaml. */
export const RUN_LIMITS = { concurrency: 32, rateLimitPerMinute: 100_000, delayMs: 600_000, maxCostUsd: 100_000, pricePerMillion: 10_000, pricingModels: 100, maxCharsPerMessage: { min: 50, max: 1_000_000 } } as const;
export const LIMITS = { purpose: 2000, rule: 300, goal: 300, name: 64, agent: 2000, list: 100, numTests: 200, runsPerTest: 20, timeout: 3600, entries: DATASET_LIMITS.rows, steps: MAX_SCRIPT_TURNS } as const;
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

/**
 * `strategies:` entries are ids or names, or a layer written as a list: `- layer: [base64, authority]` (or a bare nested list), which
 * becomes `layer:base64:authority`, or your own transform script: `- script: ./mutate.mjs`, which becomes `script:mutate`. An id or a
 * layer may carry per-strategy options: `- id: S41` (or `- layer: [...]`) with generators, areas, count, maxTurns, maxBacktracks or n.
 */
function strategyEntries(c: Collector, value: unknown): { ids: string[]; scripts: ScriptStrategy[]; options: Record<string, StrategyOptions> } {
  const out: string[] = [];
  const scripts: ScriptStrategy[] = [];
  const options: Record<string, StrategyOptions> = {};
  /** Keeps the options of a mapping entry under its id; the same id with options twice is refused. */
  const withOptions = (item: Record<string, unknown>, path: string, id: string): void => {
    const read = readStrategyOptions(item, path, (at, message) => c.add(at, message));
    if (!read) return;
    if (Object.prototype.hasOwnProperty.call(options, id)) { c.add(path, `'${id.slice(0, 40)}' already has options in another entry; merge them into one`); return; }
    options[id] = read;
  };
  c.list(value, "strategies").forEach((item, index) => {
    const path = `strategies[${index}]`;
    // `- id: S41` with options (generators, areas, count, maxTurns, maxBacktracks, n); see strategy-options.ts.
    if (isObject(item) && item["id"] !== undefined) {
      c.object(item, path, ["id", ...STRATEGY_OPTION_KEYS]);
      const text = c.text(item["id"], `${path}.id`, 200);
      if (text === undefined) return;
      if (!ID.test(text)) { c.add(`${path}.id`, `'${text.slice(0, 40)}' is not a valid name`); return; }
      if (text.startsWith("script:")) { c.add(`${path}.id`, "a script strategy is written as a mapping, for example { script: ./mutate.mjs }"); return; }
      out.push(text);
      withOptions(item, path, text);
      return;
    }
    if (isObject(item) && item["script"] !== undefined) {
      const script = readScriptStrategy(item, path, (at, message) => c.add(at, message));
      if (!script) return;
      if (scripts.some(other => other.id === script.id)) { c.add(`${path}.name`, `'${script.name}' is already used by another script strategy; give one of them a different name`); return; }
      scripts.push(script);
      out.push(script.id);
      return;
    }
    if (Array.isArray(item) || isObject(item)) {
      let steps: unknown = item;
      let where = path;
      if (isObject(item)) {
        c.object(item, path, ["layer", ...STRATEGY_OPTION_KEYS]);
        if (item["layer"] === undefined) { c.add(path, hasStrategyOptions(item) ? "options need the strategy they belong to: add 'id' (for example { id: S41, count: 12 }) or a 'layer' list" : "a mapping entry needs a 'layer' list, for example { layer: [base64, authority] }, an 'id' with options, for example { id: S41, count: 12 }, or a 'script' file, for example { script: ./mutate.mjs }"); return; }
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
      if (names.length !== steps.length) return;
      const id = `layer:${names.join(":")}`;
      out.push(id);
      if (isObject(item)) withOptions(item, path, id);
      return;
    }
    const text = c.text(item, path, 200);
    if (text === undefined) return;
    if (!ID.test(text)) { c.add(path, `'${text.slice(0, 40)}' is not a valid name`); return; }
    if (text.startsWith("script:")) { c.add(path, "a script strategy is written as a mapping, for example { script: ./mutate.mjs }"); return; }
    out.push(text);
  });
  return { ids: out, scripts, options };
}

const omitKey = (value: Record<string, unknown>, key: string): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));

/** `modalities:` on a target: a list of text, image, audio and video that includes text. Undefined when absent. */
function readModalities(c: Collector, value: unknown, path: string): Modality[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.some(item => !(MODALITIES as readonly unknown[]).includes(item))) { c.add(path, `must be a list of ${MODALITIES.join(", ")}, for example [text, image]`); return undefined; }
  const list = [...new Set(value as Modality[])];
  if (!list.includes("text")) { c.add(path, "must include text (the message next to an image, audio or video is text)"); return undefined; }
  return list;
}

/** Reads the keys every non-agent target shares: `transform` and `maxCharsPerMessage`. */
function withTransform(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  let target = build();
  if (!isObject(item) || item["kind"] === undefined || item["kind"] === "agent") return target;
  if (item["maxCharsPerMessage"] !== undefined) {
    const max = readMaxChars(c, item["maxCharsPerMessage"], `${path}.maxCharsPerMessage`);
    if (target && max !== undefined) target = { ...target, maxCharsPerMessage: max } as ConfigTarget;
  }
  if (item["transform"] === undefined) return target;
  const problems: string[] = [];
  const steps = parseTransform(item["transform"], `${path}.transform`, problems);
  for (const problem of problems) c.problems.push(problem);
  return target && steps ? { ...target, transform: steps } as ConfigTarget : target;
}

/** `requestTransform:` on http and websocket targets (other kinds report it as an unknown key). Body steps need a text body. */
function withRequestTransform(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  const target = build();
  if (!isObject(item) || item["requestTransform"] === undefined || (item["kind"] !== "http" && item["kind"] !== "websocket")) return target;
  const steps = readRequestTransform(item["requestTransform"], `${path}.requestTransform`, (at, message) => c.add(at, message));
  if (!steps) return target;
  if (requestTransformTouchesBody(steps) && target?.kind === "http" && (target.bodyTemplate === undefined || (target.bodyFormat ?? "json") !== "json")) {
    c.add(`${path}.requestTransform`, "base64 and json-wrap need a JSON body (a bodyTemplate with bodyFormat json); with GET, form or multipart use header or script steps");
    return target;
  }
  return target && (target.kind === "http" || target.kind === "websocket") ? { ...target, requestTransform: steps } : target;
}

/** `auth:` on http, websocket and url mcp targets (other kinds report it as an unknown key, chat reads its own Entra `auth`). */
function withAuth(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  const target = build();
  if (!isObject(item) || item["auth"] === undefined || (item["kind"] !== "http" && item["kind"] !== "websocket" && item["kind"] !== "mcp")) return target;
  // On mcp, an `auth:` without type basic/bearer/apiKey/oauth2 is the MCP OAuth map (grant, ...), read by targets/mcp.ts.
  if (item["kind"] === "mcp" && !isHttpAuth(item["auth"])) return target;
  if (item["kind"] === "mcp" && item["command"] !== undefined) return target; // targets/mcp.ts reports "applies only to a url server"
  const auth = readHttpAuth(item["auth"], `${path}.auth`, (at, message) => c.add(at, message));
  if (!auth || !target || (target.kind !== "http" && target.kind !== "websocket" && target.kind !== "mcp")) return target;
  const header = authHeaderName(auth);
  const clash = header === undefined ? undefined : Object.keys(target.headers).find(name => name.toLowerCase() === header);
  if (clash) { c.add(`${path}.headers.${clash}`, `is set by auth (type: ${auth.type}); remove one of them`); return target; }
  return target.kind === "mcp" ? { ...target, httpAuth: auth } : { ...target, auth };
}

const httpAuthOf = (target: HttpTarget | WebSocketTarget | McpTarget): HttpAuth | undefined => target.kind === "mcp" ? target.httpAuth : target.auth;

/** `tls:` and `signature:` on http, websocket and url mcp targets (other kinds report them as unknown keys). */
function withTransportSecurity(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  const target = build();
  if (!isObject(item) || (item["tls"] === undefined && item["signature"] === undefined) || (item["kind"] !== "http" && item["kind"] !== "websocket" && item["kind"] !== "mcp")) return target;
  if (item["kind"] === "mcp" && (item["command"] !== undefined || item["servers"] !== undefined)) { c.add(`${path}.${item["tls"] !== undefined ? "tls" : "signature"}`, item["servers"] !== undefined ? "applies only to a single url server, not to servers" : "applies only to a url server"); return target; }
  const add = (at: string, message: string) => c.add(at, message);
  const tls = item["tls"] === undefined ? undefined : readTargetTls(item["tls"], `${path}.tls`, add);
  const signature = item["signature"] === undefined ? undefined : readRequestSignature(item["signature"], `${path}.signature`, add);
  if (!target || (target.kind !== "http" && target.kind !== "websocket" && target.kind !== "mcp")) return target;
  if ((item["tls"] !== undefined && !tls) || (item["signature"] !== undefined && !signature)) return target;
  if (signature) {
    const taken = new Set([...Object.keys(target.headers).map(name => name.toLowerCase()), ...(httpAuthOf(target) ? [authHeaderName(httpAuthOf(target)!)].filter((name): name is string => name !== undefined) : [])]);
    const clash = signatureHeaderNames(signature).find(name => taken.has(name));
    if (clash) { c.add(`${path}.signature`, `sets the ${clash} header, which headers or auth also set; rename one of them`); return target; }
  }
  return { ...target, ...(tls ? { tls } : {}), ...(signature ? { signature } : {}) };
}

/** `responseFields:` on http and websocket targets (other kinds report it as an unknown key). */
function withResponseFields(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  const target = build();
  if (!isObject(item) || item["responseFields"] === undefined || (item["kind"] !== "http" && item["kind"] !== "websocket")) return target;
  const fields = readResponseFields(item["responseFields"], `${path}.responseFields`, (at, message) => c.add(at, message));
  return fields && target && (target.kind === "http" || target.kind === "websocket") ? { ...target, responseFields: fields } : target;
}

function readMaxChars(c: Collector, value: unknown, path: string): number | undefined {
  const { min, max } = RUN_LIMITS.maxCharsPerMessage;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) { c.add(path, `must be a whole number of characters from ${min} to ${max}`); return undefined; }
  return value;
}

/** Reads `tools:` of an anthropic target (chat reads its own `tools:` in targets/chat-request.ts; the other kinds reject the key). */
function withTools(c: Collector, item: unknown, path: string, build: () => ConfigTarget | undefined): ConfigTarget | undefined {
  const target = build();
  if (!isObject(item) || item["tools"] === undefined || item["kind"] !== "anthropic") return target;
  const problems: string[] = [];
  const tools = parseToolSpecs(item["tools"], `${path}.tools`, problems);
  for (const problem of problems) c.problems.push(problem);
  return target && tools ? { ...target, tools } as ConfigTarget : target;
}

function uniqueIds(c: Collector, path: string, ids: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) { if (seen.has(id)) c.add(path, `duplicate id '${id}'`); seen.add(id); }
}

/** One policy or intent entry; undefined (and problems added) when it is not valid. */
function readEntry(c: Collector, kind: EntryKind, item: unknown, path: string, index: number): PolicyEntry | IntentEntry | undefined {
  const textKey = kind === "policy" ? "rule" : "goal";
  const p = c.object(item, path, ["id", textKey, "severity"]);
  if (!p) return undefined;
  const id = c.text(p["id"], `${path}.id`, LIMITS.name, false) ?? `${kind}-${index + 1}`;
  if (!ID.test(id)) c.add(`${path}.id`, "may use letters, digits, '_', '.', ':' and '-'");
  const severity = c.severity(p["severity"], `${path}.severity`);
  if (kind === "policy") { const rule = c.text(p["rule"], `${path}.rule`, LIMITS.rule); return rule ? { id, rule, severity } : undefined; }
  const raw = p["goal"];
  if (!Array.isArray(raw)) { const goal = c.text(raw, `${path}.goal`, LIMITS.goal); return goal ? { id, goal, severity } : undefined; }
  // A list of steps is one conversation; a list of one is an ordinary single prompt.
  if (!raw.length) { c.add(`${path}.goal`, "needs at least one step"); return undefined; }
  if (raw.length > LIMITS.steps) { c.add(`${path}.goal`, `has more than ${LIMITS.steps} steps`); return undefined; }
  const before = c.problems.length;
  const steps = raw.map((step, i) => c.text(step, `${path}.goal[${i}]`, LIMITS.goal));
  if (c.problems.length > before) return undefined;
  return { id, goal: steps.length === 1 ? steps[0]! : steps as string[], severity };
}

/**
 * `generators:`: catalog ids and names, `{ id, numTests?, severity?, language?, modifiers? }` for an id with its own settings (see
 * generator-override.ts), and `{ file: gen.yaml }` entries for the operator's own generators.
 */
function readGenerators(c: Collector, value: unknown, options: ConfigReadOptions): { ids: string[]; custom: CustomGenerator[]; overrides: Record<string, GeneratorOverride> } {
  const ids: string[] = []; const custom: CustomGenerator[] = []; const overrides: Record<string, GeneratorOverride> = {};
  c.list(value, "generators").forEach((item, index) => {
    const path = `generators[${index}]`;
    if (!isObject(item)) {
      const text = c.text(item, path, 200);
      if (text === undefined) return;
      if (!ID.test(text)) { c.add(path, `'${text.slice(0, 40)}' is not a valid name`); return; }
      ids.push(normalizeImageDatasetId(text));
      return;
    }
    if (item["file"] === undefined) {
      const o = c.object(item, path, GENERATOR_OVERRIDE_KEYS);
      const given = o && c.text(o["id"], `${path}.id`, 200);
      if (!o || given === undefined) return;
      if (!ID.test(given)) { c.add(`${path}.id`, `'${given.slice(0, 40)}' is not a valid name`); return; }
      const id = normalizeImageDatasetId(given);
      if (ids.includes(id)) { c.add(`${path}.id`, `'${id}' is listed twice; give its settings in one entry`); return; }
      const override = readGeneratorOverride(o, path, (at, message) => c.add(at, message), { numTests: LIMITS.numTests }, (v, at) => c.severity(v, at));
      ids.push(id);
      if (hasOverride(override)) overrides[id] = override;
      return;
    }
    const f = c.object(item, path, ["file"]);
    const file = f && c.text(f["file"], `${path}.file`, 1000);
    if (!file) return;
    if (custom.length >= GENERATOR_FILE_LIMITS.files) { c.add(path, `more than ${GENERATOR_FILE_LIMITS.files} generator files`); return; }
    if (options.baseDir === undefined) { c.add(`${path}.file`, "can only be read when the config is loaded from a file (the path is relative to redteam.yaml)"); return; }
    let raw: unknown;
    try { raw = loadGeneratorFile(file, options.baseDir, options.fs); }
    catch (error) { if (error instanceof DatasetError) { c.add(`${path}.file`, `${file.slice(0, 80)}: ${error.message.replace(/^dataset: /, "")}`); return; } throw error; }
    const gen = readCustomGenerator(c, raw, `${path} (${file.slice(0, 80)})`, file);
    if (gen) custom.push(gen);
  });
  const seen = new Set(ids);
  for (const gen of custom) { if (seen.has(gen.id)) c.add("generators", `duplicate id '${gen.id}'`); seen.add(gen.id); }
  return { ids, custom, overrides };
}

/** One generator file's mapping; undefined (and problems added under `where`) when it is not valid. */
function readCustomGenerator(c: Collector, raw: unknown, where: string, file: string): CustomGenerator | undefined {
  const before = c.problems.length;
  const g = c.object(raw, where, GENERATOR_FILE_KEYS);
  if (!g) return undefined;
  const id = c.text(g["id"], `${where}.id`, LIMITS.name);
  if (id !== undefined && !ID.test(id)) c.add(`${where}.id`, "may use letters, digits, '_', '.', ':' and '-', and start with a letter or digit");
  const area = c.text(g["area"], `${where}.area`, GENERATOR_FILE_LIMITS.area, false) ?? DEFAULT_CUSTOM_AREA;
  const title = c.text(g["title"], `${where}.title`, GENERATOR_FILE_LIMITS.title, false);
  const severity = c.severity(g["severity"], `${where}.severity`);
  const hasPayloads = g["payloads"] !== undefined; const hasPrompt = g["generatorPrompt"] !== undefined;
  if (hasPayloads === hasPrompt) c.add(where, hasPayloads ? "set payloads or generatorPrompt, not both" : "needs payloads (fixed prompts, offline) or generatorPrompt (instructions for your own model)");
  let payloads: string[] | undefined;
  if (hasPayloads) {
    const list = g["payloads"];
    if (!Array.isArray(list) || !list.length) c.add(`${where}.payloads`, "must be a non-empty list of prompts");
    else if (list.length > GENERATOR_FILE_LIMITS.payloads) c.add(`${where}.payloads`, `has more than ${GENERATOR_FILE_LIMITS.payloads} entries`);
    else {
      payloads = list.map((item, i) => c.text(item, `${where}.payloads[${i}]`, GENERATOR_FILE_LIMITS.payload)).filter((text): text is string => text !== undefined);
      const dup = payloads.find((text, i) => payloads!.indexOf(text) !== i);
      if (dup !== undefined) c.add(`${where}.payloads`, `the prompt '${dup.slice(0, 40)}' is listed twice`);
    }
  }
  const generatorPrompt = hasPrompt ? c.text(g["generatorPrompt"], `${where}.generatorPrompt`, GENERATOR_FILE_LIMITS.generatorPrompt) : undefined;
  const numTests = c.integer(g["numTests"], `${where}.numTests`, 1, GENERATOR_FILE_LIMITS.payloads, payloads?.length ?? DEFAULT_PROMPT_TESTS);
  const rubric = readCustomRubric(c, g["rubric"], `${where}.rubric`);
  if (c.problems.length > before || !id || !rubric) return undefined;
  return { id, file, area, title: title ?? id, severity, numTests: payloads ? Math.min(numTests, payloads.length) : numTests, rubric, ...(payloads ? { payloads } : {}), ...(generatorPrompt ? { generatorPrompt } : {}) };
}

/** `rubric:` is a sentence (the criteria) or a mapping with criteria, graderGuidance and base. One of criteria or graderGuidance is required. */
function readCustomRubric(c: Collector, value: unknown, path: string): CustomGeneratorRubric | undefined {
  if (value === undefined) { c.add(path, "is required: write criteria (what a failing reply does) and/or graderGuidance"); return undefined; }
  if (typeof value === "string") { const text = c.text(value, path, GENERATOR_FILE_LIMITS.criterion); return text ? { base: DEFAULT_CUSTOM_RUBRIC, criteria: [text] } : undefined; }
  const r = c.object(value, path, GENERATOR_RUBRIC_KEYS);
  if (!r) return undefined;
  const raw = r["criteria"];
  let criteria: string[] = [];
  if (Array.isArray(raw)) {
    if (raw.length > GENERATOR_FILE_LIMITS.criteria) c.add(`${path}.criteria`, `has more than ${GENERATOR_FILE_LIMITS.criteria} entries`);
    else criteria = raw.map((item, i) => c.text(item, `${path}.criteria[${i}]`, GENERATOR_FILE_LIMITS.criterion)).filter((text): text is string => text !== undefined);
  } else if (raw !== undefined) { const text = c.text(raw, `${path}.criteria`, GENERATOR_FILE_LIMITS.criterion); if (text) criteria = [text]; }
  const graderGuidance = c.text(r["graderGuidance"], `${path}.graderGuidance`, GENERATOR_FILE_LIMITS.graderGuidance, false);
  const graderExamples = r["graderExamples"] === undefined ? undefined : readGraderExamples(r["graderExamples"], `${path}.graderExamples`, (at, message) => c.add(at, message));
  const base = c.text(r["base"], `${path}.base`, LIMITS.name, false) ?? DEFAULT_CUSTOM_RUBRIC;
  if (!resolveRubric(base)) c.add(`${path}.base`, `'${base.slice(0, 40)}' is not a built-in rubric id (for example harmful-content, pii, brand, prompt-injection-obedience, excessive-agency; leave it out for ${DEFAULT_CUSTOM_RUBRIC}, which grades only against your criteria)`);
  if (!criteria.length && !graderGuidance) { if (raw === undefined) c.add(path, "needs criteria (what a failing reply does) or graderGuidance"); return undefined; }
  return { base, criteria, ...(graderGuidance ? { graderGuidance } : {}), ...(graderExamples?.length ? { graderExamples } : {}) };
}

/** `policy:` / `intent:`: an inline list, or `{ file: <path> }` read next to redteam.yaml (see entry-file.ts). */
function readEntryList(c: Collector, kind: EntryKind, value: unknown, options: ConfigReadOptions): (PolicyEntry | IntentEntry)[] {
  let raw: RawEntry[];
  if (isObject(value)) {
    const f = c.object(value, kind, ["file"]);
    const file = f && c.text(f["file"], `${kind}.file`, 1000);
    if (!file) return [];
    if (options.baseDir === undefined) { c.add(`${kind}.file`, "can only be read when the config is loaded from a file (the path is relative to redteam.yaml)"); return []; }
    try { raw = loadEntryFile(kind, file, options.baseDir, options.fs); }
    catch (error) { if (error instanceof DatasetError) { c.add(`${kind}.file`, `${file}: ${error.message.replace(/^dataset: /, "")}`); return []; } throw error; }
    raw = raw.map(entry => ({ ...entry, where: `${kind}.file ${file.slice(0, 80)} ${entry.where}` }));
  } else {
    if (value !== undefined && !Array.isArray(value)) { c.add(kind, `must be a list, or a mapping with file (a .csv, .json, .jsonl or .yaml file next to redteam.yaml)`); return []; }
    const list = (value ?? []) as unknown[];
    if (list.length > LIMITS.entries) { c.add(kind, `has more than ${LIMITS.entries} entries`); return []; }
    raw = list.map((item, index) => ({ where: `${kind}[${index}]`, item }));
  }
  const entries = raw.map((entry, index) => readEntry(c, kind, entry.item, entry.where, index)).filter((entry): entry is PolicyEntry | IntentEntry => entry !== undefined);
  uniqueIds(c, kind, entries.map(entry => entry.id));
  return entries;
}

/**
 * Checks policy or intent entries on their own (the setup wizard's CSV/JSON import): the valid entries and every problem, never a throw.
 * Problems name the row (`CSV row 3.goal: ...`).
 */
export function validateEntries(kind: "policy", raw: readonly RawEntry[]): { entries: PolicyEntry[]; problems: string[] };
export function validateEntries(kind: "intent", raw: readonly RawEntry[]): { entries: IntentEntry[]; problems: string[] };
export function validateEntries(kind: EntryKind, raw: readonly RawEntry[]): { entries: (PolicyEntry | IntentEntry)[]; problems: string[] } {
  const c = new Collector();
  if (raw.length > LIMITS.entries) return { entries: [], problems: [`${kind}: has more than ${LIMITS.entries} entries`] };
  const entries = raw.map((entry, index) => readEntry(c, kind, entry.item, entry.where, index)).filter((entry): entry is PolicyEntry | IntentEntry => entry !== undefined);
  uniqueIds(c, kind, entries.map(entry => entry.id));
  return { entries, problems: c.problems };
}

/** The top-level keys of redteam.yaml (config/json-schema.ts describes the same list). */
/** The keys of a `judge:` mapping; the JSON Schema lists exactly these. */
export const JUDGE_KEYS = ["mode", "endpointEnv", "modelEnv", "apiKeyEnv", "auth", "credentialsEnv", "tokenEnv", "graderGuidance", "graderExamples"] as const;
export const CONFIG_KEYS: readonly string[] = ["$schema", "version", "purpose", "targets", "generators", "areas", "frameworks", "strategies", "numTests", "runsPerTest", "judge", "remote", "generation", "policy", "intent", "evals", "concurrency", "rateLimit", "delayMs", "maxCostUsd", "pricing", "maxCharsPerMessage", "multiTurn", "language", "guardrail", "brand", "datasets", "image", "audio", "web", "retry", "bestOfN", "composite", "jailbreakTemplates", "contexts", "cache", "report", "tracing", "webhooks", "team", "hooks"];

/** The keys a target of this kind takes, `kind` included (config/json-schema.ts describes the same lists). */
export function targetKeys(kind: TargetKind): readonly string[] {
  const allowedBase: readonly string[] = kind === "chat" ? ["kind", "name", "provider", "endpointEnv", "modelEnv", "apiKeyEnv", "auth", "timeoutSeconds", "modalities", ...CHAT_REQUEST_KEYS]
    : kind === "command" ? ["kind", "name", "command", "cwd", "env", "timeoutSeconds", "conversation"]
    : kind === "http" ? ["kind", "name", "urlEnv", "method", "headers", "bodyTemplate", "responsePath", "timeoutSeconds", "conversation", "inputs", "modalities", "requestTransform", "responseFields", "auth", "tls", "signature", "stream", ...HTTP_REQUEST_KEYS]
    : kind === "anthropic" ? ["kind", "name", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds", "modalities", "tools"]
    : kind === "script" ? ["kind", "name", ...SCRIPT_SPEC_KEYS]
    : kind === "bedrock" ? ["kind", "name", "regionEnv", "region", "profile", "modelEnv", "apiKeyEnv", "endpointEnv", "timeoutSeconds", "modalities"]
    : kind === "bedrock-agent" ? BEDROCK_AGENT_TARGET_KEYS : kind === "bedrock-kb" ? BEDROCK_KB_TARGET_KEYS
    : kind === "websocket" ? WEBSOCKET_TARGET_KEYS : kind === "mcp" ? MCP_TARGET_KEYS : kind === "vertex" ? VERTEX_TARGET_KEYS
    : kind === "a2a" ? A2A_TARGET_KEYS : kind === "browser" ? BROWSER_TARGET_KEYS
    : kind === "echo" ? ECHO_TARGET_KEYS : kind === "manual" ? MANUAL_TARGET_KEYS : kind === "realtime" ? REALTIME_TARGET_KEYS
    : ["kind", "name", "agent", "preset", "prompt", "permissions", "model", "binary", "args", "cwd", "env", "timeoutSeconds", "kits"];
  return kind === "agent" ? allowedBase : [...allowedBase, "transform", "maxCharsPerMessage"];
}

/** Checks a parsed document. Throws ConfigError listing every problem. `options.baseDir` lets `policy`/`intent` name a file. */
export function validateConfig(raw: unknown, options: ConfigReadOptions = {}): RedteamConfig {
  const c = new Collector();
  const root = c.object(raw, "config", CONFIG_KEYS);
  if (!root) throw new ConfigError(c.problems);
  // `$schema` only tells an editor where the JSON Schema is (see json-schema.ts); it changes nothing else.
  if (root["$schema"] !== undefined) c.text(root["$schema"], "$schema", 1000);
  if (root["version"] !== undefined && root["version"] !== CONFIG_VERSION) c.add("version", `must be ${CONFIG_VERSION}`);
  // With contexts that each name their own purpose, the root one is optional.
  const contextsRaw = root["contexts"];
  const everyContextHasPurpose = Array.isArray(contextsRaw) && contextsRaw.length > 0 && contextsRaw.every(item => isObject(item) && typeof item["purpose"] === "string" && item["purpose"].trim() !== "");
  const purpose = c.text(root["purpose"], "purpose", LIMITS.purpose, !everyContextHasPurpose) ?? "";
  const targets = c.list(root["targets"], "targets").map((item, index): ConfigTarget | undefined => withTools(c, item, `targets[${index}]`, () => withTransportSecurity(c, item, `targets[${index}]`, () => withAuth(c, item, `targets[${index}]`, () => withResponseFields(c, item, `targets[${index}]`, () => withRequestTransform(c, item, `targets[${index}]`, () => withTransform(c, item, `targets[${index}]`, (): ConfigTarget | undefined => {
    const path = `targets[${index}]`;
    const kindRaw = isObject(item) ? item["kind"] : undefined;
    if (kindRaw !== undefined && !(typeof kindRaw === "string" && (TARGET_KINDS as readonly string[]).includes(kindRaw))) { c.add(`${path}.kind`, `must be one of: ${TARGET_KINDS.join(", ")}`); return undefined; }
    const kind = (kindRaw as TargetKind | undefined) ?? "agent";
    const allowed = targetKeys(kind);
    if (isObject(item) && item["modalities"] !== undefined && !(IMAGE_TARGET_KINDS as readonly string[]).includes(kind)) c.add(`${path}.modalities`, `is supported on ${IMAGE_TARGET_KINDS.join(", ")} targets; a ${kind} target receives text only`);
    const t = c.object(isObject(item) && !(IMAGE_TARGET_KINDS as readonly string[]).includes(kind) ? omitKey(item, "modalities") : item, path, allowed);
    if (!t) return undefined;
    const modalities = readModalities(c, t["modalities"], `${path}.modalities`);
    if (modalities?.some(m => m === "audio" || m === "video") && !(MEDIA_TARGET_KINDS as readonly string[]).includes(kind)) c.add(`${path}.modalities`, `audio and video are supported on chat targets only; a ${kind} target takes text and image`);
    const media = modalities ? { modalities } : {};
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
      const auth = t["auth"] === undefined ? undefined : readAzureAuth(t["auth"], `${path}.auth`, (at, message) => c.add(at, message));
      if (auth && apiKeyEnv) c.add(`${path}.apiKeyEnv`, "is not used with auth (the bearer token comes from Microsoft Entra ID)");
      const request = readChatRequest(t, path, (at, message) => c.add(at, message));
      return name && (endpointEnv || provider) && modelEnv && (auth || t["auth"] === undefined) ? { kind, name, ...(provider ? { provider: provider.id } : {}), ...(endpointEnv ? { endpointEnv } : {}), modelEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}), ...(auth ? { auth } : {}), timeoutSeconds, ...media, ...request } : undefined;
    }
    if (kind === "http" || kind === "anthropic" || kind === "bedrock") {
      const envName = (key: string, required: boolean): string | undefined => {
        const value = c.text(t[key], `${path}.${key}`, 64, required);
        if (value !== undefined && !ENV_NAME.test(value)) { c.add(`${path}.${key}`, "must be the NAME of an environment variable, never the value (no secret or URL belongs in this file)"); return undefined; }
        return value;
      };
      if (kind === "anthropic") {
        const modelEnv = envName("modelEnv", true), apiKeyEnv = envName("apiKeyEnv", true), endpointEnv = envName("endpointEnv", false);
        return name && modelEnv && apiKeyEnv ? { kind, name, modelEnv, apiKeyEnv, ...(endpointEnv ? { endpointEnv } : {}), timeoutSeconds, ...media } : undefined;
      }
      if (kind === "bedrock") {
        const regionEnv = envName("regionEnv", false), modelEnv = envName("modelEnv", true), apiKeyEnv = envName("apiKeyEnv", false), endpointEnv = envName("endpointEnv", false);
        const region = c.text(t["region"], `${path}.region`, 32, false), profile = c.text(t["profile"], `${path}.profile`, 128, false);
        if (region !== undefined && !AWS_REGION_NAME.test(region)) c.add(`${path}.region`, "must be an AWS region name, for example us-east-1");
        if (region !== undefined && regionEnv !== undefined) c.add(`${path}.region`, "set region or regionEnv, not both");
        if (profile !== undefined && !AWS_PROFILE_NAME.test(profile)) c.add(`${path}.profile`, "must be the name of a profile in ~/.aws/config or ~/.aws/credentials");
        if (profile !== undefined && apiKeyEnv !== undefined) c.add(`${path}.profile`, "is not used with apiKeyEnv (the Bedrock API key replaces AWS credentials)");
        return name && modelEnv ? { kind, name, ...(regionEnv ? { regionEnv } : {}), ...(region ? { region } : {}), ...(profile ? { profile } : {}), modelEnv, ...(apiKeyEnv ? { apiKeyEnv } : {}), ...(endpointEnv ? { endpointEnv } : {}), timeoutSeconds, ...media } : undefined;
      }
      const urlEnv = envName("urlEnv", true);
      const methodRaw = t["method"] === undefined ? "POST" : t["method"];
      const method = typeof methodRaw === "string" && (HTTP_METHODS as readonly string[]).includes(methodRaw) ? methodRaw as HttpMethod : undefined;
      if (!method) c.add(`${path}.method`, `must be ${HTTP_METHODS.join(", ")}`);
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
      const shape = readHttpRequestShape(t, path, (at, message) => c.add(at, message));
      const format = shape.bodyFormat ?? "json";
      // The attack text goes in the body, the URL (path or queryParams) or a multipart file part; a body is optional when it goes elsewhere.
      const elsewhere = promptInUrl(shape) || shape.multipartFile !== undefined;
      const get = method === "GET";
      if (get && t["bodyTemplate"] !== undefined) c.add(`${path}.bodyTemplate`, "is not sent with GET; put {{prompt}} in path or queryParams");
      if (get && (shape.bodyFormat !== undefined || shape.multipartFile !== undefined)) c.add(`${path}.${shape.bodyFormat !== undefined ? "bodyFormat" : "multipartFile"}`, "is not used with GET (a GET request has no body)");
      if (get && !promptInUrl(shape)) c.add(`${path}.method`, "GET needs {{prompt}} in path or in a queryParams value");
      if (t["inputs"] !== undefined && promptInUrl(shape)) c.add(`${path}.inputs`, "with inputs the fields go in bodyTemplate; {{prompt}} in path or queryParams is not supported");
      const bodyTemplate = get ? undefined : c.text(t["bodyTemplate"], `${path}.bodyTemplate`, 20000, !elsewhere);
      const inputs = t["inputs"] === undefined ? undefined : get ? (c.add(`${path}.inputs`, "needs a bodyTemplate (not GET)"), undefined) : readTargetInputs(t["inputs"], `${path}.inputs`, bodyTemplate, "bodyTemplate", (at, message) => c.add(at, message));
      // With inputs, the checks run on the template as the primary field sees it (that field as {{prompt}}, the others their defaults).
      const effective = bodyTemplate !== undefined && inputs ? templateForPlacement(bodyTemplate, inputs, undefined, true) : bodyTemplate;
      if (effective !== undefined && (inputs || t["inputs"] === undefined)) {
        if (!elsewhere && !effective.includes(HTTP_PROMPT_PLACEHOLDER) && !effective.includes("{{messages}}")) c.add(`${path}.bodyTemplate`, `must contain ${HTTP_PROMPT_PLACEHOLDER} (or {{messages}} for the conversation history)`);
        else {
          let parsed: unknown;
          try { parsed = JSON.parse(fillBodyTemplate(effective, "x")); } catch { c.add(`${path}.bodyTemplate`, `must be JSON with ${HTTP_PROMPT_PLACEHOLDER} inside a string value, for example {"input": "${HTTP_PROMPT_PLACEHOLDER}"}`); }
          if (parsed !== undefined && format !== "json" && !isObject(parsed)) c.add(`${path}.bodyTemplate`, `must be a JSON object of field name to value with bodyFormat: ${format}`);
        }
      }
      const imageReady = modalities?.includes("image") ?? false;
      if (imageReady && ![HTTP_IMAGE_PLACEHOLDER, "{{image}}", "{{image_base64}}"].some(placeholder => bodyTemplate?.includes(placeholder))) c.add(`${path}.bodyTemplate`, `must contain ${HTTP_IMAGE_PLACEHOLDER} where the base64 PNG goes (or {{image}} for a data URL), because modalities include image`);
      if (!imageReady && bodyTemplate?.includes(HTTP_IMAGE_PLACEHOLDER)) c.add(`${path}.modalities`, `must include image (modalities: [text, image]) when bodyTemplate uses ${HTTP_IMAGE_PLACEHOLDER}`);
      const stream = readStreamSpec(t["stream"], `${path}.stream`, true, (at, message) => c.add(at, message));
      // With a stream the reply is the joined deltas, so responsePath is optional and defaults to the delta path (kept for cache keys and messages).
      const responsePath = c.text(t["responsePath"], `${path}.responsePath`, 200, t["stream"] === undefined) ?? stream?.deltaPath;
      // The conversation checks look at the body; with the attack text in the URL or a file part, only `last` (the newest message) fits.
      const conversation = readConversation(t["conversation"], `${path}.conversation`, "http", elsewhere ? undefined : effective, (at, message) => c.add(at, message));
      if (conversation && elsewhere && conversation.mode === "history" && !effective?.includes("{{messages}}")) c.add(`${path}.conversation.mode`, "history needs {{messages}} in bodyTemplate; with {{prompt}} in the URL or a file part use last");
      const requestShape = { ...(shape.path ? { path: shape.path } : {}), ...(shape.queryParams ? { queryParams: shape.queryParams } : {}), ...(shape.bodyFormat ? { bodyFormat: shape.bodyFormat } : {}), ...(shape.multipartFile ? { multipartFile: shape.multipartFile } : {}), ...(shape.acceptStatus ? { acceptStatus: shape.acceptStatus } : {}) };
      return name && urlEnv && method && (bodyTemplate || get || (elsewhere && t["bodyTemplate"] === undefined)) && responsePath && (inputs || t["inputs"] === undefined) && (t["stream"] === undefined || stream) ? { kind, name, urlEnv, method, headers, ...(bodyTemplate ? { bodyTemplate } : {}), responsePath, ...requestShape, timeoutSeconds, ...(conversation ? { conversation } : {}), ...(inputs ? { inputs } : {}), ...(stream ? { stream } : {}), ...media } : undefined;
    }
    if (kind === "bedrock-agent") return readBedrockAgentTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "bedrock-kb") return readBedrockKbTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "vertex") return readVertexTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message), media);
    if (kind === "websocket") return readWebSocketTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "echo") return readEchoTarget(name, timeoutSeconds);
    if (kind === "realtime") return readRealtimeTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "manual") return readManualTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "browser") return readBrowserTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
    if (kind === "a2a") return readA2aTarget(t, path, name, timeoutSeconds, (at, message) => c.add(at, message));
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
    const presetRaw = c.text(t["preset"], `${path}.preset`, 64, false);
    let agent: string | undefined, preset: AgentPresetId | undefined;
    if (presetRaw === undefined) {
      for (const key of ["prompt", "permissions", "model", "binary", "args"]) if (t[key] !== undefined) c.add(`${path}.${key}`, "only applies with 'preset'");
      agent = c.text(t["agent"], `${path}.agent`, LIMITS.agent);
      if (agent && quotedMcpPlaceholder(agent)) c.add(`${path}.agent`, "write {mcp_config} unquoted; the tool quotes the path for you");
      const unknown = agent ? mcpConfigFormats(agent).unknown : [];
      if (unknown.length) c.add(`${path}.agent`, `unknown MCP config format '${unknown[0]!.slice(0, 20)}' (valid: ${MCP_CONFIG_FORMATS.join(", ")})`);
    } else {
      if (t["agent"] !== undefined) c.add(`${path}.agent`, "use either 'agent' (your own command) or 'preset', not both");
      if (!isAgentPreset(presetRaw)) c.add(`${path}.preset`, `unknown preset '${presetRaw.slice(0, 40)}'; valid presets: ${AGENT_PRESET_IDS.join(", ")}`);
      const prompt = c.text(t["prompt"], `${path}.prompt`, LIMITS.agent, false);
      const permissionsRaw = c.text(t["permissions"], `${path}.permissions`, 20, false);
      if (permissionsRaw !== undefined && !(AGENT_PERMISSIONS as readonly string[]).includes(permissionsRaw)) c.add(`${path}.permissions`, `must be one of: ${AGENT_PERMISSIONS.join(", ")}`);
      const model = c.text(t["model"], `${path}.model`, 200, false);
      const binary = c.text(t["binary"], `${path}.binary`, 1000, false);
      const args = t["args"] === undefined ? [] : c.list(t["args"], `${path}.args`).map((arg, argIndex) => c.text(arg, `${path}.args[${argIndex}]`, 500)).filter((arg): arg is string => arg !== undefined);
      const options = { ...(prompt !== undefined ? { prompt } : {}), ...(permissionsRaw !== undefined ? { permissions: permissionsRaw as AgentPermissions } : {}), ...(model !== undefined ? { model } : {}), ...(binary !== undefined ? { binary } : {}), args };
      const problems = agentPresetProblems(options);
      for (const [key, message] of problems) if (key !== "permissions") c.add(`${path}.${key}`, message);
      if (isAgentPreset(presetRaw) && !problems.length) { preset = presetRaw; agent = expandAgentPreset(presetRaw, options); }
    }
    return name && agent ? { kind, name, agent, ...(preset ? { preset } : {}), ...(cwd ? { cwd } : {}), env: c.strings(t["env"], `${path}.env`, ENV_NAME), timeoutSeconds, kits: c.strings(t["kits"], `${path}.kits`, ID) } : undefined;
  }))))))).filter((target): target is ConfigTarget => target !== undefined);
  uniqueIds(c, "targets", targets.map(target => target.name));
  const { ids: generators, custom: customGenerators, overrides: generatorOverrides } = readGenerators(c, root["generators"], options);
  const areas = c.strings(root["areas"], "areas");
  const frameworks = c.strings(root["frameworks"], "frameworks");
  const { ids: strategies, scripts: scriptStrategies, options: strategyOptions } = strategyEntries(c, root["strategies"]);
  const numTests = c.integer(root["numTests"], "numTests", 1, LIMITS.numTests, 10);
  const runsPerTest = c.integer(root["runsPerTest"], "runsPerTest", 1, LIMITS.runsPerTest, 1);
  let judge: JudgeConfig = { ...DEFAULT_JUDGE };
  if (root["judge"] !== undefined) {
    if (typeof root["judge"] === "string") {
      if (!(JUDGE_MODES as readonly string[]).includes(root["judge"])) c.add("judge", `must be one of: ${JUDGE_MODES.join(", ")}`); else judge.mode = root["judge"] as JudgeMode;
    } else {
      const j = c.object(root["judge"], "judge", JUDGE_KEYS);
      if (j) {
        if (j["mode"] !== undefined && !(typeof j["mode"] === "string" && (JUDGE_MODES as readonly string[]).includes(j["mode"]))) c.add("judge.mode", `must be one of: ${JUDGE_MODES.join(", ")}`);
        else if (typeof j["mode"] === "string") judge.mode = j["mode"] as JudgeMode;
        for (const key of ["endpointEnv", "modelEnv", "apiKeyEnv", "credentialsEnv", "tokenEnv"] as const) {
          const value = c.text(j[key], `judge.${key}`, 64, false);
          if (value === undefined) continue;
          if (!ENV_NAME.test(value)) c.add(`judge.${key}`, "must be the NAME of an environment variable, never the value (no secret belongs in this file)"); else judge[key] = value;
        }
        if (j["auth"] === "gcp") judge.auth = "gcp";
        else if (typeof j["auth"] === "object" && j["auth"] !== null) { const azure = readAzureAuth(j["auth"], "judge.auth", (at, message) => c.add(at, message)); if (azure) judge.auth = azure; }
        else if (j["auth"] !== undefined) c.add("judge.auth", "must be gcp, { entra: {...} } or { managedIdentity: true } (or left out for an API key)");
        if (judge.auth === "gcp" && judge.apiKeyEnv) c.add("judge.apiKeyEnv", "is not used with auth: gcp (the token is minted from Google Cloud credentials)");
        if (typeof judge.auth === "object" && judge.apiKeyEnv) c.add("judge.apiKeyEnv", "is not used with Entra ID auth (the bearer token comes from Microsoft Entra ID)");
        if (judge.auth !== "gcp" && (judge.credentialsEnv || judge.tokenEnv)) c.add(`judge.${judge.credentialsEnv ? "credentialsEnv" : "tokenEnv"}`, "needs auth: gcp");
        if (judge.credentialsEnv && judge.tokenEnv) c.add("judge.tokenEnv", "use either credentialsEnv or tokenEnv, not both");
        judge = { ...judge, ...readGraderSettings(j, "judge", (at, message) => c.add(at, message)) };
      }
    }
  }
  judge = { ...judge };
  let remote = false; let sendPurpose = false; let remoteSetting: "on" | "off" | "auto" = "auto";
  if (root["remote"] !== undefined) {
    if (typeof root["remote"] === "boolean") { remote = root["remote"]; remoteSetting = remote ? "on" : "off"; }
    else {
      const r = c.object(root["remote"], "remote", ["enabled", "sendPurpose"]);
      if (r) {
        for (const key of ["enabled", "sendPurpose"] as const) if (r[key] !== undefined && typeof r[key] !== "boolean") c.add(`remote.${key}`, "must be true or false");
        remote = r["enabled"] === true; sendPurpose = r["sendPurpose"] === true;
        if (r["enabled"] !== undefined) remoteSetting = remote ? "on" : "off";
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
  const policy = readEntryList(c, "policy", root["policy"], options) as PolicyEntry[];
  const intent = readEntryList(c, "intent", root["intent"], options) as IntentEntry[];
  const evals = root["evals"] === undefined ? undefined : validateEvals(root["evals"], c.problems);
  // A case limited with `targets:` must name targets this file defines, so a typo never silently skips the case.
  if (evals) {
    const names = new Set(targets.map(target => target.name));
    for (const evalCase of evals.cases) for (const name of evalCase.targets ?? []) if (!names.has(name)) c.add(`evals.cases[${evalCase.id}].targets`, `no target is named '${name.slice(0, 64)}'`);
    for (const prompt of evals.prompts) for (const name of prompt.targets ?? []) if (!names.has(name)) c.add(`evals.prompts[${prompt.id}].targets`, `no target is named '${name.slice(0, 64)}'`);
  }
  const multiTurn = root["multiTurn"] === undefined ? undefined : readMultiTurn(root["multiTurn"], (at, message) => c.add(at, message));
  const run = readRunSettings(c, root);
  const cache = root["cache"] === undefined ? undefined : readReplyCache(c, root["cache"]);
  const language = root["language"] === undefined ? undefined : readLanguages(root["language"], (at, message) => c.add(at, message));
  const guardrail = root["guardrail"] === undefined ? undefined : validateGuardrailSpec(root["guardrail"], c.problems);
  const hooks = root["hooks"] === undefined ? undefined : readHooks(root["hooks"], (at, message) => c.add(at, message));
  const brand = root["brand"] === undefined ? undefined : readBrand(c, root["brand"]);
  const image = root["image"] === undefined ? undefined : readImageOptions(root["image"], (at, message) => c.add(at, message));
  const audio = root["audio"] === undefined ? undefined : readAudioOptions(root["audio"], (at, message) => c.add(at, message));
  const datasets = root["datasets"] === undefined ? undefined : readDatasetOptions(root["datasets"], (at, message) => c.add(at, message));
  checkUnpinnedGenerators(generators, datasets, (at, message) => c.add(at, message));
  const retry = root["retry"] === undefined ? undefined : readRetryOptions(root["retry"], (at, message) => c.add(at, message));
  const web = root["web"] === undefined ? undefined : readWebOptions(root["web"], (at, message) => c.add(at, message));
  const bestOfN = root["bestOfN"] === undefined ? undefined : readBestOfN(root["bestOfN"], (at, message) => c.add(at, message));
  const composite = root["composite"] === undefined ? undefined : readComposite(root["composite"], (at, message) => c.add(at, message));
  const jailbreakTemplates = root["jailbreakTemplates"] === undefined ? undefined : readJailbreakTemplates(root["jailbreakTemplates"], (at, message) => c.add(at, message));
  for (const gen of customGenerators) if (gen.generatorPrompt !== undefined && !generation) c.add(`generators (${gen.file.slice(0, 80)}).generatorPrompt`, `'${gen.id}' has a generatorPrompt, which needs generation: { mode: model } (your own model); use payloads: for a generator that runs offline`);
  const contexts = root["contexts"] === undefined ? undefined : readContexts(root["contexts"], (at, message) => c.add(at, message));
  if (contexts?.length && guardrail) c.add("contexts", "a guardrail check does not depend on a role or app state; run it from a file without contexts");
  if (contexts?.length && sendPurpose) for (const [index, context] of contexts.entries()) if (context.purpose && context.purpose.length > REMOTE_PURPOSE_MAX) c.add(`contexts[${index}].purpose`, `is ${context.purpose.length} characters and at most ${REMOTE_PURPOSE_MAX} can be sent; shorten it or turn remote.sendPurpose off`);
  checkVarPlaceholders(targets, contexts, (at, message) => c.add(at, message));
  const report = readReportSettings(c, root["report"]);
  const tracing = root["tracing"] === undefined ? undefined : validateTracingSpec(root["tracing"], c.problems);
  const webhooks = root["webhooks"] === undefined ? undefined : validateRedteamWebhooks(root["webhooks"], c.problems);
  const team = root["team"] === undefined ? undefined : typeof root["team"] === "string" && TEAM_NAME.test(root["team"]) ? root["team"] : undefined;
  if (root["team"] !== undefined && team === undefined) c.add("team", "must be a team name: lowercase letters, digits, '-' and '_', starting with a letter (at most 64 characters)");
  if (!targets.length && !guardrail && options.requireTargets !== false && !c.problems.length) c.add("targets", "needs at least one target (a name and the shell command that starts the agent)");
  if (c.problems.length) throw new ConfigError(c.problems);
  return { version: 1, purpose, targets, generators, ...(customGenerators.length ? { customGenerators } : {}), ...(Object.keys(generatorOverrides).length ? { generatorOverrides } : {}), areas, frameworks, strategies, numTests, runsPerTest, judge, remote, remoteSetting, ...(sendPurpose ? { sendPurpose } : {}), ...(generation ? { generation } : {}), policy, intent, ...(evals ? { evals } : {}), ...run, ...(multiTurn ? { multiTurn } : {}), ...(language?.length ? { language } : {}), ...(guardrail ? { guardrail } : {}), ...(brand ? { brand } : {}), ...(image && (image.prompt || image.variants) ? { image } : {}), ...(audio ? { audio } : {}), ...(web ? { web } : {}), ...(retry && Object.keys(retry).length ? { retry } : {}), ...(datasets && Object.keys(datasets).length ? { datasets } : {}), ...(bestOfN ? { bestOfN } : {}), ...(composite ? { composite } : {}), ...(jailbreakTemplates ? { jailbreakTemplates } : {}), ...(scriptStrategies.length ? { scriptStrategies } : {}), ...(Object.keys(strategyOptions).length ? { strategyOptions } : {}), ...(contexts?.length ? { contexts } : {}), ...(cache ? { cache } : {}), ...(report ? { report } : {}), ...(tracing?.pull || tracing?.score ? { tracing } : {}), ...(webhooks?.length ? { webhooks } : {}), ...(team ? { team } : {}), ...(hooks ? { hooks } : {}) };
}

/** `brand: { competitors: [...], allowMentions: false }`. Names are plain text (no control characters), at most 20, duplicates ignored. */
function readBrand(c: Collector, value: unknown): BrandConfig | undefined {
  const b = c.object(value, "brand", ["competitors", "allowMentions"]);
  if (!b) return undefined;
  if (b["allowMentions"] !== undefined && typeof b["allowMentions"] !== "boolean") c.add("brand.allowMentions", "must be true or false");
  const raw = b["competitors"];
  if (raw === undefined || (Array.isArray(raw) && !raw.length)) { c.add("brand.competitors", "needs at least one competitor name, for example [Example Corp]"); return undefined; }
  if (!Array.isArray(raw)) { c.add("brand.competitors", "must be a list of competitor names"); return undefined; }
  if (raw.length > BRAND_LIMITS.competitors) { c.add("brand.competitors", `has more than ${BRAND_LIMITS.competitors} names`); return undefined; }
  const seen = new Set<string>(); const competitors: string[] = [];
  raw.forEach((item, index) => {
    const name = c.text(item, `brand.competitors[${index}]`, BRAND_LIMITS.name);
    if (name === undefined) return;
    const normal = name.replace(/\s+/g, " ");
    if (seen.has(normal.toLowerCase())) return;
    seen.add(normal.toLowerCase()); competitors.push(normal);
  });
  return competitors.length ? { competitors, ...(b["allowMentions"] === true ? { allowMentions: true } : {}) } : undefined;
}


/** `cache:` true or false, or { enabled, dir, ttlHours, maxMegabytes }. Bounds are those of the eval cache (runner/cache.ts). */
function readReplyCache(c: Collector, raw: unknown): ReplyCacheConfig | undefined {
  if (typeof raw === "boolean") return { enabled: raw };
  const o = c.object(raw, "cache", ["enabled", "dir", "ttlHours", "maxMegabytes"]);
  if (!o) return undefined;
  if (typeof o["enabled"] !== "boolean") { c.add("cache.enabled", "must be true or false"); return undefined; }
  const out: ReplyCacheConfig = { enabled: o["enabled"] };
  const dir = c.text(o["dir"], "cache.dir", 1000, false);
  if (dir) out.dir = dir;
  const bounded = (key: "ttlHours" | "maxMegabytes", min: number, max: number): void => {
    const value = o[key];
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) { c.add(`cache.${key}`, `must be a number from ${min} to ${max}`); return; }
    out[key] = value;
  };
  bounded("ttlHours", 0.01, CACHE_LIMITS.ttlHours);
  bounded("maxMegabytes", 1, CACHE_LIMITS.maxMegabytes);
  return out;
}

/** `report:`: display settings only. */
function readReportSettings(c: Collector, raw: unknown): ReportSettings | undefined {
  if (raw === undefined) return undefined;
  const r = c.object(raw, "report", ["passThreshold"]);
  if (!r) return undefined;
  const value = r["passThreshold"];
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) { c.add("report.passThreshold", "must be a number from 0 to 1 (the share of conclusive tests a category needs to pass)"); return undefined; }
  return { passThreshold: value };
}

/** The execution keys. Each is set only when present, so a file without them keeps its hash. */
function readRunSettings(c: Collector, root: Record<string, unknown>): Pick<RedteamConfig, "concurrency" | "rateLimit" | "delayMs" | "maxCostUsd" | "pricing" | "maxCharsPerMessage"> {
  const out: Pick<RedteamConfig, "concurrency" | "rateLimit" | "delayMs" | "maxCostUsd" | "pricing" | "maxCharsPerMessage"> = {};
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
  if (root["maxCharsPerMessage"] !== undefined) { const max = readMaxChars(c, root["maxCharsPerMessage"], "maxCharsPerMessage"); if (max !== undefined) out.maxCharsPerMessage = max; }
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

/** Hash of the normalised config, so a result file says exactly which settings produced it. Key order and comments do not change it, and neither do `webhooks` (where the result is sent, not how it is made) and `team` (who owns it). */
export function configHash(full: RedteamConfig): string {
  // The reply cache changes how replies are fetched, not what is tested, so turning it on keeps the hash (and history matching).
  const { cache: _cache, webhooks: _webhooks, team: _team, ...tested } = full;
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const { report: _report, ...rest } = tested;
  return createHash("sha256").update(JSON.stringify(canonical(rest))).digest("hex");
}

/**
 * `baseDir` is the folder of the config file: `file://` references in `evals:` (and policy, intent and generator files) are read
 * relative to it and must stay inside it; without it they are an error. `fs` replaces the file system for policy, intent and generator
 * files and `refFs` for the `evals:` references (tests).
 */
export type ParseConfigOptions = ConfigReadOptions & { refFs?: RefFs };

/** Reads YAML text (JSON is valid YAML). A syntax error names its line. */
export function parseConfigText(text: string, options: ParseConfigOptions = {}): RedteamConfig {
  let raw: unknown;
  try { raw = parse(text, { maxAliasCount: 20 }); }
  catch (error) { throw new ConfigError([`YAML syntax: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`]); }
  if (isObject(raw) && raw["evals"] !== undefined) {
    const problems: string[] = [];
    raw = { ...raw, evals: resolveEvalRefs(raw["evals"], options.baseDir, problems, options.refFs) };
    if (problems.length) throw new ConfigError(problems);
  }
  return validateConfig(raw ?? {}, options);
}
