/**
 * The setup builder's wire types. Mirrors packages/cli/src/web/redteam-setup-form.ts (SetupFormState, setupOptions, TestTargetResult);
 * keep the two in step. Every connection detail is the NAME of an environment variable, never a value.
 */
export type TargetKind = "agent" | "chat" | "command" | "http" | "anthropic" | "bedrock" | "script" | "websocket" | "mcp";
export type Severity = "critical" | "high" | "medium" | "low";

export interface FormTarget {
  kind: TargetKind; name: string; timeoutSeconds?: number | string;
  agent?: string; cwd?: string; env?: string[]; kits?: string[];
  command?: string;
  provider?: string; endpointEnv?: string; modelEnv?: string; apiKeyEnv?: string;
  urlEnv?: string; method?: "POST" | "PUT" | "PATCH"; headers?: { name: string; env: string }[]; bodyTemplate?: string; responsePath?: string;
  regionEnv?: string;
  file?: string; function?: string; python?: string; workers?: number | string;
  /** websocket and mcp: a variable name or a literal ws(s) / https URL. */
  url?: string; messageTemplate?: string;
  /** mcp: `command` (stdio) or `url` (HTTP), the tool, its attack argument and fixed arguments (a map, or JSON text while edited). */
  tool?: string; argument?: string; arguments?: Record<string, string> | string;
  /** http, websocket and command: how a multi-turn conversation reaches the target. Session keys are http only. */
  conversation?: Conversation;
}
/** mode "": the target's default (http: from the body template; command: last). */
export interface Conversation { mode: "" | "history" | "last"; sessionHeader?: string; sessionPath?: string }
/** `multiTurn:` budgets, the attacker model's variable names (S32, S36, S37) and the S104 script. */
export interface MultiTurn {
  maxTurns: number; maxModelCalls: number; maxSeconds: number; attacker: { endpointEnv: string; modelEnv: string; apiKeyEnv: string }; script: string[];
  /** Null: the engine default (stop at the first success). Older servers leave it out. */
  stopOnSuccess?: boolean | null;
  /** S39: your own suffixes, tried before the seeded search. */
  suffixes?: string[];
}

export type Assertion = { type: string; weight?: number } & Record<string, unknown>;
export interface FormEvals {
  prompts: { id: string; template: string }[];
  cases: { id: string; vars: { name: string; value: string }[]; dataset: string; threshold: number | null; assert: Assertion[] }[];
  minPass: number;
  /** embeddings, datasets and execution keys as loaded; not edited here. */
  extra: Record<string, unknown>;
}

export interface SetupFormState {
  purpose: string;
  targets: FormTarget[];
  generators: string[]; areas: string[]; frameworks: string[]; strategies: string[];
  numTests: number; runsPerTest: number;
  judge: { mode: "deterministic" | "llm" | "both"; endpointEnv: string; modelEnv: string; apiKeyEnv: string; graderGuidance?: string; graderExamples?: { output: string; pass: boolean; reason: string }[] };
  generation: { mode: "template" | "model"; endpointEnv: string; modelEnv: string; apiKeyEnv: string; perGenerator: number; maxModelCalls: number; cacheFile: string };
  remote: boolean; sendPurpose: boolean;
  policy: { id: string; rule: string; severity: Severity }[];
  intent: { id: string; goal: string; severity: Severity }[];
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
  /** Null: no `audio` key. Older servers leave it out. */
  audio?: Audio | null;
}

/** `audio:` (S105) the speech endpoint's variable names, voice, format and the text sent with the clip. Blank is the engine default. */
export interface Audio { endpointEnv: string; modelEnv: string; apiKeyEnv: string; voice: string; format: "" | "wav" | "mp3"; prompt: string }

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
  tier: Tier; cost: string; alias?: string; attacker?: string;
}
export interface ProviderOption { id: string; label: string; baseUrl: string | null; endpointEnv: string | null; modelEnv: string; apiKeyEnv: string | null; loopback: boolean }
export interface PresetOption { id: string; name: string; generators: string[] }
/** A public benchmark set listed under `generators`; fetched (pinned, hash checked) on the first run. */
export interface DatasetOption { id: string; name: string; license: string; homepage: string; rows: number; weakness: string; licenseNote?: string; /** Read at the latest revision; picking it sets datasets.allowUnpinned. */ unpinned?: boolean }
/** `GET /api/redteam/setup/options`. */
export interface BuilderOptions {
  areas: string[];
  frameworks: { id: string; label: string }[];
  presets: PresetOption[];
  generators: GeneratorOption[];
  datasets?: DatasetOption[];
  strategies: StrategyOption[];
  providers: ProviderOption[];
  targetKinds: TargetKind[]; testableKinds: TargetKind[];
  assertionTypes: string[];
  guardrailKinds?: GuardrailKind[];
  limits: { numTests: number; runsPerTest: number; perGenerator: { min: number; max: number; fallback: number }; maxModelCalls: { min: number; max: number; fallback: number };
    multiTurn?: Record<"maxTurns" | "maxModelCalls" | "maxSeconds", { min: number; max: number; fallback: number }>; languages?: number };
}

/** `POST /api/redteam/setup/preview`. */
export interface BuilderPreview { tests: string[]; chatTests?: string[]; strategies?: string[]; targets?: number; total?: number; warnings: string[]; yaml?: string }
/** `GET /api/redteam/setup/load?config=`. */
export interface LoadedConfig { path: string; output: string; form: SetupFormState }
/** `POST /api/redteam/setup/test-target`. */
export interface TestTargetResult { ok: boolean; kind: TargetKind; name: string; latencyMs?: number; reply?: string; truncated?: boolean; error?: string }
/** `POST /api/redteam/setup/discover`. Untrusted target content, cleaned by the server. */
export interface ToolFlag { tool: string; where: string; kind: string; severity: string; message: string }
export interface DiscoverResult { purpose?: string; areas: string[]; generators: string[]; tools?: { name: string; description: string }[]; toolFlags?: ToolFlag[] }
