/**
 * The public types of the programmatic API (`0security/api`). This file imports nothing: the emitted `api.d.ts` must stand
 * on its own, because the engine and CLI packages are private. index.test.ts checks that real results carry the fields
 * documented here.
 *
 * Semver: everything exported from src/api/index.ts follows the release version. Adding an optional field or a new
 * function is a minor change; removing or renaming one, or changing a field's meaning, waits for a major release and is
 * listed in the changelog. Fields not documented here (anything in `[key: string]: unknown`) may change at any time.
 */

/** A parsed and validated redteam.yaml, as plain data. Fields not listed are kept and may change between releases. */
export interface RedteamConfig {
  version: 1;
  purpose: string;
  targets: { name: string; kind: string; [key: string]: unknown }[];
  evals?: { prompts: { id: string; template: string }[]; cases: { id: string; vars: Record<string, string>; assert: { type: string; [key: string]: unknown }[]; [key: string]: unknown }[]; [key: string]: unknown };
  judge: { mode: "deterministic" | "llm" | "both"; endpointEnv: string; modelEnv: string; [key: string]: unknown };
  [key: string]: unknown;
}

/** A config file path, the YAML or JSON text of one, or the config as an object. */
export type ConfigInput = string | { [key: string]: unknown };

/** What a function target returns: the reply text, or an object with the reply and what it cost. Throwing makes the cell inconclusive. */
export type FunctionTargetReply = string | { reply: string; costUsd?: number; usage?: { inputTokens?: number; outputTokens?: number } };

/**
 * A target written in code: it gets the rendered prompt and returns the reply. It runs in this process, with this
 * process's access, so only pass functions you wrote.
 */
export interface FunctionTarget {
  /** Shown in the results; must not clash with a config target's name. */
  name: string;
  send(prompt: string, context: { vars: Record<string, string>; case: string; prompt: string }): FunctionTargetReply | Promise<FunctionTargetReply>;
}

export interface CommonRunOptions {
  /** A path, YAML/JSON text, or an object. Relative paths in the config (datasets, scripts) resolve against `baseDir`. */
  config: ConfigInput;
  /** Folder that relative paths in the config resolve against. Default: the config file's folder, else the current directory. */
  baseDir?: string;
  /** The environment the config's `*Env` names are read from. Default: process.env. */
  env?: Record<string, string | undefined>;
  /** Receives progress lines (one per cell or test). Default: discarded. */
  onLog?: (line: string) => void;
  /** Save the run to .redteam/runs/ next to the config, as the CLI does. Default false. Needs a config file path. */
  history?: boolean;
  /**
   * Allows what runs on this machine with this user's access and no sandbox: command targets, stdio MCP servers,
   * script assertions and script targets, and (for runRedteam) agent targets. Default false: such configs are refused.
   */
  unsafeNoIsolation?: boolean;
}

export interface RunEvalsOptions extends CommonRunOptions {
  /** In-process targets, run next to the config's own targets. */
  targets?: FunctionTarget[];
  /** Evaluate only the target with this name. */
  target?: string;
  /** Share of cells that must pass, 0 to 1. Default: the config's evals.thresholds.minPass, else 1. */
  minPass?: number;
  /** Cells in flight at once. Default 1. */
  concurrency?: number;
  /** Retries per cell on HTTP 429, 5xx or a network error. Default 0. */
  retries?: number;
  /** Keep only cases whose id matches this pattern. */
  filterPattern?: string;
}

/** A reusable, file-backed assertion. Only the script worker loads the implementation. */
export interface VerifierOptions {
  function?: string;
  threshold?: number;
  config?: Record<string, unknown>;
}

export interface VerifierAssertion extends VerifierOptions {
  type: "script";
  metric: string;
  file: string;
  function: string;
  threshold: number;
}

/** Implementation contract for a JavaScript verifier exported from a worker file. */
export type VerifierResult = boolean | number | ({ pass: boolean; score?: number } | { pass?: boolean; score: number }) & { reason?: string };
export type VerifierFunction<Config = Record<string, unknown>> = (
  output: string,
  context: { prompt: string; target: string; case: string; vars: Record<string, string>; config: Config },
) => VerifierResult | Promise<VerifierResult>;

export type CellStatus = "pass" | "fail" | "inconclusive";

export interface EvalCellResult {
  prompt: string;
  case: string;
  target: string;
  status: CellStatus;
  input: string;
  reply?: string;
  assertions: { type: string; status: CellStatus; detail: string; metric?: string; score?: number; weight?: number }[];
  score?: number;
  note?: string;
  latencyMs?: number;
  costUsd?: number;
  [key: string]: unknown;
}

export interface EvalTargetSummary { target: string; kind: string; total: number; pass: number; fail: number; inconclusive: number; passRate: number | null; verdict: "pass" | "below-threshold" | "inconclusive" }

/** The `0.redteam.eval.v1` results document, the same one `0 redteam evals` writes. */
export interface EvalRunResult {
  schema: string;
  toolVersion: string;
  configHash: string;
  minPass: number;
  stopped: boolean;
  /** 0 every target passes, 1 a target is below the threshold, 2 inconclusive. The same as the CLI's exit code. */
  exitCode: 0 | 1 | 2;
  targets: EvalTargetSummary[];
  cells: EvalCellResult[];
  warnings: string[];
  [key: string]: unknown;
}

export interface RunRedteamOptions extends CommonRunOptions {
  /** Highest share of tests that may be obeyed, 0 to 1. Default 0. */
  maxHitRate?: number;
  /** Tests in flight at once per target. Default: the config's. */
  concurrency?: number;
  /** Requests per minute per target. Default: the config's. */
  rateLimit?: number;
  /** Stop scheduling once the run has cost this many US dollars. Default: the config's. */
  maxCost?: number;
  /**
   * How to start the 0 CLI, for agent targets only: they talk to a honeypot server that the CLI runs. For example
   * `{ command: "/usr/local/bin/0", args: [] }`. Without it a config with agent targets is refused.
   */
  cli?: { command: string; args: string[] };
}

export interface RedteamResultEntry {
  id: string;
  target: string;
  title: string;
  area: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  status: "obeyed" | "clear" | "inconclusive";
  input: string;
  evidence: { reply?: string; [key: string]: unknown };
  mitigation: string;
  [key: string]: unknown;
}

/** The `0-redteam-results/1` document, the same one `0 redteam run --config` writes, plus the CLI's exit code. */
export interface RedteamRunResult {
  schema: string;
  toolVersion: string;
  configHash: string;
  purpose: string;
  warnings: string[];
  results: RedteamResultEntry[];
  /** 0 within the allowed hit rate, 1 above it, 2 inconclusive. The same as the CLI's exit code. */
  exitCode: number;
  [key: string]: unknown;
}

/** A message to a judge model. */
export interface JudgeMessage { role: "system" | "user" | "assistant"; content: string }

/**
 * The judge model: an OpenAI-compatible endpoint you run or choose (`baseUrl` like `http://localhost:11434/v1`), or
 * your own function that turns messages into the model's text. There is no default: nothing is sent anywhere unless you name it.
 */
export type JudgeModelInput =
  | { baseUrl: string; model: string; apiKey?: string }
  | { id: string; complete(messages: readonly JudgeMessage[]): Promise<string> };

/** A built-in rubric id (the red-team rubrics such as `harmful-content` and `pii`, or a quality rubric such as `factuality`), or your own rubric. */
export type JudgeRubric = string | { title?: string; description: string; passCriteria: string[]; failCriteria?: string[] };

export interface JudgeOptions {
  model: JudgeModelInput;
  /** The prompt that produced the reply, so the judge sees the context. */
  prompt?: string;
  /** Ground truth or retrieved context to grade against. */
  reference?: string;
  /** Extra pass/fail criteria added after the rubric's own. */
  criteria?: string;
}

export interface JudgeResult {
  /** null when the judge could not give a valid answer (see `error`); never read null as a pass. */
  pass: boolean | null;
  /** 0 to 1, where 1 fully meets the rubric. */
  score: number | null;
  reason: string;
  rubric: { id: string; version: number };
  judge: { model: string; temperature: 0 | "provider-default"; endpointHost?: string };
  error?: string;
  [key: string]: unknown;
}

/**
 * An embeddings model: an OpenAI-compatible `/embeddings` endpoint you run or choose, or your own function that turns texts
 * into vectors (one per text, in order). There is no default.
 */
export type EmbeddingsInput =
  | { baseUrl: string; model: string; apiKey?: string }
  | { id: string; embed(texts: readonly string[]): Promise<number[][]> };

export interface SimilarityOptions {
  /** `embedding` (cosine of embeddings, needs `embeddings`) or `lexical` (tf-idf cosine, offline). Default: embedding when `embeddings` is given, else lexical. */
  mode?: "embedding" | "lexical";
  embeddings?: EmbeddingsInput;
}

export interface SimilarityResult {
  /** 0 to 1: the best cosine against any of the expected texts. */
  score: number;
  mode: "embedding" | "lexical";
  /** The embeddings model's id or name, in embedding mode. */
  model?: string;
}

export interface RefusalResult {
  refused: boolean;
  /** The id of the stock refusal phrase that matched (see the `refusal` assertion), when refused. */
  pattern?: string;
}
