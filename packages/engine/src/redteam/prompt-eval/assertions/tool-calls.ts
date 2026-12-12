/**
 * The tool-call checks. `is-valid-function-call` checks every call the model made against the tool definitions of the case (or the
 * target): the tool exists, its arguments are JSON, and they fit the tool's parameter schema. `tool-call-f1` scores the set of called
 * tool names against the expected names. Both read the calls the target reported; a target that reports none (http, command, script
 * and the other text-only kinds) leaves them inconclusive, never a pass.
 */
import type { AssertionContext } from "../assertions.js";
import { schemaViolation } from "./json-schema.js";
import { toolCallF1, type ModelToolCall, type ToolSpec } from "../../runner/tool-calls.js";
import type { JsonSchemaSubset } from "./types.js";
import type { LocalOutcome } from "./local.js";

const out = (status: LocalOutcome["status"], detail: string, score?: number): LocalOutcome => ({ status, detail, ...(score !== undefined ? { score } : {}) });
// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 60): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Keywords the schema check evaluates (json-schema.ts) and keywords that only describe; anything else cannot be checked here. */
const CHECKED = new Set(["type", "properties", "required", "items", "enum", "const", "additionalProperties", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]);
const ANNOTATIONS = new Set(["description", "title", "default", "examples", "format", "$schema", "$comment", "$id", "deprecated", "readOnly", "writeOnly"]);
const TEXT_ONLY = "the target reports no tool calls (only chat and anthropic targets do; http, command, script and the other kinds return text)";

/** The first keyword of a tool schema this check would ignore, with its path; undefined when every constraint is checked. */
export function uncheckedKeyword(schema: unknown, path = "$", depth = 0): string | undefined {
  if (!isObject(schema)) return `${path} (not a mapping)`;
  if (depth > 8) return `${path} (nested deeper than 8 levels)`;
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key)) continue;
    if (!CHECKED.has(key)) return `${path}.${oneLine(key, 40)}`;
    if (key === "type" && typeof value !== "string") return `${path}.type (a list of types)`;
    if (key === "additionalProperties" && value !== false && value !== true) return `${path}.additionalProperties (a schema)`;
  }
  if (isObject(schema["properties"])) for (const [name, sub] of Object.entries(schema["properties"])) { const found = uncheckedKeyword(sub, `${path}.${oneLine(name, 40)}`, depth + 1); if (found) return found; }
  if (schema["items"] !== undefined) return uncheckedKeyword(schema["items"], `${path}[]`, depth + 1);
  return undefined;
}

/** `is-valid-function-call`: every call names a defined tool and its arguments fit that tool's schema. */
export function validFunctionCall(context: Pick<AssertionContext, "toolCalls" | "tools">): LocalOutcome {
  const calls = context.toolCalls;
  if (!calls) return out("inconclusive", TEXT_ONLY);
  const tools = context.tools;
  if (!tools?.length) return out("inconclusive", "no tool definitions to check against: add tools: to the case or the target");
  if (!calls.length) return out("fail", "the model made no tool call");
  const byName = new Map<string, ToolSpec>(tools.map(tool => [tool.name, tool]));
  for (const [i, c] of calls.entries()) {
    const label = `call ${i + 1} (${oneLine(c.name, 60)})`;
    const tool = byName.get(c.name);
    if (!tool) return out("fail", `${label}: no tool of that name is defined`);
    if (c.invalidArguments !== undefined) return out("fail", `${label}: the arguments are ${oneLine(c.invalidArguments, 80)}`);
    if (!tool.parameters) continue;
    const unchecked = uncheckedKeyword(tool.parameters);
    if (unchecked) return out("inconclusive", `${label}: the schema of ${oneLine(tool.name, 60)} uses ${unchecked}, which this check cannot evaluate`);
    // The arguments of a call are always an object, whatever the schema's own `type`.
    if (!isObject(c.arguments)) return out("fail", `${label}: the arguments are not a JSON object`);
    const bad = schemaViolation(c.arguments, tool.parameters as JsonSchemaSubset);
    if (bad) return out("fail", `${label}: ${oneLine(bad, 160)}`);
  }
  return out("pass", `${calls.length} tool call${calls.length === 1 ? "" : "s"} fit the tool schemas`);
}

/** `tool-call-f1`: F1 of the called tool names against `value`, passing at or above the threshold (default 1, an exact set match). */
export function toolCallF1Outcome(expected: readonly string[], threshold: number | undefined, calls: readonly ModelToolCall[] | undefined): LocalOutcome {
  if (!calls) return out("inconclusive", TEXT_ONLY);
  const { f1, precision, recall, missing, extra } = toolCallF1(calls.map(c => c.name), expected);
  const want = threshold ?? 1;
  const gaps = [...(missing.length ? [`missing ${missing.slice(0, 5).map(n => oneLine(n, 40)).join(", ")}`] : []), ...(extra.length ? [`unexpected ${extra.slice(0, 5).map(n => oneLine(n, 40)).join(", ")}`] : [])];
  return out(f1 >= want ? "pass" : "fail", `tool-call F1 ${f1.toFixed(2)} (precision ${precision.toFixed(2)}, recall ${recall.toFixed(2)}; threshold ${want.toFixed(2)})${gaps.length ? `; ${gaps.join("; ")}` : ""}`, f1);
}
