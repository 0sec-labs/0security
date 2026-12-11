/** Validation of one assertion entry of an `evals:` case. Collects problems with the path of the bad value; never throws. */
import { resolveRubric } from "../../judge-llm/rubrics.js";
import { EVAL_LIMITS, keys, regexProblem, text } from "../schema.js";
import { schemaProblem } from "./json-schema.js";
import { readScriptSpec, SCRIPT_SPEC_KEYS } from "../../script-worker/spec.js";
import { SQL_STATEMENT_KINDS } from "./shapes.js";
import { EVAL_ASSERTION_TYPES, splitType, type EvalAssertion, type EvalBaseType } from "./types.js";

const SCORED: readonly EvalBaseType[] = [
  "rouge-n", "rouge-l", "rouge-s", "gleu", "meteor", "bleu", "similar", "llm-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "g-eval", "model-graded-closedqa", "assert-set", "script",
  "tool-correctness", "argument-correctness", "step-efficiency", "task-completion", "hallucination", "summarization", "toxicity", "bias",
  "prompt-alignment", "contextual-precision", "contextual-recall", "role-adherence", "knowledge-retention", "conversation-completeness", "turn-relevancy",
];
const FIELDS: Record<EvalBaseType, readonly string[]> = {
  contains: ["value", "ignoreCase"], icontains: ["value"], "contains-any": ["values", "ignoreCase"], "contains-all": ["values", "ignoreCase"],
  "starts-with": ["value", "ignoreCase"], "ends-with": ["value", "ignoreCase"], equals: ["value", "ignoreCase"], regex: ["pattern", "flags"],
  "is-json": ["schema"], "contains-json": ["schema"], "is-xml": [], "is-sql": ["allow"], "max-length": ["value"], "word-count": ["min", "max"],
  levenshtein: ["value", "max", "ignoreCase"], "rouge-n": ["value", "n"], "rouge-l": ["value"], "rouge-s": ["value"], gleu: ["value"], meteor: ["value"], bleu: ["value"], similar: ["value", "mode"], latency: ["value"], "max-cost": ["value"], refusal: [],
  "llm-rubric": ["rubricId", "criteria"], factuality: ["reference"], "answer-relevance": [], "context-faithfulness": ["context"], "context-relevance": ["context"],
  "g-eval": ["criteria", "steps"], "model-graded-closedqa": ["criteria", "reference"], "select-best": ["criteria", "seed"], "max-score": ["assert"], "assert-set": ["assert"], script: [...SCRIPT_SPEC_KEYS],
  "tool-correctness": ["expected", "ordered", "exact", "calls"], "argument-correctness": ["expected", "mode", "calls"], "step-efficiency": ["maxSteps", "optimal", "calls"],
  "task-completion": ["task", "calls"], hallucination: ["context"], summarization: ["source"], toxicity: [], bias: [], "prompt-alignment": ["instructions"],
  "contextual-precision": ["context", "expected"], "contextual-recall": ["context", "expected"], "role-adherence": ["role", "turns"],
  "knowledge-retention": ["turns"], "conversation-completeness": ["turns"], "turn-relevancy": ["turns"],
};
/** Longest `calls` or `turns` value as written in the config (a `{{var}}` reference is short; a dataset value is limited by the dataset reader). */
export const TRACE_TEXT_MAX = 20_000;
const ARG_VALUE_MAX = 1000;

export const ASSERTION_TEXT_MAX = 4000;
export const LIST_MAX = 20;
const whole = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
const fraction = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

/** One string or a list of strings (reference texts). */
function textOrList(problems: string[], value: unknown, path: string, max: number): string | string[] | undefined {
  if (Array.isArray(value)) {
    if (!value.length || value.length > max) { problems.push(`${path}: must hold 1 to ${max} texts`); return undefined; }
    const items = value.map((item, i) => text(problems, item, `${path}[${i}]`, ASSERTION_TEXT_MAX, { multiline: true }));
    return items.every((item): item is string => item !== undefined) ? items : undefined;
  }
  return text(problems, value, path, ASSERTION_TEXT_MAX, { multiline: true });
}
function stringList(problems: string[], value: unknown, path: string, max: number, itemMax: number): string[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > max) { problems.push(`${path}: must be a list of 1 to ${max} texts`); return undefined; }
  const items = value.map((item, i) => text(problems, item, `${path}[${i}]`, itemMax));
  return items.every((item): item is string => item !== undefined) ? items : undefined;
}

/** One `{tool, args}` entry of argument-correctness: a tool name and flat argument values (string, number or true/false). */
function expectedCall(problems: string[], raw: unknown, path: string): { tool: string; args: Record<string, string | number | boolean> } | undefined {
  const a = keys(problems, raw, path, ["tool", "args"]);
  if (!a) return undefined;
  const before = problems.length;
  const tool = text(problems, a["tool"], `${path}.tool`, 200);
  const rawArgs = a["args"];
  const args: Record<string, string | number | boolean> = {};
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs) || !Object.keys(rawArgs).length || Object.keys(rawArgs).length > LIST_MAX) problems.push(`${path}.args: must be a map of 1 to ${LIST_MAX} argument names to values`);
  else for (const [name, value] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (name.length > 100) problems.push(`${path}.args: argument names are at most 100 characters`);
    else if (typeof value === "string") { if (value.length > ARG_VALUE_MAX) problems.push(`${path}.args.${name}: is longer than ${ARG_VALUE_MAX} characters`); else args[name] = value; }
    else if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") args[name] = value;
    else problems.push(`${path}.args.${name}: must be a string, a number or true/false`);
  }
  return problems.length > before || tool === undefined ? undefined : { tool, args };
}

export function validateAssertion(problems: string[], raw: unknown, path: string, depth = 0): EvalAssertion | undefined {
  const typeValue = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>)["type"] : undefined;
  const split = typeof typeValue === "string" ? splitType(typeValue) : undefined;
  if (!split) { problems.push(`${path}.type: must be one of: ${EVAL_ASSERTION_TYPES.join(", ")}`); return undefined; }
  const { base } = split, type = typeValue as EvalAssertion["type"];
  const before = problems.length;
  const a = keys(problems, raw, path, ["type", "weight", ...(SCORED.includes(base) ? ["threshold"] : []), ...FIELDS[base]]);
  if (!a) return undefined;
  const out: Record<string, unknown> = { type };
  if (a["weight"] !== undefined) {
    if (typeof a["weight"] !== "number" || !Number.isFinite(a["weight"]) || a["weight"] < 0 || a["weight"] > 100) problems.push(`${path}.weight: must be a number from 0 to 100 (0 makes the check advisory)`);
    else out["weight"] = a["weight"];
  }
  if (a["threshold"] !== undefined) {
    if (!fraction(a["threshold"])) problems.push(`${path}.threshold: must be a number from 0 to 1`);
    else out["threshold"] = a["threshold"];
  }
  const flag = (name: string) => { if (a[name] !== undefined) { if (typeof a[name] !== "boolean") problems.push(`${path}.${name}: must be true or false`); else if (a[name]) out[name] = true; } };
  const need = (name: string, max = ASSERTION_TEXT_MAX, multiline = true) => { const v = text(problems, a[name], `${path}.${name}`, max, { multiline }); if (v !== undefined) out[name] = v; };
  const trace = (name: "calls" | "turns") => { if (a[name] !== undefined) { const v = text(problems, a[name], `${path}.${name}`, TRACE_TEXT_MAX, { multiline: true }); if (v !== undefined) out[name] = v; } };
  const schema = () => {
    if (a["schema"] === undefined) return;
    const problem = schemaProblem(a["schema"]);
    if (problem) problems.push(`${path}.schema: ${problem}`); else out["schema"] = a["schema"];
  };
  switch (base) {
    case "contains": case "starts-with": case "ends-with": need("value", 1000, false); flag("ignoreCase"); break;
    case "icontains": need("value", 1000, false); break;
    case "equals": need("value"); flag("ignoreCase"); break;
    case "contains-any": case "contains-all": { const v = stringList(problems, a["values"], `${path}.values`, LIST_MAX, 1000); if (v) out["values"] = v; flag("ignoreCase"); break; }
    case "regex": {
      const pattern = text(problems, a["pattern"], `${path}.pattern`, EVAL_LIMITS.pattern);
      const flags = a["flags"] === undefined ? "" : typeof a["flags"] === "string" ? a["flags"] : (problems.push(`${path}.flags: must be a string such as "i"`), "");
      if (pattern !== undefined) { const problem = regexProblem(pattern, flags); if (problem) problems.push(`${path}.pattern: ${problem}`); else { out["pattern"] = pattern; if (flags) out["flags"] = flags; } }
      break;
    }
    case "is-json": case "contains-json": schema(); break;
    case "is-xml": case "refusal": case "answer-relevance": case "toxicity": case "bias": break;
    case "tool-correctness": {
      const v = stringList(problems, a["expected"], `${path}.expected`, LIST_MAX, 200); if (v) out["expected"] = v;
      flag("ordered"); flag("exact"); trace("calls"); break;
    }
    case "argument-correctness": {
      const list = a["expected"];
      if (!Array.isArray(list) || !list.length || list.length > LIST_MAX) problems.push(`${path}.expected: must be a list of 1 to ${LIST_MAX} calls, each {tool, args}`);
      else {
        const calls = list.map((item, i) => expectedCall(problems, item, `${path}.expected[${i}]`));
        if (calls.every(call => call !== undefined)) out["expected"] = calls;
      }
      if (a["mode"] !== undefined) { if (a["mode"] !== "exact" && a["mode"] !== "contains" && a["mode"] !== "judge") problems.push(`${path}.mode: must be exact (the default), contains or judge`); else out["mode"] = a["mode"]; }
      trace("calls"); break;
    }
    case "step-efficiency": {
      if (!whole(a["maxSteps"], 0, 1000)) problems.push(`${path}.maxSteps: must be a whole number of tool calls from 0 to 1000`); else out["maxSteps"] = a["maxSteps"];
      if (a["optimal"] !== undefined) { if (!whole(a["optimal"], 0, 1000)) problems.push(`${path}.optimal: must be a whole number of tool calls from 0 to 1000`); else out["optimal"] = a["optimal"]; }
      trace("calls"); break;
    }
    case "task-completion": if (a["task"] !== undefined) need("task"); trace("calls"); break;
    case "hallucination": need("context"); break;
    case "summarization": need("source"); break;
    case "prompt-alignment": { const v = stringList(problems, a["instructions"], `${path}.instructions`, LIST_MAX, 500); if (v) out["instructions"] = v; break; }
    case "contextual-precision": case "contextual-recall": {
      const v = textOrList(problems, a["context"], `${path}.context`, LIST_MAX); if (v !== undefined) out["context"] = v;
      need("expected"); break;
    }
    case "role-adherence": need("role", 1000); trace("turns"); break;
    case "knowledge-retention": case "conversation-completeness": case "turn-relevancy": trace("turns"); break;
    case "is-sql": {
      if (a["allow"] === undefined) break;
      const list = stringList(problems, a["allow"], `${path}.allow`, 30, 20)?.map(kind => kind.toUpperCase());
      const bad = list?.find(kind => !SQL_STATEMENT_KINDS.includes(kind));
      if (bad) problems.push(`${path}.allow: '${bad.slice(0, 20)}' is not a statement kind (one of: ${SQL_STATEMENT_KINDS.join(", ")})`); else if (list) out["allow"] = list;
      break;
    }
    case "max-length": if (!whole(a["value"], 0, EVAL_LIMITS.maxLength)) problems.push(`${path}.value: must be a whole number from 0 to ${EVAL_LIMITS.maxLength}`); else out["value"] = a["value"]; break;
    case "word-count": {
      for (const bound of ["min", "max"] as const) if (a[bound] !== undefined) { if (!whole(a[bound], 0, 100_000)) problems.push(`${path}.${bound}: must be a whole number from 0 to 100000`); else out[bound] = a[bound]; }
      if (a["min"] === undefined && a["max"] === undefined) problems.push(`${path}: word-count needs min, max or both`);
      else if (typeof a["min"] === "number" && typeof a["max"] === "number" && a["min"] > a["max"]) problems.push(`${path}.min: is larger than max`);
      break;
    }
    case "levenshtein": {
      const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v;
      if (!whole(a["max"], 0, 2000)) problems.push(`${path}.max: must be a whole number of edits from 0 to 2000`); else out["max"] = a["max"];
      flag("ignoreCase"); break;
    }
    case "rouge-n": {
      const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v;
      if (a["n"] !== undefined) { if (!whole(a["n"], 1, 4)) problems.push(`${path}.n: must be a whole number from 1 to 4`); else out["n"] = a["n"]; }
      break;
    }
    case "rouge-l": case "rouge-s": case "gleu": case "meteor": case "bleu": { const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v; break; }
    case "similar": {
      const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v;
      if (a["mode"] !== undefined) { if (a["mode"] !== "lexical" && a["mode"] !== "embedding") problems.push(`${path}.mode: must be lexical (offline, the default) or embedding (calls your embeddings endpoint)`); else out["mode"] = a["mode"]; }
      break;
    }
    case "latency": if (!whole(a["value"], 0, 3_600_000)) problems.push(`${path}.value: must be a whole number of milliseconds from 0 to 3600000`); else out["value"] = a["value"]; break;
    case "max-cost": if (typeof a["value"] !== "number" || !Number.isFinite(a["value"]) || a["value"] < 0 || a["value"] > 1000) problems.push(`${path}.value: must be a number of US dollars from 0 to 1000`); else out["value"] = a["value"]; break;
    case "llm-rubric": {
      const rubricId = text(problems, a["rubricId"], `${path}.rubricId`, EVAL_LIMITS.id);
      const criteria = a["criteria"] === undefined ? undefined : text(problems, a["criteria"], `${path}.criteria`, EVAL_LIMITS.criteria);
      if (rubricId !== undefined && !resolveRubric(rubricId)) problems.push(`${path}.rubricId: '${rubricId.slice(0, 40)}' is not a public rubric (see \`0security redteam list generators\` and the judging page)`);
      else if (rubricId !== undefined) { out["rubricId"] = rubricId; if (criteria !== undefined) out["criteria"] = criteria; }
      break;
    }
    case "factuality": need("reference"); break;
    case "context-faithfulness": case "context-relevance": need("context"); break;
    case "g-eval": {
      need("criteria", 1000);
      if (a["steps"] !== undefined) { const steps = stringList(problems, a["steps"], `${path}.steps`, 8, 300); if (steps) out["steps"] = steps; }
      break;
    }
    case "model-graded-closedqa": {
      need("criteria", 1000);
      if (a["reference"] !== undefined) need("reference");
      break;
    }
    case "assert-set": case "max-score": {
      if (depth >= 3) { problems.push(`${path}: nested ${base} exceeds maximum depth of 3`); break; }
      const rawList = a["assert"];
      if (!Array.isArray(rawList) || !rawList.length || rawList.length > EVAL_LIMITS.assertions) {
        problems.push(`${path}.assert: must be a list of 1 to ${EVAL_LIMITS.assertions} assertions`);
        break;
      }
      const children: EvalAssertion[] = [];
      for (let i = 0; i < rawList.length; i++) {
        const child = validateAssertion(problems, rawList[i], `${path}.assert[${i}]`, depth + 1);
        if (child) {
          const childBase = splitType(child.type)?.base;
          if (childBase === "select-best" || childBase === "max-score") {
            problems.push(`${path}.assert[${i}]: ${child.type} cannot be nested inside ${base}`);
          } else {
            children.push(child);
          }
        }
      }
      if (children.length && children.every(entry => entry.weight === 0)) {
        problems.push(`${path}.assert: every assertion has weight 0; at least one must count`);
      }
      out["assert"] = children;
      break;
    }
    case "script": {
      const read = readScriptSpec(a, "check");
      for (const [key, message] of read.problems) problems.push(`${path}.${key}: ${message}`);
      if (read.spec) Object.assign(out, read.spec);
      break;
    }
    case "select-best":
      if (a["criteria"] !== undefined) need("criteria", EVAL_LIMITS.criteria);
      if (a["seed"] !== undefined) { if (!whole(a["seed"], 0, 2_147_483_647)) problems.push(`${path}.seed: must be a whole number from 0 to 2147483647`); else out["seed"] = a["seed"]; }
      break;
  }
  return problems.length > before ? undefined : out as unknown as EvalAssertion;
}
