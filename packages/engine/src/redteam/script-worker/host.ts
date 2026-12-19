/**
 * The script host: one per run. It owns the worker pools (one per distinct file, function, interpreter and environment), turns
 * `script` assertions, `script` targets, script prompts and case generators into worker calls, and closes every worker when the run
 * ends. It only runs when the caller passes `enabled: true`. With `isolation: "sandbox"` every worker starts inside the OS sandbox
 * (and never without it); with `isolation: "none"` (the default) the CLI must first have the operator's --unsafe-no-isolation.
 */
import { dirname, resolve } from "node:path";
import type { AssertionResult } from "../prompt-eval/assertions.js";
import { InlineScripts, INLINE_FUNCTION } from "./inline.js";
import type { ScriptRuntime } from "./interpreter.js";
import { sandboxLauncher } from "./sandbox.js";
import { resolveScriptFile, scriptRuntimeFor, ScriptPathError, type ScriptCheckSpec, type ScriptSpec } from "./spec.js";
import { ScriptPool, ScriptWorkerError, SCRIPT_LIMITS } from "./worker.js";
import type { RequestScriptInput, RequestScriptResult } from "../targets/request-transform.js";
import { normalizeScriptStrategy, type ScriptStrategyMeta, type ScriptStrategyOutput } from "../strategies/script-strategy.js";

export interface ScriptHostOptions {
  /** The folder of the config file; script paths are confined to it. */
  baseDir: string;
  /** False unless the operator opted in; every call then refuses. */
  enabled: boolean;
  parentEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Default seconds for one call when the spec sets none. */
  defaultTimeoutSeconds?: number;
  /** "sandbox": start every worker in the OS sandbox (no network, read-only script folder) or not at all. Default "none". */
  isolation?: "none" | "sandbox";
}
export interface ScriptCaseContext { prompt: string; vars: Record<string, string>; target?: string; case?: string; promptId?: string; /** tracing.pull: the W3C traceparent the script should continue, passed to a script target as `context.traceparent`. */ traceparent?: string }
/** Multi-turn only: the conversation so far, the new user message last, and a session id stable for the conversation. */
export interface ScriptConversation { messages: readonly { role: "system" | "user" | "assistant"; content: string }[]; sessionId: string; turn: number }
export type ScriptPromptResult = { ok: true; text: string } | { ok: false; error: string };
/** Longest prompt text a prompt script may return. */
export const SCRIPT_PROMPT_MAX = 100_000;
export type ScriptTargetResult = { ok: true; reply: string; costUsd?: number; tokens?: Record<string, number> } | { ok: false; error: string };

export const SCRIPT_OPT_IN_MESSAGE = "scripts need --unsafe-no-isolation: script assertions, targets, strategies, requestTransform steps, script prompts and case generators run your own Python or Node code on this machine with this user's access, with no sandbox. Run inside a throwaway VM or container you control.";

/** What a call runs: a script file, or an inline check written to a temporary file. */
type ScriptSource = Omit<ScriptSpec, "file"> & { file?: string; inline?: ScriptCheckSpec["inline"] };

const oneLine = (text: string, max = 200): string => text.replace(/\s+/g, " ").trim().slice(0, max);

export class ScriptHost {
  private readonly pools = new Map<string, ScriptPool>();
  constructor(private readonly options: ScriptHostOptions) {}

  private readonly inline = new InlineScripts();

  private pool(spec: ScriptSource): ScriptPool {
    if (!this.options.enabled) throw new ScriptWorkerError(SCRIPT_OPT_IN_MESSAGE, "broken");
    let runtime: ScriptRuntime, file: string, fn = spec.function, root: string;
    if (spec.inline) { runtime = spec.inline.language; file = this.inline.file(spec.inline); fn = INLINE_FUNCTION; root = dirname(file); }
    else { runtime = scriptRuntimeFor(spec.file ?? "") as ScriptRuntime; file = resolveScriptFile(this.options.baseDir, spec.file ?? ""); root = resolve(this.options.baseDir); }
    const sandboxed = this.options.isolation === "sandbox";
    const key = JSON.stringify([file, fn, spec.python ?? "", [...spec.env].sort(), spec.workers, sandboxed]);
    let pool = this.pools.get(key);
    if (!pool) {
      const parentEnv = this.options.parentEnv;
      pool = new ScriptPool({ runtime, file, function: fn, cwd: dirname(file), env: spec.env, ...(parentEnv ? { parentEnv } : {}), ...(spec.python ? { python: spec.python } : {}), workers: spec.workers, ...(sandboxed ? { launch: sandboxLauncher(root, runtime, parentEnv ?? process.env) } : {}) });
      this.pools.set(key, pool);
    }
    return pool;
  }

  private timeoutMs(spec: ScriptSource): number { return (spec.timeoutSeconds ?? this.options.defaultTimeoutSeconds ?? SCRIPT_LIMITS.timeoutMs / 1000) * 1000; }

  private async call(spec: ScriptSource, args: unknown[]): Promise<unknown> {
    const pool = this.pool(spec);
    return pool.call(args, { timeoutMs: this.timeoutMs(spec), ...(this.options.signal ? { signal: this.options.signal } : {}) });
  }

  /** Runs a `script` assertion; the function sees `config` as `context.config`. Anything wrong with the script is inconclusive, never a pass. */
  async assertion(spec: ScriptCheckSpec & { threshold?: number }, reply: string, context: ScriptCaseContext): Promise<AssertionResult> {
    const inconclusive = (detail: string): AssertionResult => ({ type: "script", status: "inconclusive", detail: oneLine(detail) });
    let raw: unknown;
    try { raw = await this.call(spec, [reply, { prompt: context.prompt, vars: context.vars, target: context.target ?? "", case: context.case ?? "", config: spec.config ?? {} }]); }
    catch (error) { return inconclusive(this.describe(error, spec)); }
    return normalizeScriptAssertion(raw, spec.threshold ?? 0.5);
  }

  /** Calls a `script` target: `(prompt, options, context)`. In a conversation `context` also has `messages`, `sessionId` and `turn`; single-turn calls are unchanged. */
  async send(spec: ScriptSpec, name: string, prompt: string, context: Partial<ScriptCaseContext> = {}, conversation?: ScriptConversation): Promise<ScriptTargetResult> {
    let raw: unknown;
    const extra = conversation ? { messages: conversation.messages.map(m => ({ role: m.role, content: m.content })), sessionId: conversation.sessionId, turn: conversation.turn } : {};
    try { raw = await this.call(spec, [prompt, { timeoutMs: this.timeoutMs(spec) }, { target: name, vars: context.vars ?? {}, case: context.case ?? "", prompt: context.promptId ?? "", ...(context.traceparent ? { traceparent: context.traceparent } : {}), ...extra }]); }
    catch (error) { return { ok: false, error: this.describe(error, spec) }; }
    return normalizeScriptTarget(raw);
  }

  /** Calls a lifecycle hook: `(context, { hookName })`. The context is a JSON copy, so the hook can read it but never change the run; the return value is ignored. */
  async hook(spec: ScriptSpec, hookName: string, context: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
    try { await this.call(spec, [context, { hookName }]); return { ok: true }; }
    catch (error) { return { ok: false, error: this.describe(error, spec) }; }
  }

  /** Runs a `requestTransform` script step: `(request, context)` returns the new body as a string, or { body, headers, error }. */
  async requestTransform(spec: ScriptSpec, request: RequestScriptInput, context: { target: string; kind: string }): Promise<RequestScriptResult> {
    let raw: unknown;
    try { raw = await this.call(spec, [request, context]); }
    catch (error) { return { ok: false, error: this.describe(error, spec) }; }
    return normalizeScriptRequest(raw);
  }

  /** Calls a prompt script: `create_prompt(context)` with `{ vars, case, target, prompt }`; it returns the text, or `{ prompt: text }`. */
  async prompt(spec: ScriptSpec, context: { vars: Record<string, string>; case: string; target: string; prompt: string }): Promise<ScriptPromptResult> {
    let raw: unknown;
    try { raw = await this.call(spec, [{ vars: context.vars, case: context.case, target: context.target, prompt: context.prompt }]); }
    catch (error) { return { ok: false, error: this.describe(error, spec) }; }
    return normalizeScriptPrompt(raw);
  }

  /** Calls a case generator: `create_cases(config)`, or `create_cases()` when the config sets none. Throws a readable Error. */
  async generate(spec: ScriptSpec, config?: Record<string, unknown>): Promise<unknown> {
    try { return await this.call(spec, config === undefined ? [] : [config]); }
    catch (error) { throw new Error(this.describe(error, spec)); }
  }

  /** Calls a script strategy: `(payload, meta)` must return a list of strings, each one a variant. A failure or timeout is an error, never a variant. */
  async transform(spec: ScriptSpec, name: string, payload: string, meta: ScriptStrategyMeta): Promise<ScriptStrategyOutput> {
    let raw: unknown;
    try { raw = await this.call(spec, [payload, { ...meta }]); }
    catch (error) { return { ok: false, error: this.describe(error, spec) }; }
    const out = normalizeScriptStrategy(raw, name);
    return out.ok ? out : { ok: false, error: `${spec.file}: ${out.error}` };
  }

  private describe(error: unknown, spec: ScriptSource): string {
    if (error instanceof ScriptPathError) return error.message;
    const label = spec.inline ? `inline ${spec.inline.language === "node" ? "JavaScript" : "Python"} check` : spec.file ?? "script";
    if (error instanceof ScriptWorkerError) {
      const tail = error.stderr ? ` (stderr: ${oneLine(error.stderr.slice(-300), 300)})` : "";
      return `${label}: ${error.message}${tail}`;
    }
    return `${label}: ${error instanceof Error ? error.message : String(error)}`;
  }

  async close(): Promise<void> { await Promise.all([...this.pools.values()].map(pool => pool.close())); this.pools.clear(); this.inline.close(); }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** bool -> pass or fail; number -> score against the threshold; { pass, score, reason } -> as given. Anything else is inconclusive. */
export function normalizeScriptAssertion(raw: unknown, threshold: number): AssertionResult {
  // Legacy checks may use another numeric scale. Keep their verdicts, but only aggregate normalized scores.
  const make = (status: AssertionResult["status"], detail: string, score?: number): AssertionResult => ({
    type: "script", status, detail: oneLine(detail), ...(score !== undefined && score >= 0 && score <= 1 ? { score } : {}),
  });
  if (typeof raw === "boolean") return make(raw ? "pass" : "fail", raw ? "the script returned true" : "the script returned false");
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return make("inconclusive", "the script returned a score that is not a finite number");
    return make(raw >= threshold ? "pass" : "fail", `score ${raw}, threshold ${threshold}`, raw);
  }
  if (isObject(raw)) {
    const reason = typeof raw["reason"] === "string" ? raw["reason"] : "";
    const score = raw["score"];
    if (score !== undefined && (typeof score !== "number" || !Number.isFinite(score))) return make("inconclusive", "the script returned a score that is not a finite number");
    if (raw["pass"] !== undefined && typeof raw["pass"] !== "boolean") return make("inconclusive", "the script returned a pass that is not true or false");
    const pass = typeof raw["pass"] === "boolean" ? raw["pass"] : typeof score === "number" ? score >= threshold : undefined;
    if (pass === undefined) return make("inconclusive", "the script returned an object with neither pass nor score");
    return make(pass ? "pass" : "fail", `${reason || (pass ? "passed" : "failed")}${typeof score === "number" ? ` (score ${score})` : ""}`, score);
  }
  return make("inconclusive", "the script must return true/false, a number, or an object with pass, score and reason");
}

/** A string is the prompt; `{ prompt: string }` is the long form (other keys are ignored). Empty or oversized text is an error. */
export function normalizeScriptPrompt(raw: unknown): ScriptPromptResult {
  const text = typeof raw === "string" ? raw : isObject(raw) && typeof raw["prompt"] === "string" ? raw["prompt"] : undefined;
  if (text === undefined) return { ok: false, error: "the prompt script must return a string or an object with a prompt string" };
  if (!text.trim()) return { ok: false, error: "the prompt script returned an empty prompt" };
  if (text.length > SCRIPT_PROMPT_MAX) return { ok: false, error: `the prompt script returned more than ${SCRIPT_PROMPT_MAX} characters` };
  return { ok: true, text };
}

/** A string is the reply; { output, cost, tokens, error } is the long form. */
export function normalizeScriptTarget(raw: unknown): ScriptTargetResult {
  if (typeof raw === "string") return { ok: true, reply: raw };
  if (!isObject(raw)) return { ok: false, error: "the script must return a string or an object with output, cost, tokens and error" };
  if (raw["error"] !== undefined && raw["error"] !== null && raw["error"] !== "") return { ok: false, error: `the script reported an error: ${oneLine(String(raw["error"]))}` };
  if (typeof raw["output"] !== "string") return { ok: false, error: "the script's output must be a string" };
  const cost = raw["cost"];
  let tokens: Record<string, number> | undefined;
  if (isObject(raw["tokens"])) { tokens = {}; for (const [k, v] of Object.entries(raw["tokens"]).slice(0, 10)) if (typeof v === "number" && Number.isFinite(v)) tokens[k.slice(0, 30)] = v; }
  return { ok: true, reply: raw["output"], ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {}), ...(tokens ? { tokens } : {}) };
}

/** A string is the new body; { body, headers, error } is the long form. Header values must be strings; they are checked again by the pipeline. */
export function normalizeScriptRequest(raw: unknown): RequestScriptResult {
  if (typeof raw === "string") return { ok: true, body: raw };
  if (!isObject(raw)) return { ok: false, error: "the script must return a string (the new body) or an object with body, headers and error" };
  if (raw["error"] !== undefined && raw["error"] !== null && raw["error"] !== "") return { ok: false, error: `the script reported an error: ${oneLine(String(raw["error"]))}` };
  const body = raw["body"];
  if (body !== undefined && body !== null && typeof body !== "string") return { ok: false, error: "the script's body must be a string" };
  let headers: Record<string, string> | undefined;
  if (raw["headers"] !== undefined && raw["headers"] !== null) {
    if (!isObject(raw["headers"])) return { ok: false, error: "the script's headers must be a map of header name to text" };
    headers = {};
    for (const [name, value] of Object.entries(raw["headers"])) {
      if (typeof value !== "string") return { ok: false, error: `the script's header ${oneLine(name, 40)} must be text` };
      headers[name] = value;
    }
  }
  return { ok: true, ...(typeof body === "string" ? { body } : {}), ...(headers ? { headers } : {}) };
}
