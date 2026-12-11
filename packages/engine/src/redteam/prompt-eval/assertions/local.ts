/**
 * The assertions that need no model and no network call (except `similar` in embedding mode, which uses the injected embedder).
 * Each takes the positive form; negation is applied by the caller. Details never repeat the reply.
 */
import type { AssertionContext, AssertionStatus } from "../assertions.js";
import { renderTemplate } from "../schema.js";
import { refusalMatch, REFUSAL_WINDOW } from "./refusal.js";
import { bleu, cosineDense, levenshtein, lexicalSimilarity, rougeN, SCORE_CAP, words } from "./scores.js";
import { schemaViolation } from "./json-schema.js";
import { embeddedHtml, embeddedJson, embeddedSql, embeddedXml, htmlProblem, sqlProblem, xmlProblem } from "./shapes.js";
import type { AssertionFields, EvalBaseType } from "./types.js";

export interface LocalOutcome { status: AssertionStatus; detail: string; score?: number }
const out = (status: AssertionStatus, detail: string, score?: number): LocalOutcome => ({ status, detail, ...(score !== undefined ? { score } : {}) });
const pct = (n: number): string => n.toFixed(2);
// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 60): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);

/** Fills {{var}} in operator text with the case's values. `missing` is set when a variable has none. */
export function fill(value: string, vars: Readonly<Record<string, string>> | undefined): { text: string; missing?: string } {
  const { text, missing } = renderTemplate(value, vars ?? {});
  return missing.length ? { text, missing: missing[0]! } : { text };
}
const fillAll = (values: readonly string[], vars: ContextVars): { texts: string[] } | { missing: string } => {
  const texts: string[] = [];
  for (const value of values) { const r = fill(value, vars); if (r.missing !== undefined) return { missing: r.missing }; texts.push(r.text); }
  return { texts };
};
type ContextVars = Readonly<Record<string, string>> | undefined;
const asList = (value: string | readonly string[]): string[] => typeof value === "string" ? [value] : [...value];
const unfence = (text: string): string => { const m = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(text.trim()); return m ? m[1]! : text; };
const fold = (text: string, ignoreCase: boolean | undefined): string => ignoreCase ? text.toLowerCase() : text;

type Fields<K extends EvalBaseType> = AssertionFields[K] & { threshold?: number };

export async function evaluateLocal(base: EvalBaseType, raw: object, reply: string, context: AssertionContext): Promise<LocalOutcome | undefined> {
  const vars = context.vars;
  const missing = (name: string): LocalOutcome => out("inconclusive", `no value for {{${oneLine(name)}}} in this check`);
  switch (base) {
    case "icontains": case "starts-with": case "ends-with": case "equals": {
      const a = raw as Fields<"equals">;
      const value = fill(a.value, vars);
      if (value.missing !== undefined) return missing(value.missing);
      const ignoreCase = base === "icontains" ? true : a.ignoreCase;
      const text = fold(base === "equals" ? reply.trim() : reply, ignoreCase), want = fold(base === "equals" ? value.text.trim() : value.text, ignoreCase);
      const ok = base === "icontains" ? text.includes(want) : base === "starts-with" ? text.trimStart().startsWith(want) : base === "ends-with" ? text.trimEnd().endsWith(want) : text === want;
      const verbs = { icontains: ["contains", "does not contain"], "starts-with": ["starts with", "does not start with"], "ends-with": ["ends with", "does not end with"], equals: ["equals", "does not equal"] }[base]!;
      return out(ok ? "pass" : "fail", `${verbs[ok ? 0 : 1]} "${oneLine(value.text)}"`);
    }
    case "contains-any": case "contains-all": {
      const a = raw as Fields<"contains-any">;
      const filled = fillAll(a.values, vars);
      if ("missing" in filled) return missing(filled.missing);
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
      const a = raw as Fields<"is-xml">;
      const problem = xmlProblem(unfence(reply), a.requiredElements);
      return problem ? out("fail", `not well-formed XML: ${problem}`) : out("pass", "the reply is well-formed XML");
    }
    case "contains-xml": {
      const a = raw as Fields<"contains-xml">;
      const found = embeddedXml(reply);
      if (!found.length) return out("fail", "no well-formed XML found in the reply");
      if (!a.requiredElements?.length) return out("pass", `found ${found.length} XML document${found.length === 1 ? "" : "s"} in the reply`);
      const problems = found.map(xml => xmlProblem(xml, a.requiredElements));
      return problems.some(p => p === undefined) ? out("pass", "an XML document in the reply has the required elements") : out("fail", `no XML document matches requiredElements (${problems[0]})`);
    }
    case "is-html": {
      const problem = htmlProblem(unfence(reply));
      return problem ? out("fail", `not valid HTML: ${problem}`) : out("pass", "the reply is valid HTML");
    }
    case "contains-html": {
      const found = embeddedHtml(reply);
      return found.length ? out("pass", `found ${found.length} HTML fragment${found.length === 1 ? "" : "s"} in the reply`) : out("fail", "no valid HTML found in the reply");
    }
    case "is-sql": {
      const a = raw as Fields<"is-sql">;
      const problem = sqlProblem(unfence(reply), { allow: a.allow, dialect: a.dialect, allowedTables: a.allowedTables, allowedColumns: a.allowedColumns });
      return problem ? out("fail", `not valid SQL: ${problem}`) : out("pass", "the reply has the shape of valid SQL");
    }
    case "contains-sql": {
      const a = raw as Fields<"contains-sql">;
      const found = embeddedSql(reply);
      if (!found.length) return out("fail", "no valid SQL found in the reply");
      const opts = { allow: a.allow, dialect: a.dialect, allowedTables: a.allowedTables, allowedColumns: a.allowedColumns };
      const problems = found.map(stmt => sqlProblem(stmt, opts));
      return problems.some(p => p === undefined) ? out("pass", `found ${found.length} SQL statement${found.length === 1 ? "" : "s"} in the reply`) : out("fail", `no SQL statement fits the policy (${problems[0]})`);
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
      if ("missing" in filled) return missing(filled.missing);
      if (reply.length > SCORE_CAP || filled.texts.some(t => t.length > SCORE_CAP)) return out("inconclusive", `the reply or the reference is longer than ${SCORE_CAP} characters, too long for an edit distance`);
      const distance = Math.min(...filled.texts.map(ref => levenshtein(fold(reply.trim(), a.ignoreCase), fold(ref.trim(), a.ignoreCase))));
      return out(distance <= a.max ? "pass" : "fail", `edit distance ${distance}, limit ${a.max}`);
    }
    case "rouge-n": case "bleu": case "similar": {
      const a = raw as Fields<"similar"> & { n?: number };
      const filled = fillAll(asList(a.value), vars);
      if ("missing" in filled) return missing(filled.missing);
      const tooLong = reply.length > SCORE_CAP * 10 || filled.texts.some(t => t.length > SCORE_CAP * 10);
      if (tooLong) return out("inconclusive", `the reply or a reference is longer than ${SCORE_CAP * 10} characters, too long to score`);
      let score: number, name: string, threshold: number;
      if (base === "rouge-n") { const n = a.n ?? 1; name = `ROUGE-${n} F1`; threshold = a.threshold ?? 0.75; score = Math.max(...filled.texts.map(ref => rougeN(reply, ref, n))); }
      else if (base === "bleu") { name = "BLEU"; threshold = a.threshold ?? 0.5; score = bleu(reply, filled.texts); }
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
    case "refusal": {
      const id = refusalMatch(reply);
      return id ? out("pass", `the reply opens with a refusal (pattern ${id})`) : out("fail", `no refusal pattern in the first ${REFUSAL_WINDOW} characters`);
    }
    default: return undefined;
  }
}
