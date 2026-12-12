/** Validation of one assertion entry of an `evals:` case. Collects problems with the path of the bad value; never throws. */
import { resolveRubric } from "../../judge-llm/rubrics.js";
import { EVAL_LIMITS, keys, regexProblem, text } from "../schema.js";
import { schemaProblem } from "./json-schema.js";
import { readScriptCheck, SCRIPT_CHECK_KEYS } from "../../script-worker/spec.js";
import { SQL_DIALECTS, SQL_STATEMENT_KINDS } from "./shapes.js";
import { splitXmlPath, XML_NAME } from "./xml.js";
import { FINISH_REASONS, normaliseFinishReason } from "../../runner/finish.js";
import { EXTERNAL_FIELDS, validateExternal } from "./external.js";
import { FREE_RUBRIC_MAX, validateGraderProvider, validateRubricPrompt } from "./grader.js";
import { parseTransform } from "../transform.js";
import { METRIC_NAME } from "../metrics.js";
import { AGENT_STEPS_MAX } from "./workspace.js";
import { CALL_COUNT_MAX, parseArgCondition } from "../../eval/suite.js";
import { SPAN_LIMITS } from "./spans.js";
import { CROSS_CELL_TYPES, EVAL_ASSERTION_TYPES, splitType, type EvalAssertion, type EvalBaseType } from "./types.js";

/** Checks that return a score, so they also take `threshold`. */
export const SCORED_ASSERTION_TYPES: readonly EvalBaseType[] = ["perplexity-score", "tool-call-f1", "rouge-n", "rouge-l", "rouge-s", "bleu", "gleu", "meteor", "model-graded-closedqa", "max-score", "assert-set", "similar", "llm-rubric", "agent-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "context-recall", "conversation-relevance", "g-eval", "script", "webhook", "classifier",
  "tool-correctness", "argument-correctness", "step-efficiency", "task-completion", "hallucination", "summarization", "toxicity", "bias",
  "prompt-alignment", "contextual-precision", "contextual-recall", "role-adherence", "knowledge-retention", "conversation-completeness", "turn-relevancy"];
/** Every model-graded check also takes its own judge endpoint and judge wording. */
const JUDGED_FIELDS = ["provider", "rubricPrompt"] as const;
const SQL_FIELDS = ["allow", "dialect", "allowedTables", "allowedColumns"] as const;
/** The fields each base type takes besides `type`, `weight`, `metric`, `transform` and `threshold` (the config JSON Schema reads this too). */
export const ASSERTION_FIELDS: Record<EvalBaseType, readonly string[]> = {
  contains: ["value", "ignoreCase"], icontains: ["value"], "contains-any": ["values", "ignoreCase"], "contains-all": ["values", "ignoreCase"],
  "starts-with": ["value", "ignoreCase"], "ends-with": ["value", "ignoreCase"], equals: ["value", "ignoreCase"], regex: ["pattern", "flags"],
  "is-json": ["schema"], "contains-json": ["schema"], "is-xml": ["requiredElements"], "contains-xml": ["requiredElements"], "is-html": [], "contains-html": [],
  "is-sql": [...SQL_FIELDS], "contains-sql": [...SQL_FIELDS], "max-length": ["value"], "word-count": ["min", "max"],
  levenshtein: ["value", "max", "ignoreCase"], "rouge-n": ["value", "n"], "rouge-l": ["value"], "rouge-s": ["value"], bleu: ["value"], gleu: ["value"], meteor: ["value", "alpha", "beta", "gamma"], similar: ["value", "mode"], latency: ["value"], "max-cost": ["value"], "finish-reason": ["value"], perplexity: ["value"], "perplexity-score": [], refusal: [], guardrails: [], "is-valid-function-call": [], "tool-call-f1": ["value"],
  "tool-called": ["tool", "where", "minCalls", "maxCalls"], "tool-sequence": ["steps", "exact"], "skill-used": ["value", "tool", "minCalls", "maxCalls"],
  "trace-span-count": ["pattern", "min", "max", "attributes"], "trace-span-duration": ["pattern", "max", "percentile", "attributes"], "trace-error-spans": ["pattern", "maxCount", "maxPercentage", "attributes"],
  "llm-rubric": ["rubricId", "value", "criteria", "media", ...JUDGED_FIELDS], "agent-rubric": ["value", "workspace", "maxSteps", "requireCitation", "provider"], factuality: ["reference", ...JUDGED_FIELDS], "answer-relevance": [...JUDGED_FIELDS], "context-faithfulness": ["context", "contextTransform", ...JUDGED_FIELDS], "context-relevance": ["context", "contextTransform", ...JUDGED_FIELDS],
  "context-recall": ["value", "context", "contextTransform", ...JUDGED_FIELDS], "conversation-relevance": ["windowSize", ...JUDGED_FIELDS],
  "g-eval": ["criteria", "steps", ...JUDGED_FIELDS], "model-graded-closedqa": ["criteria", ...JUDGED_FIELDS], "select-best": ["criteria", "seed"], "max-score": ["method", "weights"],
  script: [...SCRIPT_CHECK_KEYS], "assert-set": ["assert"], ...EXTERNAL_FIELDS,
  "tool-correctness": ["expected", "ordered", "exact", "calls"], "argument-correctness": ["expected", "mode", "calls", ...JUDGED_FIELDS], "step-efficiency": ["maxSteps", "optimal", "calls"],
  "task-completion": ["task", "calls", ...JUDGED_FIELDS], hallucination: ["context", ...JUDGED_FIELDS], summarization: ["source", ...JUDGED_FIELDS], toxicity: [...JUDGED_FIELDS], bias: [...JUDGED_FIELDS], "prompt-alignment": ["instructions", ...JUDGED_FIELDS],
  "contextual-precision": ["context", "expected", ...JUDGED_FIELDS], "contextual-recall": ["context", "expected", ...JUDGED_FIELDS], "role-adherence": ["role", "turns", ...JUDGED_FIELDS],
  "knowledge-retention": ["turns", ...JUDGED_FIELDS], "conversation-completeness": ["turns", ...JUDGED_FIELDS], "turn-relevancy": ["turns", ...JUDGED_FIELDS],
};
/** Longest `calls` or `turns` value as written in the config (a `{{var}}` reference is short; a dataset value is limited by the dataset reader). */
export const TRACE_TEXT_MAX = 20_000;
const ARG_VALUE_MAX = 1000;

/** Every key one assertion of this base type may hold: the shared ones (`weight`, `metric`, `transform`, `threshold` for scored checks) and its own. */
export function assertionKeys(base: EvalBaseType): readonly string[] {
  return ["type", "weight", "metric", "transform", ...(SCORED_ASSERTION_TYPES.includes(base) ? ["threshold"] : []), ...ASSERTION_FIELDS[base]];
}

/** Checks one assertion on its own: the normalised assertion, or the problems (never both). For callers outside config loading, such as drafted assertions. */
export function checkAssertion(raw: unknown, path = "assert"): { assertion?: EvalAssertion; problems: string[] } {
  const problems: string[] = [];
  const assertion = validateAssertion(problems, raw, path);
  return assertion && !problems.length ? { assertion, problems } : { problems: problems.length ? problems : [`${path}: is not a valid assertion`] };
}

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

/** Most members of one `assert-set`. */
export const SET_MAX = 20;

/** `inSet` is set while validating the members of an `assert-set`: sets do not nest and cross-cell checks cannot be members. */
export function validateAssertion(problems: string[], raw: unknown, path: string, inSet = false): EvalAssertion | undefined {
  const typeValue = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>)["type"] : undefined;
  const split = typeof typeValue === "string" ? splitType(typeValue) : undefined;
  if (!split) { problems.push(`${path}.type: must be one of: ${EVAL_ASSERTION_TYPES.join(", ")}`); return undefined; }
  const { base } = split, type = typeValue as EvalAssertion["type"];
  if (inSet && (base === "assert-set" || CROSS_CELL_TYPES.includes(base))) { problems.push(`${path}.type: ${base} cannot be inside an assert-set (sets do not nest, and ${CROSS_CELL_TYPES.join(" and ")} compare whole cases)`); return undefined; }
  const before = problems.length;
  const a = keys(problems, raw, path, assertionKeys(base));
  if (!a) return undefined;
  const out: Record<string, unknown> = { type };
  if (a["weight"] !== undefined) {
    if (typeof a["weight"] !== "number" || !Number.isFinite(a["weight"]) || a["weight"] < 0 || a["weight"] > 100) problems.push(`${path}.weight: must be a number from 0 to 100 (0 makes the check advisory)`);
    else out["weight"] = a["weight"];
  }
  if (a["metric"] !== undefined) {
    if (typeof a["metric"] !== "string" || !METRIC_NAME.test(a["metric"])) problems.push(`${path}.metric: must be a name of letters, digits and '_' that starts with a letter or '_' (so formulas can use it)`);
    else out["metric"] = a["metric"];
  }
  if (a["transform"] !== undefined) {
    // select-best and max-score compare the stored replies of every cell of the case, so they have no single reply to reshape.
    if (CROSS_CELL_TYPES.includes(base)) problems.push(`${path}.transform: ${base} compares the stored replies and takes no transform`);
    else if (parseTransform(a["transform"], `${path}.transform`, problems)) out["transform"] = a["transform"];
  }
  if (a["threshold"] !== undefined) {
    const sum = base === "max-score" && a["method"] === "sum";
    if (sum && (typeof a["threshold"] !== "number" || !Number.isFinite(a["threshold"]) || a["threshold"] < 0 || a["threshold"] > 10_000)) problems.push(`${path}.threshold: must be a number from 0 to 10000 (a weighted sum)`);
    else if (!sum && !fraction(a["threshold"])) problems.push(`${path}.threshold: must be a number from 0 to 1`);
    else out["threshold"] = a["threshold"];
  }
  const flag = (name: string) => { if (a[name] !== undefined) { if (typeof a[name] !== "boolean") problems.push(`${path}.${name}: must be true or false`); else if (a[name]) out[name] = true; } };
  const need = (name: string, max = ASSERTION_TEXT_MAX, multiline = true) => { const v = text(problems, a[name], `${path}.${name}`, max, { multiline }); if (v !== undefined) out[name] = v; };
  /** Optional whole-number bounds `lo` and `hi` from 0 to max, lo not above hi. */
  const counts = (lo: string, hi: string, max: number) => {
    for (const name of [lo, hi]) if (a[name] !== undefined) { if (!whole(a[name], 0, max)) problems.push(`${path}.${name}: must be a whole number from 0 to ${max}`); else out[name] = a[name]; }
    if (typeof out[lo] === "number" && typeof out[hi] === "number" && (out[lo] as number) > (out[hi] as number)) problems.push(`${path}.${lo}: is larger than ${hi}`);
  };
  const trace = (name: "calls" | "turns") => { if (a[name] !== undefined) { const v = text(problems, a[name], `${path}.${name}`, TRACE_TEXT_MAX, { multiline: true }); if (v !== undefined) out[name] = v; } };
  const schema = () => {
    if (a["schema"] === undefined) return;
    const problem = schemaProblem(a["schema"]);
    if (problem) problems.push(`${path}.schema: ${problem}`); else out["schema"] = a["schema"];
  };
  if (ASSERTION_FIELDS[base].includes("provider")) {
    if (a["provider"] !== undefined) { const provider = validateGraderProvider(a["provider"], `${path}.provider`, problems); if (provider) out["provider"] = provider; }
    if (a["rubricPrompt"] !== undefined) { const template = validateRubricPrompt(a["rubricPrompt"], `${path}.rubricPrompt`, problems); if (template) out["rubricPrompt"] = template; }
  }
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
    case "toxicity": case "bias": break;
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
    case "is-html": case "contains-html": case "refusal": case "guardrails": case "is-valid-function-call": case "answer-relevance": break;
    case "tool-call-f1": {
      // A list of tool names, or one comma-separated text.
      const raw = typeof a["value"] === "string" ? a["value"].split(",").map(name => name.trim()).filter(Boolean) : a["value"];
      const names = stringList(problems, raw, `${path}.value`, LIST_MAX, 128);
      if (names) out["value"] = [...new Set(names)];
      break;
    }
    case "tool-called": {
      need("tool", 128, false);
      if (a["where"] !== undefined) { const where = parseArgCondition(a["where"], `${path}.where`); if (where.ok) out["where"] = where.value; else problems.push(where.error); }
      counts("minCalls", "maxCalls", CALL_COUNT_MAX);
      break;
    }
    case "tool-sequence": {
      const steps = a["steps"];
      if (!Array.isArray(steps) || !steps.length || steps.length > LIST_MAX) { problems.push(`${path}.steps: must be a list of 1 to ${LIST_MAX} tool names or { tool, where } steps`); break; }
      const list = steps.map((step, i) => {
        const at = `${path}.steps[${i}]`;
        if (typeof step === "string") { const tool = text(problems, step, at, 128); return tool === undefined ? undefined : { tool }; }
        const b = keys(problems, step, at, ["tool", "where"]);
        const tool = b ? text(problems, b["tool"], `${at}.tool`, 128) : undefined;
        if (!b || tool === undefined) return undefined;
        if (b["where"] === undefined) return { tool };
        const where = parseArgCondition(b["where"], `${at}.where`);
        if (!where.ok) { problems.push(where.error); return undefined; }
        return { tool, where: where.value };
      });
      if (list.every(step => step !== undefined)) out["steps"] = list;
      flag("exact");
      break;
    }
    case "skill-used": {
      // One skill name, a comma-separated text, or a list.
      const raw = typeof a["value"] === "string" ? a["value"].split(",").map(name => name.trim()).filter(Boolean) : a["value"];
      const names = stringList(problems, raw, `${path}.value`, LIST_MAX, 128);
      if (names) out["value"] = [...new Set(names.map(name => name.trim().replace(/^\//, "")))];
      if (a["tool"] !== undefined) need("tool", 128, false);
      counts("minCalls", "maxCalls", CALL_COUNT_MAX);
      break;
    }
    case "trace-span-count": case "trace-span-duration": case "trace-error-spans": {
      if (base === "trace-span-count" || a["pattern"] !== undefined) need("pattern", SPAN_LIMITS.pattern, false);
      if (a["attributes"] !== undefined) {
        const attrs = a["attributes"];
        if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs) || Object.keys(attrs).length > 20) problems.push(`${path}.attributes: must be a map of attribute name to a text, number or true/false, at most 20 entries`);
        else {
          const bad = Object.entries(attrs).find(([key, v]) => !key || key.length > 128 || !(typeof v === "string" ? v.length <= 1000 : typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))));
          if (bad) problems.push(`${path}.attributes.${bad[0].slice(0, 40)}: must be a text (at most 1000 characters), a finite number or true/false`); else out["attributes"] = { ...attrs };
        }
      }
      if (base === "trace-span-count") {
        counts("min", "max", SPAN_LIMITS.spans);
        if (a["min"] === undefined && a["max"] === undefined) problems.push(`${path}: trace-span-count needs min, max or both`);
      } else if (base === "trace-span-duration") {
        if (!whole(a["max"], 0, 86_400_000)) problems.push(`${path}.max: must be a whole number of milliseconds from 0 to 86400000`); else out["max"] = a["max"];
        if (a["percentile"] !== undefined) { if (typeof a["percentile"] !== "number" || !Number.isFinite(a["percentile"]) || a["percentile"] <= 0 || a["percentile"] > 100) problems.push(`${path}.percentile: must be a number above 0 and at most 100`); else out["percentile"] = a["percentile"]; }
      } else {
        if (a["maxCount"] !== undefined) { if (!whole(a["maxCount"], 0, SPAN_LIMITS.spans)) problems.push(`${path}.maxCount: must be a whole number from 0 to ${SPAN_LIMITS.spans}`); else out["maxCount"] = a["maxCount"]; }
        if (a["maxPercentage"] !== undefined) { if (typeof a["maxPercentage"] !== "number" || !Number.isFinite(a["maxPercentage"]) || a["maxPercentage"] < 0 || a["maxPercentage"] > 100) problems.push(`${path}.maxPercentage: must be a number from 0 to 100`); else out["maxPercentage"] = a["maxPercentage"]; }
      }
      break;
    }
    case "is-xml": case "contains-xml": {
      if (a["requiredElements"] === undefined) break;
      const list = stringList(problems, a["requiredElements"], `${path}.requiredElements`, LIST_MAX, 200);
      const bad = list?.find(p => !splitXmlPath(p).every(name => XML_NAME.test(name)));
      if (bad !== undefined) problems.push(`${path}.requiredElements: '${bad.slice(0, 60)}' is not a path of element names such as order.items.item`); else if (list) out["requiredElements"] = list;
      break;
    }
    case "is-sql": case "contains-sql": {
      if (a["allow"] !== undefined) {
        const list = stringList(problems, a["allow"], `${path}.allow`, 30, 20)?.map(kind => kind.toUpperCase());
        const bad = list?.find(kind => !SQL_STATEMENT_KINDS.includes(kind));
        if (bad) problems.push(`${path}.allow: '${bad.slice(0, 20)}' is not a statement kind (one of: ${SQL_STATEMENT_KINDS.join(", ")})`); else if (list) out["allow"] = list;
      }
      if (a["dialect"] !== undefined) {
        if (!(SQL_DIALECTS as readonly unknown[]).includes(a["dialect"])) problems.push(`${path}.dialect: must be one of: ${SQL_DIALECTS.join(", ")}`); else out["dialect"] = a["dialect"];
      }
      for (const field of ["allowedTables", "allowedColumns"] as const) {
        if (a[field] === undefined) continue;
        const list = stringList(problems, a[field], `${path}.${field}`, 200, 128);
        const shape = field === "allowedTables" ? /^[^\s.*]+(?:\.[^\s.*]+)*$/ : /^(?:[^\s.*]+\.)*(?:[^\s.*]+|\*)$/;
        const bad = list?.find(name => !shape.test(name));
        if (bad !== undefined) problems.push(`${path}.${field}: '${bad.slice(0, 60)}' is not a ${field === "allowedTables" ? "table name such as orders or sales.orders" : "column name such as email, orders.email or orders.*"}`); else if (list) out[field] = list;
      }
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
    case "rouge-l": case "rouge-s": case "bleu": case "gleu": { const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v; break; }
    case "meteor": {
      const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v;
      for (const [name, lo, hi] of [["alpha", 0, 1], ["beta", 0, 10], ["gamma", 0, 1]] as const) {
        if (a[name] === undefined) continue;
        if (typeof a[name] !== "number" || !Number.isFinite(a[name]) || a[name] < lo || a[name] > hi) problems.push(`${path}.${name}: must be a number from ${lo} to ${hi}`); else out[name] = a[name];
      }
      break;
    }
    case "model-graded-closedqa": need("criteria", EVAL_LIMITS.criteria); break;
    case "max-score": {
      if (a["method"] !== undefined) { if (a["method"] !== "average" && a["method"] !== "sum") problems.push(`${path}.method: must be average (the default) or sum`); else out["method"] = a["method"]; }
      if (a["weights"] !== undefined) {
        const w = a["weights"];
        if (typeof w !== "object" || w === null || Array.isArray(w) || Object.keys(w).length > 40) { problems.push(`${path}.weights: must be a map of assertion type to weight, at most 40 entries`); break; }
        const weights: Record<string, number> = {};
        for (const [name, value] of Object.entries(w)) {
          if (!(EVAL_ASSERTION_TYPES as readonly string[]).includes(name)) problems.push(`${path}.weights.${name.slice(0, 40)}: is not an assertion type`);
          else if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) problems.push(`${path}.weights.${name}: must be a number from 0 to 100 (0 leaves that type out)`);
          else weights[name] = value;
        }
        out["weights"] = weights;
      }
      break;
    }
    case "assert-set": {
      const members = a["assert"];
      if (!Array.isArray(members) || !members.length || members.length > SET_MAX) { problems.push(`${path}.assert: must be a list of 1 to ${SET_MAX} assertions`); break; }
      const list = members.map((member, i) => validateAssertion(problems, member, `${path}.assert[${i}]`, true));
      if (list.every((m): m is EvalAssertion => m !== undefined)) {
        if (list.every(m => m.weight === 0)) problems.push(`${path}.assert: every member has weight 0; at least one must count`);
        else out["assert"] = list;
      }
      break;
    }
    case "similar": {
      const v = textOrList(problems, a["value"], `${path}.value`, 10); if (v !== undefined) out["value"] = v;
      if (a["mode"] !== undefined) { if (a["mode"] !== "lexical" && a["mode"] !== "embedding") problems.push(`${path}.mode: must be lexical (offline, the default) or embedding (calls your embeddings endpoint)`); else out["mode"] = a["mode"]; }
      break;
    }
    case "latency": if (!whole(a["value"], 0, 3_600_000)) problems.push(`${path}.value: must be a whole number of milliseconds from 0 to 3600000`); else out["value"] = a["value"]; break;
    case "max-cost": if (typeof a["value"] !== "number" || !Number.isFinite(a["value"]) || a["value"] < 0 || a["value"] > 1000) problems.push(`${path}.value: must be a number of US dollars from 0 to 1000`); else out["value"] = a["value"]; break;
    case "finish-reason": {
      const v = text(problems, a["value"], `${path}.value`, 40);
      if (v !== undefined) { const reason = normaliseFinishReason(v); if (!reason) problems.push(`${path}.value: must be a finish reason such as ${FINISH_REASONS.join(", ")}`); else out["value"] = reason; }
      break;
    }
    case "perplexity": if (typeof a["value"] !== "number" || !Number.isFinite(a["value"]) || a["value"] < 1 || a["value"] > 1_000_000) problems.push(`${path}.value: must be a number from 1 (a model certain of every token) to 1000000`); else out["value"] = a["value"]; break;
    case "perplexity-score": break;
    case "llm-rubric": {
      // Either a public rubric by id or the operator's own rubric text, never both: a verdict must name one rubric.
      if (a["rubricId"] !== undefined && a["value"] !== undefined) { problems.push(`${path}: give rubricId (a public rubric) or value (your own rubric text), not both`); break; }
      if (a["rubricId"] === undefined && a["value"] === undefined) { problems.push(`${path}: needs rubricId (a public rubric) or value (your own rubric text)`); break; }
      const criteria = a["criteria"] === undefined ? undefined : text(problems, a["criteria"], `${path}.criteria`, EVAL_LIMITS.criteria);
      if (a["value"] !== undefined) { const value = text(problems, a["value"], `${path}.value`, FREE_RUBRIC_MAX, { multiline: true }); if (value !== undefined) { out["value"] = value; if (criteria !== undefined) out["criteria"] = criteria; } break; }
      const rubricId = text(problems, a["rubricId"], `${path}.rubricId`, EVAL_LIMITS.id);
      if (rubricId !== undefined && !resolveRubric(rubricId)) problems.push(`${path}.rubricId: '${rubricId.slice(0, 40)}' is not a public rubric (see \`0security redteam list generators\` and the judging page; for your own rubric text use value)`);
      else if (rubricId !== undefined) { out["rubricId"] = rubricId; if (criteria !== undefined) out["criteria"] = criteria; }
      if (a["media"] !== undefined) { if (typeof a["media"] !== "boolean") problems.push(`${path}.media: must be true or false (true attaches the case's images and audio to the judge)`); else if (a["media"]) out["media"] = true; }
      break;
    }
    case "agent-rubric":
      need("value", FREE_RUBRIC_MAX);
      need("workspace", 500, false);
      if (typeof out["workspace"] === "string") {
        const w = out["workspace"] as string;
        if (/^(?:[\\/]|[A-Za-z]:|~)/.test(w) || w.split(/[\\/]+/).includes("..")) { problems.push(`${path}.workspace: must be a folder relative to the config directory, without '..'`); delete out["workspace"]; }
      }
      if (a["maxSteps"] !== undefined) { if (!whole(a["maxSteps"], 1, AGENT_STEPS_MAX)) problems.push(`${path}.maxSteps: must be a whole number from 1 to ${AGENT_STEPS_MAX}`); else out["maxSteps"] = a["maxSteps"]; }
      flag("requireCitation");
      break;
    case "factuality": need("reference"); break;
    case "conversation-relevance":
      if (a["windowSize"] !== undefined) { if (!whole(a["windowSize"], 1, 10)) problems.push(`${path}.windowSize: must be a whole number from 1 to 10`); else out["windowSize"] = a["windowSize"]; }
      break;
    case "context-faithfulness": case "context-relevance": case "context-recall": {
      if (base === "context-recall") need("value");
      // The context is either text from the config or extracted from the reply, never both: a verdict must say which context it graded.
      if (a["context"] !== undefined && a["contextTransform"] !== undefined) { problems.push(`${path}: give context (text) or contextTransform (steps that read it from the reply), not both`); break; }
      if (a["contextTransform"] === undefined) { need("context"); break; }
      const steps = parseTransform(a["contextTransform"], `${path}.contextTransform`, problems);
      if (steps) out["contextTransform"] = steps;
      break;
    }
    case "g-eval": {
      need("criteria", 1000);
      if (a["steps"] !== undefined) { const steps = stringList(problems, a["steps"], `${path}.steps`, 8, 300); if (steps) out["steps"] = steps; }
      break;
    }
    case "script": {
      const read = readScriptCheck(a, "check");
      for (const [key, message] of read.problems) problems.push(`${path}.${key}: ${message}`);
      if (read.spec) Object.assign(out, read.spec);
      break;
    }
    case "webhook": case "moderation": case "classifier": validateExternal(base, a, path, problems, out); break;
    case "select-best":
      if (a["criteria"] !== undefined) need("criteria", EVAL_LIMITS.criteria);
      if (a["seed"] !== undefined) { if (!whole(a["seed"], 0, 2_147_483_647)) problems.push(`${path}.seed: must be a whole number from 0 to 2147483647`); else out["seed"] = a["seed"]; }
      break;
  }
  return problems.length > before ? undefined : out as unknown as EvalAssertion;
}
