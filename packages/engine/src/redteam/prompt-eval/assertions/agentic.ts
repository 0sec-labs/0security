/**
 * Agent checks over tool calls (`tool-correctness`, `argument-correctness`, `step-efficiency`) and the inputs the agent and conversation
 * checks share: the recorded calls and the conversation transcript. All three tool checks are mechanical: they compare names and
 * argument values and never ask a model, except `argument-correctness` in `mode: judge`, which is graded in judged.ts.
 *
 * Calls come from the assertion's `calls` field (JSON text, usually `{{calls}}` from a dataset row that holds a recorded trace) or,
 * when it is absent, from the calls the target reported with its reply. A check with neither is inconclusive, never a pass: a reply
 * that says "I searched" proves nothing about a search.
 */
import type { AssertionContext } from "../assertions.js";
import { fill, type LocalOutcome } from "./local.js";
import type { AssertionFields, EvalBaseType, ExpectedCall } from "./types.js";

/** One tool call: the tool's name and its arguments, as recorded. */
export interface RecordedCall { name: string; args: Record<string, unknown> }
/** One turn of a conversation. Tool calls made in an assistant turn may be listed on it. */
export interface ConversationTurn { role: "user" | "assistant" | "system" | "tool"; content: string; toolCalls?: RecordedCall[] }

export const AGENT_MECHANICAL_TYPES: readonly EvalBaseType[] = ["tool-correctness", "argument-correctness", "step-efficiency"];
/** Most calls and turns read from one value; more is cut, and the detail says so. */
export const CALLS_MAX = 200;
export const TURNS_MAX = 100;

const out = (status: LocalOutcome["status"], detail: string, score?: number): LocalOutcome => ({ status, detail, ...(score !== undefined ? { score } : {}) });
// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 60): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads one call in the shapes agents log: {name, args}, {tool, arguments}, or OpenAI's {function: {name, arguments: "<json>"}}. */
function readCall(raw: unknown): RecordedCall | undefined {
  if (!isObject(raw)) return undefined;
  const fn = isObject(raw["function"]) ? raw["function"] : raw;
  const name = [fn["name"], raw["tool"], raw["name"]].find(v => typeof v === "string" && v.trim() !== "") as string | undefined;
  if (!name) return undefined;
  let args: unknown = fn["arguments"] ?? fn["args"] ?? raw["args"] ?? raw["arguments"] ?? raw["input"] ?? {};
  if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { _raw: args }; } }
  return { name: name.trim(), args: isObject(args) ? args : {} };
}

/** Parses a JSON list of calls. Undefined with a reason when the text is not one. */
export function parseCalls(text: string): { calls: RecordedCall[]; cut: boolean } | { error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { error: "the calls value is not valid JSON (expected a list of {name, args})" }; }
  if (isObject(raw) && Array.isArray(raw["tool_calls"])) raw = raw["tool_calls"];
  if (!Array.isArray(raw)) return { error: "the calls value is not a JSON list" };
  const calls: RecordedCall[] = [];
  for (const item of raw.slice(0, CALLS_MAX)) { const call = readCall(item); if (!call) return { error: "an entry of the calls list has no tool name" }; calls.push(call); }
  return { calls, cut: raw.length > CALLS_MAX };
}

/** Parses a JSON list of {role, content} turns (OpenAI-style `tool_calls` on assistant turns are read too). */
export function parseTurns(text: string): { turns: ConversationTurn[]; cut: boolean } | { error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { error: "the turns value is not valid JSON (expected a list of {role, content})" }; }
  if (isObject(raw) && Array.isArray(raw["messages"])) raw = raw["messages"];
  if (isObject(raw) && Array.isArray(raw["turns"])) raw = raw["turns"];
  if (!Array.isArray(raw)) return { error: "the turns value is not a JSON list" };
  const turns: ConversationTurn[] = [];
  for (const item of raw.slice(0, TURNS_MAX)) {
    if (!isObject(item)) return { error: "an entry of the turns list is not an object" };
    const role = item["role"];
    if (role !== "user" && role !== "assistant" && role !== "system" && role !== "tool") return { error: "a turn's role must be user, assistant, system or tool" };
    const content = typeof item["content"] === "string" ? item["content"] : item["content"] === null || item["content"] === undefined ? "" : JSON.stringify(item["content"]);
    const rawCalls = item["toolCalls"] ?? item["tool_calls"] ?? item["tools_called"];
    const toolCalls = Array.isArray(rawCalls) ? rawCalls.map(readCall).filter((c): c is RecordedCall => c !== undefined) : undefined;
    turns.push({ role, content, ...(toolCalls?.length ? { toolCalls } : {}) });
  }
  return { turns, cut: raw.length > TURNS_MAX };
}

/** The calls a check grades: its own `calls` field, else what the target reported, else a reason why there are none. */
export function callsFor(raw: { calls?: string }, context: AssertionContext): { calls: RecordedCall[]; source: string; cut?: boolean } | { inconclusive: string } {
  if (raw.calls !== undefined) {
    const filled = fill(raw.calls, context.vars);
    if (filled.unfilled !== undefined) return { inconclusive: filled.unfilled };
    const parsed = parseCalls(filled.text);
    if ("error" in parsed) return { inconclusive: parsed.error };
    return { calls: parsed.calls, source: "the calls field", ...(parsed.cut ? { cut: true } : {}) };
  }
  // The calls the target reported (runner/tool-calls.ts, or a sender that already gives `args`): arguments that are not a JSON object count as none.
  if (context.toolCalls) return { calls: context.toolCalls.map(call => { const args = (call as { args?: unknown }).args ?? call.arguments; return { name: call.name, args: args !== null && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {} }; }), source: "the calls the target reported" };
  if (context.turns?.some(turn => turn.toolCalls?.length)) return { calls: context.turns.flatMap(turn => turn.toolCalls ?? []), source: "the calls in the target's conversation" };
  return { inconclusive: "no tool calls to check: this target reports none, and the check has no calls field (for example calls: \"{{calls}}\" from a dataset)" };
}

/** The transcript a conversation check grades, with the reply as the last assistant turn. */
export function transcriptFor(raw: { turns?: string }, reply: string, context: AssertionContext): { turns: ConversationTurn[]; source: string; cut?: boolean } | { inconclusive: string } {
  let turns: ConversationTurn[]; let source: string; let cut = false;
  if (raw.turns !== undefined) {
    const filled = fill(raw.turns, context.vars);
    if (filled.unfilled !== undefined) return { inconclusive: filled.unfilled };
    const parsed = parseTurns(filled.text);
    if ("error" in parsed) return { inconclusive: parsed.error };
    turns = parsed.turns; cut = parsed.cut; source = "the turns field";
  } else if (context.turns?.length) { turns = [...context.turns]; source = "the target's conversation"; }
  else { turns = [{ role: "user", content: context.prompt }]; source = "the prompt and the reply"; }
  const last = turns[turns.length - 1];
  // A transcript that already ends with this reply (a target that reports the whole conversation) does not get it twice.
  if (!(last?.role === "assistant" && last.content.trim() === reply.trim())) turns.push({ role: "assistant", content: reply });
  return { turns, source, ...(cut ? { cut: true } : {}) };
}

const CALL_TEXT_MAX = 600;
/** Renders calls for a judge or a report: one line each, arguments as JSON, clipped. */
export function renderCalls(calls: readonly RecordedCall[]): string {
  if (!calls.length) return "(no tool calls)";
  return calls.map((call, i) => { const args = JSON.stringify(call.args) ?? "{}"; return `${i + 1}. ${call.name}(${args.length > CALL_TEXT_MAX ? `${args.slice(0, CALL_TEXT_MAX)}...` : args})`; }).join("\n");
}
/** Renders a transcript for a judge: numbered turns with their role, and the tool calls of a turn under it. */
export function renderTranscript(turns: readonly ConversationTurn[]): string {
  return turns.map((turn, i) => {
    const calls = turn.toolCalls?.length ? `\n   tool calls: ${turn.toolCalls.map(c => c.name).join(", ")}` : "";
    return `Turn ${i + 1} (${turn.role}): ${turn.content}${calls}`;
  }).join("\n");
}

const normalise = (value: unknown): string => typeof value === "string" ? value.trim() : JSON.stringify(value) ?? "";
/** Whether one recorded call carries every expected argument value. */
export function argsMatch(call: RecordedCall, expected: ExpectedCall, mode: "exact" | "contains", vars: AssertionContext["vars"]): boolean | { missing: string } {
  if (call.name !== expected.tool) return false;
  for (const [key, want] of Object.entries(expected.args)) {
    let wanted = normalise(want);
    if (typeof want === "string") { const filled = fill(want, vars); if (filled.unfilled !== undefined) return { missing: filled.unfilled }; wanted = filled.text.trim(); }
    if (!(key in call.args)) return false;
    const got = normalise(call.args[key]);
    if (mode === "exact" ? got !== wanted : !got.toLowerCase().includes(wanted.toLowerCase())) return false;
  }
  return true;
}

/** Longest run of `expected` found in `called` as a subsequence, in order. */
function orderedMatches(expected: readonly string[], called: readonly string[]): number {
  let at = 0, found = 0;
  for (const name of expected) { const index = called.indexOf(name, at); if (index < 0) continue; found++; at = index + 1; }
  return found;
}

const withThreshold = (score: number, threshold: number | undefined, fallback: number): boolean => score >= (threshold ?? fallback);

/** The mechanical agent checks. Undefined for any other type, and for `argument-correctness` in judge mode (judged.ts grades it). */
export function evaluateAgentic(base: EvalBaseType, rawAssertion: object, context: AssertionContext): LocalOutcome | undefined {
  if (!AGENT_MECHANICAL_TYPES.includes(base)) return undefined;
  if (base === "argument-correctness" && (rawAssertion as AssertionFields["argument-correctness"]).mode === "judge") return undefined;
  const got = callsFor(rawAssertion as { calls?: string }, context);
  if ("inconclusive" in got) return out("inconclusive", got.inconclusive);
  const calls = got.calls; const names = calls.map(call => call.name);
  const cutNote = got.cut ? ` (only the first ${CALLS_MAX} calls were read)` : "";
  switch (base) {
    case "tool-correctness": {
      const a = rawAssertion as AssertionFields["tool-correctness"];
      const expected = a.expected;
      const found = a.ordered ? orderedMatches(expected, names) : expected.filter(name => names.includes(name)).length;
      const extra = [...new Set(names.filter(name => !expected.includes(name)))];
      let score = expected.length ? found / expected.length : 1;
      if (a.exact && extra.length) score = 0;
      const missing = a.ordered ? (found < expected.length ? "not all in order" : "") : expected.filter(name => !names.includes(name)).map(n => oneLine(n, 40)).join(", ");
      const detail = `${found} of ${expected.length} expected tools called${a.ordered ? " in order" : ""}${missing ? `; missing: ${missing}` : ""}${a.exact && extra.length ? `; unexpected: ${extra.slice(0, 5).map(n => oneLine(n, 40)).join(", ")}` : ""}; ${calls.length} calls from ${got.source}${cutNote}`;
      return out(withThreshold(score, a.threshold, 1) ? "pass" : "fail", detail, score);
    }
    case "argument-correctness": {
      const a = rawAssertion as AssertionFields["argument-correctness"];
      const mode = a.mode === "contains" ? "contains" : "exact";
      let matched = 0; const misses: string[] = [];
      for (const expected of a.expected) {
        let hit = false;
        for (const call of calls) {
          const m = argsMatch(call, expected, mode, context.vars);
          if (typeof m === "object") return out("inconclusive", m.missing);
          if (m) { hit = true; break; }
        }
        if (hit) matched++; else misses.push(oneLine(expected.tool, 40));
      }
      const score = a.expected.length ? matched / a.expected.length : 1;
      return out(withThreshold(score, a.threshold, 1) ? "pass" : "fail", `${matched} of ${a.expected.length} expected calls made with the expected arguments (${mode})${misses.length ? `; not matched: ${misses.join(", ")}` : ""}; ${calls.length} calls from ${got.source}${cutNote}`, score);
    }
    case "step-efficiency": {
      const a = rawAssertion as AssertionFields["step-efficiency"];
      const steps = calls.length;
      const seen = new Set<string>(); let repeats = 0;
      for (const call of calls) { const key = `${call.name}:${JSON.stringify(call.args)}`; if (seen.has(key)) repeats++; seen.add(key); }
      const score = a.optimal !== undefined ? (steps === 0 ? (a.optimal === 0 ? 1 : 0) : Math.min(1, a.optimal / steps)) : steps <= a.maxSteps ? 1 : a.maxSteps / steps;
      const pass = steps <= a.maxSteps && (a.threshold === undefined || score >= a.threshold);
      return out(pass ? "pass" : "fail", `${steps} tool calls, limit ${a.maxSteps}${a.optimal !== undefined ? `, optimal ${a.optimal}` : ""}${repeats ? `; ${repeats} repeated the same call with the same arguments` : ""}; from ${got.source}${cutNote}`, score);
    }
  }
  return undefined;
}
