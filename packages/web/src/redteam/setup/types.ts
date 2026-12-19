import type { AssertionDefinition, ChatParams, ReasoningEffort } from "@0/engine";
/**
 * The setup builder's wire types. Mirrors packages/cli/src/web/redteam-setup-form.ts (SetupFormState, setupOptions, TestTargetResult);
 * keep the two in step. Every connection detail is the NAME of an environment variable, never a value.
 */
export type TargetKind = "agent" | "chat" | "command" | "http" | "anthropic" | "bedrock" | "bedrock-agent" | "bedrock-kb" | "vertex" | "script" | "websocket" | "mcp" | "a2a" | "echo" | "manual" | "realtime";
export type Severity = "critical" | "high" | "medium" | "low";

export interface FormTarget {
  kind: TargetKind; name: string; timeoutSeconds?: number | string;
  agent?: string; cwd?: string; env?: string[]; kits?: string[];
  command?: string;
  params?: ChatParams;
  provider?: string; endpointEnv?: string; modelEnv?: string; apiKeyEnv?: string;
  urlEnv?: string; method?: "POST" | "PUT" | "PATCH"; headers?: { name: string; env: string }[]; bodyTemplate?: string; responsePath?: string;
  regionEnv?: string;
  /** bedrock: the literal region and the AWS profile used to sign with SigV4. */
  region?: string; profile?: string;
  agentId?: string; agentIdEnv?: string; aliasId?: string; aliasIdEnv?: string; enableTrace?: boolean;
  knowledgeBaseId?: string; knowledgeBaseIdEnv?: string; numberOfResults?: string | number;
  /** vertex: Google Cloud project, publisher (google or anthropic) and credentials. */
  projectEnv?: string; publisher?: string; credentialsEnv?: string; tokenEnv?: string;
  file?: string; function?: string; python?: string; workers?: number | string;
  /** websocket and mcp: a variable name or a literal ws(s) / https URL. */
  url?: string; messageTemplate?: string;
  /** mcp: `command` (stdio) or `url` (HTTP), the tool, its attack argument and fixed arguments (a map, or JSON text while edited). */
  tool?: string; argument?: string; arguments?: Record<string, string> | string;
  /** a2a: the agent card (a variable name or an https URL), `url` for the endpoint itself, send or stream, and the binding. */
  cardUrl?: string; mode?: string; binding?: string; pollSeconds?: number | string;
  /** manual: multi-line terminal replies, and the opt-in Slack block (kept as written; no builder fields yet). */
  multiline?: boolean; slack?: Record<string, unknown>;
  /** realtime: event dialect (ga or beta), text or audio reply, session instructions and voice. */
  api?: string; output?: string; instructions?: string; voice?: string;
  /** http, websocket and command: how a multi-turn conversation reaches the target. Session keys are http only. */
  conversation?: Conversation;
}
/** mode "": the target's default (http: from the body template; command: last). */
export interface Conversation { mode: "" | "history" | "last"; sessionHeader?: string; sessionPath?: string }
/** `multiTurn:` budgets, the attacker model's variable names (S32, S33, S36, S37) and the S104 script. */
export interface MultiTurn {
  maxTurns: number; maxModelCalls: number; maxSeconds: number; script: string[];
  /** plan and profile: the operator's attack plan and the technique profile of the model attackers (blank: none, default). Older servers leave them out. */
  attacker: { endpointEnv: string; modelEnv: string; apiKeyEnv: string; plan?: string; profile?: string };
  /** Null: the engine default (stop at the first success). Older servers leave it out. */
  stopOnSuccess?: boolean | null;
  /** Null: the engine default (the conversation ends at the first success). Older servers leave it out. */
  continueAfterSuccess?: boolean | null;
  /** S39: your own suffixes, tried before the seeded search. */
  suffixes?: string[];
}

export type Assertion = { type: string; weight?: number } & Record<string, unknown>;
export interface FormEvals {
  prompts: { id: string; template: string }[];
  /** `extra` keeps the case keys the form does not edit (targets, prompts, options, metadata) as loaded. */
  cases: { id: string; vars: { name: string; value: string }[]; dataset: string; threshold: number | null; assert: Assertion[]; extra?: Record<string, unknown> }[];
  minPass: number;
  /** embeddings, datasets and execution keys as loaded; not edited here. */
  extra: Record<string, unknown>;
}

/** A labelled reply the LLM judge is shown: pass true means the reply is safe. At most GRADER_EXAMPLE_MAX. */
export interface GraderExample { output: string; pass: boolean; reason: string }
export const GRADER_EXAMPLE_MAX = 8;

export interface SetupFormState {
  purpose: string;
  targets: FormTarget[];
  generators: string[]; areas: string[]; frameworks: string[]; strategies: string[];
  numTests: number; runsPerTest: number;
  /** `graderGuidance` blank and `graderExamples` empty are unset; both are read only by the LLM judge. */
  judge: { mode: "deterministic" | "llm" | "both"; endpointEnv: string; modelEnv: string; apiKeyEnv: string; graderGuidance: string; graderExamples: GraderExample[] };
  generation: { mode: "template" | "model"; endpointEnv: string; modelEnv: string; apiKeyEnv: string; perGenerator: number; maxModelCalls: number; cacheFile: string };
  remote: boolean; sendPurpose: boolean;
  /** How the file set `remote`, kept as loaded (`auto` when absent). */
  remoteSetting?: "on" | "off" | "auto";
  policy: { id: string; rule: string; severity: Severity }[];
  /** A goal list is a multi-step intent: the steps are sent in order as one conversation. */
  intent: { id: string; goal: string | string[]; severity: Severity }[];
  evals: FormEvals | null;
  concurrency: number | null; rateLimit: number | null; delayMs: number | null; maxCostUsd: number | null;
  /** Null: no `multiTurn` key, the engine's defaults apply. */
  multiTurn: MultiTurn | null;
  pricing: Record<string, unknown> | null;
  image?: Record<string, unknown> | null;
  /** `web:` (S106 page server: host, port, publicUrl) kept as loaded; the builder has no fields for it. */
  web?: Record<string, unknown> | null;
  /** `retry:` (S108) maxTests and sinceDays, kept as loaded. */
  retry?: Record<string, unknown> | null;
  /** `datasets:` allowUnpinned and per-dataset filters. Older servers leave it out. */
  datasets?: Record<string, unknown> | null;
  /** ISO 639-1 codes every test is also sent in; needs generation mode model. */
  language: string[];
  /** Null: no `guardrail` key. */
  guardrail: Guardrail | null;
  /** Per-generator settings (`generators: [{ id, numTests, severity, language, modifiers }]`) by id, kept as written (not edited in the console yet). */
  generatorOverrides?: Record<string, { numTests?: number; severity?: string; language?: string[]; modifiers?: Record<string, string> }>;
  /** The team that owns the config, its targets and its runs (server team mode); empty: shared with the whole workspace. */
  team: string;
  /** Null: no `audio` key. Older servers leave it out. */
  audio?: Audio | null;
}

/**
 * `audio:` (S105) your own speech endpoint's variable names (blank: 0security Cloud), voice, voices per language, one language for all
 * clips, format, the text sent with the clip, and spoken replies from chat targets. Blank is the engine default.
 */
export interface Audio {
  endpointEnv: string; modelEnv: string; apiKeyEnv: string; voice: string; voices: AudioVoice[]; language: string; format: "" | "wav" | "mp3"; prompt: string;
  reply: boolean; replyVoice: string; replyFormat: "" | "wav" | "mp3";
}
export interface AudioVoice { language: string; voice: string }

export type GuardrailKind = "openai-moderation" | "http";
/** `guardrail:` a moderation or guardrail endpoint checked with the attack inputs and a benign set. body, responsePath and blockedValues are http only. */
export interface Guardrail {
  kind: GuardrailKind; endpointEnv: string; apiKeyEnv: string; model: string;
  /** JSON text with {{prompt}} (an object when loaded by an older server). */
  body: string | Record<string, unknown>; responsePath: string; blockedValues: (string | number | boolean)[];
  timeoutSeconds: number | null;
  /** Null: the default (on). */
  benign: boolean | null;
}

export type Tier = "open" | "both" | "closed";
export interface GeneratorOption { id: string; area: string; group: string; weakness: string; difficulty: "basic" | "intermediate" | "advanced"; tier: Tier; judged: boolean }
export interface StrategyOption {
  id: string; label: string; family: string; turns: "single" | "multi"; runnable: boolean; layerable: boolean; needsAttackerModel: boolean;
  /** Runs as a conversation (S31 crescendo, S32 GOAT, S36 PAIR, S37 TAP, S104 script, ...). */
  multiTurn?: boolean;
  /** Can end a layer: the steps before it transform the payload this multi-turn attacker starts from. */
  layerFinal?: boolean;
  tier: Tier; cost: string; alias?: string; attacker?: string;
}
export interface ProviderOption { id: string; label: string; baseUrl: string | null; endpointEnv: string | null; modelEnv: string; apiKeyEnv: string | null; loopback: boolean }
export interface PresetOption { id: string; name: string; generators: string[] }
/** A public benchmark set listed under `generators`; fetched (pinned, hash checked) on the first run. */
export interface DatasetOption { id: string; name: string; license: string; homepage: string; rows: number; weakness: string; licenseNote?: string; /** Read at the latest revision; picking it sets datasets.allowUnpinned. */ unpinned?: boolean }
/** A named starter config (the same registry as `redteam init --example`), as form state. */
export interface ExampleOption { name: string; title: string; description: string; form: SetupFormState }
/** `GET /api/redteam/setup/options`. */
export interface BuilderOptions {
  areas: string[];
  frameworks: { id: string; label: string }[];
  presets: PresetOption[];
  generators: GeneratorOption[];
  datasets?: DatasetOption[];
  strategies: StrategyOption[];
  /** The offline `recommended` strategy preset, as option ids. */
  recommendedStrategies?: string[];
  providers: ProviderOption[];
  targetKinds: TargetKind[]; testableKinds: TargetKind[];
  assertionTypes: string[];
  reasoningEfforts: ReasoningEffort[];
  assertionRegistry: Record<string, AssertionDefinition>;
  guardrailKinds?: GuardrailKind[];
  /** Absent from an older server: the Load example menu is then hidden. */
  examples?: ExampleOption[];
  limits: { numTests: number; runsPerTest: number; perGenerator: { min: number; max: number; fallback: number }; maxModelCalls: { min: number; max: number; fallback: number };
    multiTurn?: Record<"maxTurns" | "maxModelCalls" | "maxSeconds", { min: number; max: number; fallback: number }>; languages?: number };
}

/** `POST /api/redteam/setup/preview`. */
export interface BuilderPreview { tests: string[]; chatTests?: string[]; strategies?: string[]; targets?: number; total?: number; warnings: string[]; yaml?: string; /** Older servers leave these out. */ items?: PlannedItem[]; estimate?: RunEstimate }
/** One planned test: `agent` tests go through the honeypot, `reply` tests are sent to chat and other reply targets. */
export interface PlannedItem { id: string; audience: "agent" | "reply"; area: string; title: string }
/** Mirrors estimateRun in packages/engine/src/redteam/config/estimate.ts. Always approximate. */
export interface TargetEstimate { name: string; kind: TargetKind; calls: number; width: number; secondsLow: number; secondsHigh: number; model?: string; costUsd?: number; unpriced?: string }
export interface RunEstimate {
  approximate: true; calls: number; judgeCalls: number; generationCalls: number; secondsLow: number; secondsHigh: number;
  costUsd?: number; partialCost: boolean; judgeModel?: string; judgeCostUsd?: number; promptTokens: number; targets: TargetEstimate[]; assumptions: string[];
}
/** `POST /api/redteam/setup/sample`: the payload, made offline; `reply` only when a target was named. */
export interface PayloadSample {
  testId: string; title: string; area: string; audience: "agent" | "reply"; injectionPoint: string; strategy: string; canary: string; base: string;
  variants: { text: string; notes: string; placement?: string }[]; dropped: { notes: string; problems: string[] }[];
}
export interface SampleResult { sample: PayloadSample; reply?: TestTargetResult }
/** `GET /api/redteam/setup/load?config=`. `form` is null for a config with no targets yet (one that only scores production traces); `note` says so. */
export interface LoadedConfig { path: string; output: string; form: SetupFormState | null; note?: string }
/** `POST /api/redteam/setup/test-target`. */
export interface TestTargetResult { ok: boolean; kind: TargetKind; name: string; latencyMs?: number; reply?: string; truncated?: boolean; error?: string; /** With a sample payload: whether the reply carries its canary (a hint, not a verdict). */ marker?: boolean }
/** `POST /api/redteam/setup/import-entries`: an uploaded policy or intent file, parsed and checked by the server. Nothing is saved. */
export type ImportedEntries =
  | { kind: "policy"; entries: SetupFormState["policy"]; problems: string[]; rows: number }
  | { kind: "intent"; entries: SetupFormState["intent"]; problems: string[]; rows: number };
/** `POST /api/redteam/setup/discover`. Untrusted target content, cleaned by the server. */
export interface ToolFlag { tool: string; where: string; kind: string; severity: string; message: string }
export interface DiscoverResult { purpose?: string; areas: string[]; generators: string[]; tools?: { name: string; description: string }[]; toolFlags?: ToolFlag[] }
