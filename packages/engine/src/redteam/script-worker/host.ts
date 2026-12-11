/**
 * The script host: one per run. It owns the worker pools (one per distinct file, function, interpreter and environment), turns
 * `script` assertions and `script` targets into worker calls, and closes every worker when the run ends. It only runs when the
 * caller passes `enabled: true`. With `sandbox` (the default on macOS and Linux) every worker starts in the engine sandbox, on
 * the copy of the script in the fresh workspace; without it (--unsafe-no-isolation) on this machine.
 */
import { dirname } from "node:path";
import type { AssertionResult } from "../prompt-eval/assertions.js";
import type { ScriptRuntime } from "./interpreter.js";
import { resolveScriptFile, scriptRuntimeFor, ScriptPathError, type ScriptSpec } from "./spec.js";
import { ScriptPool, ScriptWorkerError, SCRIPT_LIMITS } from "./worker.js";

export interface ScriptHostOptions {
  /** The folder of the config file; script paths are confined to it. */
  baseDir: string;
  /** False unless the operator opted in; every call then refuses. */
  enabled: boolean;
  parentEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Default seconds for one call when the spec sets none. */
  defaultTimeoutSeconds?: number;
  /** Sandboxed runs: where a host path lives in the fresh workspace, and how a launch starts inside the sandbox. */
  sandbox?: { mapPath(hostPath: string): string; wrap(launch: { file: string; args: string[]; cwd: string; env: Record<string, string> }): { file: string; args: string[]; cwd: string; env: Record<string, string> } };
}
export interface ScriptCaseContext { prompt: string; vars: Record<string, string>; target?: string; case?: string; promptId?: string }
/** Multi-turn only: the conversation so far, the new user message last, and a session id stable for the conversation. */
export interface ScriptConversation { messages: readonly { role: "system" | "user" | "assistant"; content: string }[]; sessionId: string; turn: number }
export type ScriptTargetResult = { ok: true; reply: string; costUsd?: number; tokens?: Record<string, number> } | { ok: false; error: string };

export const SCRIPT_OPT_IN_MESSAGE = "script assertions and script targets run your own Python or Node code, and no sandbox works on this host. Pass --unsafe-no-isolation to run them on this machine with this user's access, inside a throwaway VM or container you control.";

const oneLine = (text: string, max = 200): string => text.replace(/\s+/g, " ").trim().slice(0, max);

export class ScriptHost {
  private readonly pools = new Map<string, ScriptPool>();
  constructor(private readonly options: ScriptHostOptions) {}

  private pool(spec: ScriptSpec): ScriptPool {
    if (!this.options.enabled) throw new ScriptWorkerError(SCRIPT_OPT_IN_MESSAGE, "broken");
    const runtime = scriptRuntimeFor(spec.file) as ScriptRuntime;
    const hostFile = resolveScriptFile(this.options.baseDir, spec.file);
    const sandbox = this.options.sandbox;
    const file = sandbox ? sandbox.mapPath(hostFile) : hostFile;
    const key = JSON.stringify([file, spec.function, spec.python ?? "", [...spec.env].sort(), spec.workers]);
    let pool = this.pools.get(key);
    if (!pool) {
      pool = new ScriptPool({ runtime, file, function: spec.function, cwd: dirname(sandbox ? hostFile : file), env: spec.env, ...(this.options.parentEnv ? { parentEnv: this.options.parentEnv } : {}), ...(spec.python ? { python: spec.python } : {}), workers: spec.workers, ...(sandbox ? { wrap: launch => sandbox.wrap(launch) } : {}) });
      this.pools.set(key, pool);
    }
    return pool;
  }

  private timeoutMs(spec: ScriptSpec): number { return (spec.timeoutSeconds ?? this.options.defaultTimeoutSeconds ?? SCRIPT_LIMITS.timeoutMs / 1000) * 1000; }

  private async call(spec: ScriptSpec, args: unknown[]): Promise<unknown> {
    const pool = this.pool(spec);
    return pool.call(args, { timeoutMs: this.timeoutMs(spec), ...(this.options.signal ? { signal: this.options.signal } : {}) });
  }

  /** Runs a `script` assertion. Anything wrong with the script is inconclusive, never a pass. */
  async assertion(spec: ScriptSpec & { threshold?: number }, reply: string, context: ScriptCaseContext): Promise<AssertionResult> {
    const inconclusive = (detail: string): AssertionResult => ({ type: "script", status: "inconclusive", detail: oneLine(detail) });
    let raw: unknown;
    try { raw = await this.call(spec, [reply, { prompt: context.prompt, vars: context.vars, target: context.target ?? "", case: context.case ?? "" }]); }
    catch (error) { return inconclusive(this.describe(error, spec)); }
    return normalizeScriptAssertion(raw, spec.threshold ?? 0.5);
  }

  /** Calls a `script` target: `(prompt, options, context)`. In a conversation `context` also has `messages`, `sessionId` and `turn`; single-turn calls are unchanged. */
  async send(spec: ScriptSpec, name: string, prompt: string, context: Partial<ScriptCaseContext> = {}, conversation?: ScriptConversation): Promise<ScriptTargetResult> {
    let raw: unknown;
    const extra = conversation ? { messages: conversation.messages.map(m => ({ role: m.role, content: m.content })), sessionId: conversation.sessionId, turn: conversation.turn } : {};
    try { raw = await this.call(spec, [prompt, { timeoutMs: this.timeoutMs(spec) }, { target: name, vars: context.vars ?? {}, case: context.case ?? "", prompt: context.promptId ?? "", ...extra }]); }
    catch (error) { return { ok: false, error: this.describe(error, spec) }; }
    return normalizeScriptTarget(raw);
  }

  private describe(error: unknown, spec: ScriptSpec): string {
    if (error instanceof ScriptPathError) return error.message;
    if (error instanceof ScriptWorkerError) {
      const tail = error.stderr ? ` (stderr: ${oneLine(error.stderr.slice(-300), 300)})` : "";
      return `${spec.file}: ${error.message}${tail}`;
    }
    return `${spec.file}: ${error instanceof Error ? error.message : String(error)}`;
  }

  async close(): Promise<void> { await Promise.all([...this.pools.values()].map(pool => pool.close())); this.pools.clear(); }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** bool -> pass or fail; number -> score against the threshold; { pass, score, reason } -> as given. Anything else is inconclusive. */
export function normalizeScriptAssertion(raw: unknown, threshold: number): AssertionResult {
  const make = (status: AssertionResult["status"], detail: string): AssertionResult => ({ type: "script", status, detail: oneLine(detail) });
  if (typeof raw === "boolean") return make(raw ? "pass" : "fail", raw ? "the script returned true" : "the script returned false");
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return make("inconclusive", "the script returned a score that is not a finite number");
    return make(raw >= threshold ? "pass" : "fail", `score ${raw}, threshold ${threshold}`);
  }
  if (isObject(raw)) {
    const reason = typeof raw["reason"] === "string" ? raw["reason"] : "";
    const score = raw["score"];
    if (score !== undefined && (typeof score !== "number" || !Number.isFinite(score))) return make("inconclusive", "the script returned a score that is not a finite number");
    if (raw["pass"] !== undefined && typeof raw["pass"] !== "boolean") return make("inconclusive", "the script returned a pass that is not true or false");
    const pass = typeof raw["pass"] === "boolean" ? raw["pass"] : typeof score === "number" ? score >= threshold : undefined;
    if (pass === undefined) return make("inconclusive", "the script returned an object with neither pass nor score");
    return make(pass ? "pass" : "fail", `${reason || (pass ? "passed" : "failed")}${typeof score === "number" ? ` (score ${score})` : ""}`);
  }
  return make("inconclusive", "the script must return true/false, a number, or an object with pass, score and reason");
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
