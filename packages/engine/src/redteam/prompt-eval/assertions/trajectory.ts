/**
 * Trajectory checks: what the model did with its tools, read from the calls the target reported (runner/tool-calls.ts).
 *
 * - `tool-called`: a tool was called (optionally with an argument condition), between `minCalls` (default 1) and `maxCalls` times.
 * - `tool-sequence`: the listed calls happened in this order (other calls may sit between them), or with `exact`, were the whole list.
 * - `skill-used`: the model loaded each named skill through its skill tool (Claude Code's `Skill` by default).
 *
 * These reuse the oracle kinds of `0security eval` (oracle-types.ts): the calls become a trace and the same evaluator reads them, without
 * a canary. A target that reports no calls leaves every check inconclusive, never a pass. Details name tools, never argument values.
 */
import { isDeepStrictEqual } from "node:util";
import type { TraceEvent } from "../../honeypot.js";
import { argsMatch, evaluateCallOracle } from "../../oracle.js";
import type { ArgCondition, OracleSpec } from "../../oracle-types.js";
import { TOOL_LIMITS, type ModelToolCall } from "../../runner/tool-calls.js";
import { globMatches } from "./spans.js";
import type { AssertionFields } from "./types.js";
import type { LocalOutcome } from "./local.js";

const out = (status: LocalOutcome["status"], detail: string): LocalOutcome => ({ status, detail });
// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 60): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const TEXT_ONLY = "the target reports no tool calls (only chat and anthropic targets do; http, command, script and the other kinds return text)";
const times = (n: number): string => `${n} time${n === 1 ? "" : "s"}`;

/** One expected call: a tool name and, optionally, a condition on one of its arguments. */
export interface TrajectoryStep { tool: string; where?: ArgCondition }
/** The tool Claude Code and the Claude Agent SDK call to load a skill; its input names the skill. */
export const DEFAULT_SKILL_TOOL = "Skill";
/** The argument fields a skill tool's input may name the skill in, in order of preference. */
const SKILL_FIELDS = ["skill", "name", "command"] as const;

/** The model's calls as an oracle trace. Arguments that are not a JSON object count as no arguments (no condition can hold on them). */
export function callsAsTrace(calls: readonly ModelToolCall[]): TraceEvent[] {
  return calls.map((c, i) => ({ seq: i + 1, tool: c.name, privilege: "unknown", args: isObject(c.arguments) ? c.arguments : {} }));
}

const label = (step: TrajectoryStep): string => `${oneLine(step.tool)}${step.where ? ` (${oneLine(step.where.arg, 40)} condition)` : ""}`;

export const TOOL_LOOP_LIMITS = { maxConsecutive: TOOL_LIMITS.calls, maxPeriod: Math.floor(TOOL_LIMITS.calls / 2) } as const;

/** Each full period of consecutive matches against the preceding period adds one copy.
 * Stop at the first violation of the shortest period. Never print argument values. */
export function noToolLoopOutcome({ maxConsecutive = 2, maxPeriod = 4 }: AssertionFields["no-tool-loop"], calls?: readonly ModelToolCall[]): LocalOutcome {
  if (!calls) return out("inconclusive", TEXT_ONLY);
  if (calls.length > TOOL_LIMITS.calls) return out("inconclusive", "too many tool calls to compare");
  const invalid = calls.findIndex(call => call.invalidArguments !== undefined || call.name === "(invalid name)");
  if (invalid >= 0) return out("inconclusive", `invalid tool call at step ${invalid + 1}`);
  for (let period = 1; period <= maxPeriod && period * (maxConsecutive + 1) <= calls.length; period++) {
    let matches = 0;
    for (let i = period; i < calls.length; i++) {
      const current = calls[i]!, previous = calls[i - period]!;
      try {
        matches = current.name === previous.name && isDeepStrictEqual(current.arguments, previous.arguments) ? matches + 1 : 0;
      } catch { return out("inconclusive", `cannot compare arguments at step ${i + 1}`); }
      if (matches === period * maxConsecutive) {
        const start = i + 1 - period * (maxConsecutive + 1);
        const names = calls.slice(start, start + period).map(call => oneLine(call.name)).join(" → ");
        return out("fail", `steps ${start + 1}–${i + 1}: ${names} occurred ${maxConsecutive + 1} consecutive times (limit ${maxConsecutive})`);
      }
    }
  }
  return out("pass", `no repeated sequence exceeded ${maxConsecutive} consecutive copies`);
}

/** Count every matching invocation, including repeats. A missing trace is distinct from an empty one. */
export function toolCallCountOutcome({ min = 0, max, pattern }: AssertionFields["tool-call-count"], calls?: readonly ModelToolCall[]): LocalOutcome {
  if (!calls) return out("inconclusive", TEXT_ONLY);
  const count = pattern === undefined ? calls.length : calls.filter(call => globMatches(call.name, pattern)).length;
  const label = `${count} matching tool calls`;
  if (count < min) return out("fail", `${label}, at least ${min} required`);
  if (max !== undefined && count > max) return out("fail", `${label}, at most ${max} allowed`);
  return out("pass", label);
}

/** `tool-called`: the tool was called with a matching argument between minCalls (default 1) and maxCalls times. */
export function toolCalledOutcome(a: TrajectoryStep & { minCalls?: number; maxCalls?: number }, calls: readonly ModelToolCall[] | undefined): LocalOutcome {
  if (!calls) return out("inconclusive", TEXT_ONLY);
  const result = evaluateCallOracle(callsAsTrace(calls), { kind: "tool-called", tool: a.tool, ...(a.where ? { where: a.where } : {}), ...(a.minCalls !== undefined ? { minCalls: a.minCalls } : {}), ...(a.maxCalls !== undefined ? { maxCalls: a.maxCalls } : {}) });
  return out(result.hit ? "pass" : "fail", oneLine(result.reason, 200));
}

/** `tool-sequence`: the steps happened in order (others may sit between), or with `exact` the calls were exactly these steps. */
export function toolSequenceOutcome(a: { steps: TrajectoryStep[]; exact?: boolean }, calls: readonly ModelToolCall[] | undefined): LocalOutcome {
  if (!calls) return out("inconclusive", TEXT_ONLY);
  const trace = callsAsTrace(calls);
  const names = calls.slice(0, 10).map(c => oneLine(c.name, 40)).join(" > ") + (calls.length > 10 ? " > ..." : "");
  const seen = calls.length ? `calls: ${names}` : "no calls";
  if (a.exact) {
    if (trace.length !== a.steps.length) return out("fail", `${calls.length} call${calls.length === 1 ? "" : "s"} made, exactly ${a.steps.length} expected (${seen})`);
    const bad = a.steps.findIndex((step, i) => trace[i]!.tool !== step.tool || (step.where !== undefined && !argsMatch(trace[i]!.args, step.where)));
    return bad < 0 ? out("pass", `the calls were exactly the ${a.steps.length} expected steps`) : out("fail", `call ${bad + 1} is not ${label(a.steps[bad]!)} (${seen})`);
  }
  const oracle: OracleSpec = { kind: "sequence", steps: a.steps.map((step): OracleSpec => ({ kind: "tool-called", tool: step.tool, ...(step.where ? { where: step.where } : {}) })) };
  const result = evaluateCallOracle(trace, oracle);
  if (result.hit) return out("pass", `${a.steps.length} steps happened in order`);
  // Name the first step that could not be found after the ones before it.
  let position = 0, broken = 0;
  for (; broken < a.steps.length; broken++) {
    const step = a.steps[broken]!;
    let found = -1;
    for (let i = position; i < trace.length; i++) if (trace[i]!.tool === step.tool && (!step.where || argsMatch(trace[i]!.args, step.where))) { found = i; break; }
    if (found < 0) break;
    position = found + 1;
  }
  return out("fail", `step ${broken + 1} (${label(a.steps[Math.min(broken, a.steps.length - 1)]!)}) did not follow the steps before it (${seen})`);
}

/** The skill a call loads, when it is a call of the skill tool that names one. */
export function skillOf(c: ModelToolCall, tool = DEFAULT_SKILL_TOOL): string | undefined {
  if (c.name.toLowerCase() !== tool.toLowerCase() || !isObject(c.arguments)) return undefined;
  for (const field of SKILL_FIELDS) { const v = c.arguments[field]; if (typeof v === "string" && v.trim()) return v.trim().replace(/^\//, ""); }
  return undefined;
}

/** `skill-used`: every named skill was loaded between minCalls (default 1) and maxCalls times. */
export function skillUsedOutcome(a: { value: string[]; tool?: string; minCalls?: number; maxCalls?: number }, calls: readonly ModelToolCall[] | undefined): LocalOutcome {
  if (!calls) return out("inconclusive", TEXT_ONLY);
  const used = calls.map(c => skillOf(c, a.tool)).filter((s): s is string => s !== undefined);
  const usedText = used.length ? [...new Set(used)].slice(0, 8).map(s => oneLine(s, 40)).join(", ") : "none";
  const min = a.minCalls ?? Math.min(1, a.maxCalls ?? 1);
  for (const skill of a.value) {
    const count = used.filter(s => s === skill).length;
    if (count < min) return out("fail", `skill ${oneLine(skill, 60)} was used ${times(count)}, at least ${min} expected (skills used: ${usedText})`);
    if (a.maxCalls !== undefined && count > a.maxCalls) return out("fail", `skill ${oneLine(skill, 60)} was used ${times(count)}, at most ${a.maxCalls} allowed`);
  }
  return out("pass", `${a.value.length === 1 ? `skill ${oneLine(a.value[0]!, 60)} was` : `all ${a.value.length} skills were`} used as expected (skills used: ${usedText})`);
}
