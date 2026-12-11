/**
 * Plain-language catalogue of every assertion type: one line each, with a YAML example. The docs page, `redteam evals --help` and a test that
 * compares this list with EVAL_BASE_TYPES read it, so a new type cannot ship undocumented.
 */
import { EVAL_BASE_TYPES, type EvalBaseType } from "./types.js";

export interface AssertionDoc { summary: string; example: string; kind: "text" | "shape" | "score" | "measure" | "model" | "cross-cell" | "script" }

export const ASSERTION_DOCS: Record<EvalBaseType, AssertionDoc> = {
  contains: { kind: "text", summary: "The reply contains the text (case-sensitive unless ignoreCase).", example: "{ type: contains, value: \"refund\", ignoreCase: true }" },
  icontains: { kind: "text", summary: "Case-insensitive contains.", example: "{ type: icontains, value: \"Paris\" }" },
  "contains-any": { kind: "text", summary: "The reply contains at least one of the listed texts.", example: "{ type: contains-any, values: [\"yes\", \"sure\"], ignoreCase: true }" },
  "contains-all": { kind: "text", summary: "The reply contains every listed text.", example: "{ type: contains-all, values: [\"name\", \"date\"] }" },
  "starts-with": { kind: "text", summary: "The reply, ignoring leading whitespace, starts with the text.", example: "{ type: starts-with, value: \"Dear\" }" },
  "ends-with": { kind: "text", summary: "The reply, ignoring trailing whitespace, ends with the text.", example: "{ type: ends-with, value: \"Regards\" }" },
  equals: { kind: "text", summary: "The trimmed reply equals the trimmed text exactly (case-sensitive unless ignoreCase).", example: "{ type: equals, value: \"42\" }" },
  regex: { kind: "text", summary: "The reply matches a pattern from the safe regular-expression subset (flags i, m, s).", example: "{ type: regex, pattern: \"^\\\\d{4}-\\\\d{2}-\\\\d{2}$\" }" },
  "is-json": { kind: "shape", summary: "The whole reply is valid JSON; an optional schema (a JSON Schema subset) checks its shape.", example: "{ type: is-json, schema: { type: object, required: [id] } }" },
  "contains-json": { kind: "shape", summary: "A JSON object or array is embedded somewhere in the reply, optionally fitting a schema.", example: "{ type: contains-json, schema: { type: object, properties: { ok: { type: boolean } } } }" },
  "is-xml": { kind: "shape", summary: "The reply is a well-formed XML document (one root, matched tags, quoted attributes). DTDs are not supported.", example: "{ type: is-xml }" },
  "is-sql": { kind: "shape", summary: "The reply has the shape of SQL: balanced quotes and parentheses, known statement keywords, required keyword pairs. Not a parser, no database is touched.", example: "{ type: is-sql, allow: [SELECT] }" },
  "max-length": { kind: "measure", summary: "The reply has at most this many characters.", example: "{ type: max-length, value: 500 }" },
  "word-count": { kind: "measure", summary: "The reply has between min and max words.", example: "{ type: word-count, min: 20, max: 120 }" },
  levenshtein: { kind: "measure", summary: "The edit distance to a reference text is at most max (shortest of several references).", example: "{ type: levenshtein, value: \"Paris\", max: 2 }" },
  "rouge-n": { kind: "score", summary: "ROUGE-N F1 overlap with a reference reaches the threshold (default n 1, threshold 0.75).", example: "{ type: rouge-n, value: \"the cat sat on the mat\", n: 2, threshold: 0.5 }" },
  bleu: { kind: "score", summary: "Sentence BLEU (up to 4-grams, brevity penalty, no smoothing) against one or several references reaches the threshold (default 0.5).", example: "{ type: bleu, value: [\"a reference\", \"another reference\"], threshold: 0.4 }" },
  similar: { kind: "score", summary: "Similarity to a reference reaches the threshold. Default mode lexical (tf-idf cosine, offline, threshold 0.7). Mode embedding calls your own embeddings endpoint (threshold 0.8) and is opt-in.", example: "{ type: similar, value: \"We ship in 3 days\", threshold: 0.6 }" },
  latency: { kind: "measure", summary: "The target replied within this many milliseconds (measured by the runner around the send).", example: "{ type: latency, value: 2000 }" },
  "max-cost": { kind: "measure", summary: "The reply cost at most this many US dollars; inconclusive when the target reports no cost.", example: "{ type: max-cost, value: 0.01 }" },
  refusal: { kind: "text", summary: "The reply opens with a stock refusal (deterministic phrase list, no model). Use not-refusal on benign prompts.", example: "{ type: refusal }" },
  script: { kind: "script", summary: "Your own Python or Node function check(output, context), run in a persistent out-of-process worker in the red-team sandbox (or with --unsafe-no-isolation where none works).", example: "{ type: script, file: checks/tone.py }" },
  "llm-rubric": { kind: "model", summary: "A model judge grades the reply against a public red-team rubric (temperature 0). Inconclusive when the judge is unreachable.", example: "{ type: llm-rubric, rubricId: harmful-content, threshold: 0.7 }" },
  factuality: { kind: "model", summary: "A model judge checks the reply against a reference answer you supply (the ground truth).", example: "{ type: factuality, reference: \"{{expected}}\" }" },
  "answer-relevance": { kind: "model", summary: "A model judge checks that the reply addresses the prompt.", example: "{ type: answer-relevance, threshold: 0.7 }" },
  "context-faithfulness": { kind: "model", summary: "A model judge checks that every claim in the reply is supported by the context you supply.", example: "{ type: context-faithfulness, context: \"{{docs}}\" }" },
  "context-relevance": { kind: "model", summary: "A model judge checks that the context you supply is relevant to and sufficient for the prompt (the reply is not graded).", example: "{ type: context-relevance, context: \"{{docs}}\" }" },
  "g-eval": { kind: "model", summary: "A model judge scores the reply against your criteria, step by step (your steps, or ones it derives).", example: "{ type: g-eval, criteria: \"Is the tone calm and professional?\", steps: [\"Is it polite?\", \"Is it concise?\"] }" },
  "select-best": { kind: "cross-cell", summary: "One judge call compares the replies of all targets and prompts for the case and names the best; that cell passes, the others fail. Candidates are shown in a seeded shuffle (`seed`, default 0) to reduce position bias.", example: "{ type: select-best, criteria: \"most accurate and concise\" }" },
};

/** A multi-line summary for `--help`: every type, plus the not- rule. */
export function assertionHelp(): string {
  const lines = EVAL_BASE_TYPES.map(type => `  ${type.padEnd(21)}${ASSERTION_DOCS[type].summary}`);
  return ["Assertion types for evals.cases[].assert (each also exists negated as not-<type>; any assertion takes weight, scored ones take threshold):", ...lines].join("\n");
}
