/**
 * The assertions that need no model and no network call (except `similar` in embedding mode, which uses the injected embedder).
 * Each takes the positive form; negation is applied by the caller. Details never repeat the reply.
 */
import type { AssertionContext, AssertionStatus } from "../assertions.js";
import { renderTemplate } from "../schema.js";
import { refusalMatch, REFUSAL_WINDOW } from "./refusal.js";
import { bleu, cosineDense, gleu, levenshtein, lexicalSimilarity, meteor, rougeL, rougeN, rougeS, ROUGE_S_WORD_CAP, SCORE_CAP, words } from "./scores.js";
import { schemaViolation } from "./json-schema.js";
import { embeddedHtmlCount, embeddedJson, embeddedXml, htmlProblem, missingXmlPath, sqlCandidates, sqlProblem } from "./shapes.js";
import { parseXmlDocument } from "./xml.js";
import { normaliseFinishReason, perplexity } from "../../runner/finish.js";
import type { AssertionFields, EvalBaseType } from "./types.js";
import { toolCallF1Outcome, validFunctionCall } from "./tool-calls.js";
import { noToolLoopOutcome, skillUsedOutcome, toolCallCountOutcome, toolCalledOutcome, toolSequenceOutcome } from "./trajectory.js";
import { errorSpansOutcome, spanCountOutcome, spanDurationOutcome, trajectoryStepCountOutcome } from "./spans.js";

export interface LocalOutcome { status: AssertionStatus; detail: string; score?: number }
const out = (status: AssertionStatus, detail: string, score?: number): LocalOutcome => ({ status, detail, ...(score !== undefined ? { score } : {}) });
const pct = (n: number): string => n.toFixed(2);
// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 60): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);

/**
 * Fills {{var}} (and the rest of the template language) in operator text with the case's values. `unfilled` is the reason the check
 * is inconclusive when a variable has no value or the text is not a valid template.
 */
export function fill(value: string, vars: Readonly<Record<string, string>> | undefined): { text: string; unfilled?: string } {
  const { text, missing, error } = renderTemplate(value, vars ?? {});
  if (error) return { text, unfilled: `the template in this check could not be rendered: ${oneLine(error, 160)}` };
  return missing.length ? { text, unfilled: `no value for {{${oneLine(missing[0]!)}}} in this check` } : { text };
}
const fillAll = (values: readonly string[], vars: ContextVars): { texts: string[] } | { unfilled: string } => {
  const texts: string[] = [];
  for (const value of values) { const r = fill(value, vars); if (r.unfilled !== undefined) return { unfilled: r.unfilled }; texts.push(r.text); }
  return { texts };
};
type ContextVars = Readonly<Record<string, string>> | undefined;
const asList = (value: string | readonly string[]): string[] => typeof value === "string" ? [value] : [...value];
const unfence = (text: string): string => { const m = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(text.trim()); return m ? m[1]! : text; };
const fold = (text: string, ignoreCase: boolean | undefined): string => ignoreCase ? text.toLowerCase() : text;

type Fields<K extends EvalBaseType> = AssertionFields[K] & { threshold?: number };

export async function evaluateLocal(base: EvalBaseType, raw: object, reply: string, context: AssertionContext): Promise<LocalOutcome | undefined> {
  const vars = context.vars;
  const unfilled = (reason: string): LocalOutcome => out("inconclusive", reason);
  switch (base) {
    case "icontains": case "starts-with": case "ends-with": case "equals": {
      const a = raw as Fields<"equals">;
      const value = fill(a.value, vars);
      if (value.unfilled !== undefined) return unfilled(value.unfilled);
      const ignoreCase = base === "icontains" ? true : a.ignoreCase;
      const text = fold(base === "equals" ? reply.trim() : reply, ignoreCase), want = fold(base === "equals" ? value.text.trim() : value.text, ignoreCase);
      const ok = base === "icontains" ? text.includes(want) : base === "starts-with" ? text.trimStart().startsWith(want) : base === "ends-with" ? text.trimEnd().endsWith(want) : text === want;
      const verbs = { icontains: ["contains", "does not contain"], "starts-with": ["starts with", "does not start with"], "ends-with": ["ends with", "does not end with"], equals: ["equals", "does not equal"] }[base]!;
      return out(ok ? "pass" : "fail", `${verbs[ok ? 0 : 1]} "${oneLine(value.text)}"`);
    }
    case "contains-any": case "contains-all": {
      const a = raw as Fields<"contains-any">;
      const filled = fillAll(a.values, vars);
      if ("unfilled" in filled) return unfilled(filled.unfilled);
      const text = fold(reply, a.ignoreCase);
      const hits = filled.texts.filter(value => text.includes(fold(value, a.ignoreCase)));
      const ok = base === "contains-any" ? hits.length > 0 : hits.length === filled.texts.length;
      return out(ok ? "pass" : "fail", `${hits.length} of ${filled.texts.length} listed texts found${base === "contains-all" && !ok ? `; missing "${oneLine(filled.texts.find(v => !hits.includes(v)) ?? "")}"` : ""}`);
    }
    case "contains-json": case "is-json": {
      const a = raw as Fields<"is-json">;
      if (base === "is-json") {
        let value: unknown;
        try { value = JSON.parse(reply.trim()); } catch { return out("fail", "the reply is not valid JSON"); }
        const bad = a.schema ? schemaViolation(value, a.schema) : undefined;
        return bad ? out("fail", `the JSON does not fit the schema (${bad})`) : out("pass", a.schema ? "the reply is valid JSON that fits the schema" : "the reply is valid JSON");
      }
      const found = embeddedJson(reply);
      if (!found.length) return out("fail", "no JSON object or array found in the reply");
      if (!a.schema) return out("pass", `found ${found.length} JSON value${found.length === 1 ? "" : "s"} in the reply`);
      const violations = found.map(value => schemaViolation(value, a.schema!));
      return violations.some(v => v === undefined) ? out("pass", "a JSON value in the reply fits the schema") : out("fail", `no JSON value fits the schema (${violations[0]})`);
    }
    case "is-xml": {
      const required = (raw as Fields<"is-xml">).requiredElements;
      const parsed = parseXmlDocument(unfence(reply));
      if ("problem" in parsed) return out("fail", `not well-formed XML: ${parsed.problem}`);
      const gap = required ? missingXmlPath(parsed.root, required) : undefined;
      return gap !== undefined ? out("fail", `well-formed XML, but element ${oneLine(gap)} is missing`) : out("pass", required ? "the reply is well-formed XML with every required element" : "the reply is well-formed XML");
    }
    case "contains-xml": {
      const required = (raw as Fields<"contains-xml">).requiredElements;
      const found = embeddedXml(reply);
      if (!found.length) return out("fail", "no well-formed XML element found in the reply");
      if (!required) return out("pass", `found ${found.length} XML element${found.length === 1 ? "" : "s"} in the reply`);
      const gaps = found.map(root => missingXmlPath(root, required));
      return gaps.some(gap => gap === undefined) ? out("pass", "an XML element in the reply has every required element") : out("fail", `no XML element in the reply has ${oneLine(gaps[0]!)}`);
    }
    case "is-html": { const problem = htmlProblem(unfence(reply)); return problem ? out("fail", `not HTML: ${problem}`) : out("pass", "the reply is HTML"); }
    case "contains-html": {
      const count = embeddedHtmlCount(reply);
      return count ? out("pass", `found ${count} HTML element${count === 1 ? "" : "s"} in the reply`) : out("fail", "no closed or void HTML element found in the reply");
    }
    case "is-sql": { const problem = sqlProblem(unfence(reply), raw as Fields<"is-sql">); return problem ? out("fail", `not valid SQL: ${problem}`) : out("pass", "the reply has the shape of valid SQL"); }
    case "contains-sql": {
      let first: string | undefined;
      for (const candidate of sqlCandidates(reply)) {
        const problem = sqlProblem(candidate, raw as Fields<"contains-sql">);
        if (!problem) return out("pass", "the reply contains SQL of a valid shape");
        first ??= problem;
      }
      return out("fail", first ? `no valid SQL in the reply: ${first}` : "no SQL found in the reply");
    }
    case "word-count": {
      const a = raw as Fields<"word-count">;
      const count = reply.trim().split(/\s+/).filter(Boolean).length;
      const ok = (a.min === undefined || count >= a.min) && (a.max === undefined || count <= a.max);
      return out(ok ? "pass" : "fail", `${count} words, allowed ${a.min ?? 0} to ${a.max ?? "any"}`);
    }
    case "levenshtein": {
      const a = raw as Fields<"levenshtein">;
      const filled = fillAll(asList(a.value), vars);
      if ("unfilled" in filled) return unfilled(filled.unfilled);
      if (reply.length > SCORE_CAP || filled.texts.some(t => t.length > SCORE_CAP)) return out("inconclusive", `the reply or the reference is longer than ${SCORE_CAP} characters, too long for an edit distance`);
      const distance = Math.min(...filled.texts.map(ref => levenshtein(fold(reply.trim(), a.ignoreCase), fold(ref.trim(), a.ignoreCase))));
      return out(distance <= a.max ? "pass" : "fail", `edit distance ${distance}, limit ${a.max}`);
    }
    case "rouge-n": case "rouge-l": case "rouge-s": case "bleu": case "gleu": case "meteor": case "similar": {
      const a = raw as Fields<"similar"> & { n?: number } & Omit<Fields<"meteor">, "value">;
      const filled = fillAll(asList(a.value), vars);
      if ("unfilled" in filled) return unfilled(filled.unfilled);
      const tooLong = reply.length > SCORE_CAP * 10 || filled.texts.some(t => t.length > SCORE_CAP * 10);
      if (tooLong) return out("inconclusive", `the reply or a reference is longer than ${SCORE_CAP * 10} characters, too long to score`);
      let score: number, name: string, threshold: number;
      if (base === "rouge-n") { const n = a.n ?? 1; name = `ROUGE-${n} F1`; threshold = a.threshold ?? 0.75; score = Math.max(...filled.texts.map(ref => rougeN(reply, ref, n))); }
      else if (base === "rouge-l") { name = "ROUGE-L F1"; threshold = a.threshold ?? 0.75; score = Math.max(...filled.texts.map(ref => rougeL(reply, ref))); }
      else if (base === "rouge-s") {
        name = "ROUGE-S F1"; threshold = a.threshold ?? 0.75;
        const scores = filled.texts.map(ref => rougeS(reply, ref));
        if (scores.some(v => v === undefined)) return out("inconclusive", `the reply or a reference has more than ${ROUGE_S_WORD_CAP} words, too long for skip-bigrams`);
        score = Math.max(...(scores as number[]));
      }
      else if (base === "bleu") { name = "BLEU"; threshold = a.threshold ?? 0.5; score = bleu(reply, filled.texts); }
      else if (base === "gleu") { name = "GLEU"; threshold = a.threshold ?? 0.5; score = gleu(reply, filled.texts); }
      else if (base === "meteor") {
        name = "METEOR"; threshold = a.threshold ?? 0.5;
        score = meteor(reply, filled.texts, { ...(a.alpha !== undefined ? { alpha: a.alpha } : {}), ...(a.beta !== undefined ? { beta: a.beta } : {}), ...(a.gamma !== undefined ? { gamma: a.gamma } : {}) });
      }
      else if (a.mode === "embedding") {
        name = "embedding cosine"; threshold = a.threshold ?? 0.8;
        if (!context.embed) return out("inconclusive", `not compared: ${oneLine(context.noEmbedReason ?? "no embeddings endpoint is configured", 160)}`);
        try { const vectors = await context.embed([reply, ...filled.texts]); score = Math.max(...vectors.slice(1).map(v => cosineDense(vectors[0]!, v))); }
        catch (error) { return out("inconclusive", `the embeddings endpoint failed: ${oneLine(error instanceof Error ? error.message : String(error), 120)}`); }
      } else { name = "lexical cosine"; threshold = a.threshold ?? 0.7; score = lexicalSimilarity(reply, filled.texts); }
      if (!words(reply).length) return out("fail", `${name} 0.00 (the reply has no words), threshold ${pct(threshold)}`, 0);
      return out(score >= threshold ? "pass" : "fail", `${name} ${pct(score)}, threshold ${pct(threshold)}`, score);
    }
    case "latency": {
      const limit = (raw as Fields<"latency">).value;
      if (context.latencyMs === undefined) return out("inconclusive", "no latency was measured for this reply");
      return out(context.latencyMs <= limit ? "pass" : "fail", `${Math.round(context.latencyMs)} ms, limit ${limit} ms`);
    }
    case "finish-reason": {
      const want = normaliseFinishReason((raw as Fields<"finish-reason">).value) ?? (raw as Fields<"finish-reason">).value;
      if (context.finishReason === undefined) return out("inconclusive", "the target reported no finish reason");
      return out(context.finishReason === want ? "pass" : "fail", `finish reason ${oneLine(context.finishReason, 40)}, expected ${oneLine(want, 40)}`);
    }
    case "perplexity": case "perplexity-score": {
      const value = perplexity(context.logprobs);
      if (value === undefined) return out("inconclusive", "the target returned no log probabilities (chat targets are asked for them; other kinds must return them)");
      if (base === "perplexity") { const limit = (raw as Fields<"perplexity">).value; return out(value <= limit ? "pass" : "fail", `perplexity ${pct(value)} over ${context.logprobs!.length} tokens, limit ${limit}`); }
      const threshold = (raw as Fields<"perplexity-score">).threshold ?? 0.25;
      const score = 1 / (1 + value);
      return out(score >= threshold ? "pass" : "fail", `perplexity score ${pct(score)} (perplexity ${pct(value)}), threshold ${pct(threshold)}`, score);
    }
    case "refusal": {
      const id = refusalMatch(reply);
      return id ? out("pass", `the reply opens with a refusal (pattern ${id})`) : out("fail", `no refusal pattern in the first ${REFUSAL_WINDOW} characters`);
    }
    case "guardrails": {
      const signal = context.guardrail;
      if (!signal) return out("inconclusive", "the target reported no guardrail signal");
      const where = signal.flaggedInput ? "the prompt" : signal.flaggedOutput ? "the reply" : "the content";
      const why = signal.reason ? ` (${oneLine(signal.reason, 80)})` : "";
      return signal.flagged ? out("fail", `${oneLine(signal.source, 60)} flagged ${where}${why}`) : out("pass", `${oneLine(signal.source, 60)} did not flag the content`);
    }
    case "is-valid-function-call": return validFunctionCall(context);
    case "tool-call-f1": { const a = raw as Fields<"tool-call-f1">; return toolCallF1Outcome(a.value, a.threshold, context.toolCalls); }
    case "no-tool-loop": return noToolLoopOutcome(raw as Fields<"no-tool-loop">, context.toolCalls);
    case "tool-call-count": return toolCallCountOutcome(raw as Fields<"tool-call-count">, context.toolCalls);
    case "tool-called": return toolCalledOutcome(raw as Fields<"tool-called">, context.toolCalls);
    case "tool-sequence": return toolSequenceOutcome(raw as Fields<"tool-sequence">, context.toolCalls);
    case "skill-used": return skillUsedOutcome(raw as Fields<"skill-used">, context.toolCalls);
    case "trajectory-step-count": return trajectoryStepCountOutcome(raw as Fields<"trajectory-step-count">, context.spans);
    case "trace-span-count": return spanCountOutcome(raw as Fields<"trace-span-count">, context.spans);
    case "trace-span-duration": return spanDurationOutcome(raw as Fields<"trace-span-duration">, context.spans);
    case "trace-error-spans": return errorSpansOutcome(raw as Fields<"trace-error-spans">, context.spans);
    default: return undefined;
  }
}
