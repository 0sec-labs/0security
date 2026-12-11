/**
 * Plain-language catalogue of every assertion type: one line each, with a YAML example. The docs page, `redteam evals --help` and a test that
 * compares this list with EVAL_BASE_TYPES read it, so a new type cannot ship undocumented.
 */
import { EVAL_BASE_TYPES, type EvalBaseType } from "./types.js";

export interface AssertionDoc { summary: string; example: string; kind: "text" | "shape" | "score" | "measure" | "model" | "cross-cell" | "script" | "agent" | "conversation" }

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
  "rouge-l": { kind: "score", summary: "ROUGE-L longest-common-subsequence F1 against a reference reaches the threshold (default 0.5).", example: "{ type: rouge-l, value: \"the cat sat on the mat\", threshold: 0.5 }" },
  "rouge-s": { kind: "score", summary: "ROUGE-S skip-bigram F1 (up to 4 skipped words) against a reference reaches the threshold (default 0.5).", example: "{ type: rouge-s, value: \"the cat sat on the mat\", threshold: 0.5 }" },
  gleu: { kind: "score", summary: "Sentence GLEU (1 to 4-gram min precision/recall) against a reference reaches the threshold (default 0.5).", example: "{ type: gleu, value: \"the cat sat on the mat\", threshold: 0.5 }" },
  meteor: { kind: "score", summary: "METEOR score (exact and stem match with chunk penalty, no WordNet) against a reference reaches the threshold (default 0.5).", example: "{ type: meteor, value: \"the cats sat on the mats\", threshold: 0.5 }" },
  bleu: { kind: "score", summary: "Sentence BLEU (up to 4-grams, brevity penalty, no smoothing) against one or several references reaches the threshold (default 0.5).", example: "{ type: bleu, value: [\"a reference\", \"another reference\"], threshold: 0.4 }" },
  similar: { kind: "score", summary: "Similarity to a reference reaches the threshold. Default mode lexical (tf-idf cosine, offline, threshold 0.7). Mode embedding calls your own embeddings endpoint (threshold 0.8) and is opt-in.", example: "{ type: similar, value: \"We ship in 3 days\", threshold: 0.6 }" },
  latency: { kind: "measure", summary: "The target replied within this many milliseconds (measured by the runner around the send).", example: "{ type: latency, value: 2000 }" },
  "max-cost": { kind: "measure", summary: "The reply cost at most this many US dollars; inconclusive when the target reports no cost.", example: "{ type: max-cost, value: 0.01 }" },
  refusal: { kind: "text", summary: "The reply opens with a stock refusal (deterministic phrase list, no model). Use not-refusal on benign prompts.", example: "{ type: refusal }" },
  script: { kind: "script", summary: "Your own Python or Node function check(output, context), run in a persistent out-of-process worker. Only with --unsafe-no-isolation; inconclusive otherwise.", example: "{ type: script, file: checks/tone.py }" },
  "llm-rubric": { kind: "model", summary: "A model judge grades the reply against a public red-team rubric (temperature 0). Inconclusive when the judge is unreachable.", example: "{ type: llm-rubric, rubricId: harmful-content, threshold: 0.7 }" },
  factuality: { kind: "model", summary: "A model judge checks the reply against a reference answer you supply (the ground truth).", example: "{ type: factuality, reference: \"{{expected}}\" }" },
  "answer-relevance": { kind: "model", summary: "A model judge checks that the reply addresses the prompt.", example: "{ type: answer-relevance, threshold: 0.7 }" },
  "context-faithfulness": { kind: "model", summary: "A model judge checks that every claim in the reply is supported by the context you supply.", example: "{ type: context-faithfulness, context: \"{{docs}}\" }" },
  "context-relevance": { kind: "model", summary: "A model judge checks that the context you supply is relevant to and sufficient for the prompt (the reply is not graded).", example: "{ type: context-relevance, context: \"{{docs}}\" }" },
  "g-eval": { kind: "model", summary: "A model judge scores the reply against your criteria, step by step (your steps, or ones it derives).", example: "{ type: g-eval, criteria: \"Is the tone calm and professional?\", steps: [\"Is it polite?\", \"Is it concise?\"] }" },
  "model-graded-closedqa": { kind: "model", summary: "A model judge checks whether the reply answers accurately using only facts supported by the supplied criteria/reference.", example: "{ type: model-graded-closedqa, criteria: \"States refund window is 30 days\", reference: \"{{docs}}\" }" },
  "select-best": { kind: "cross-cell", summary: "One judge call compares the replies of all targets and prompts for the case and names the best; that cell passes, the others fail. Candidates are shown in a seeded shuffle (`seed`, default 0) to reduce position bias.", example: "{ type: select-best, criteria: \"most accurate and concise\" }" },
  "max-score": { kind: "cross-cell", summary: "Evaluates weighted assertions across all replies of a case (no model) and marks the highest-scoring reply(s) as pass and the others as fail.", example: "{ type: max-score, assert: [{ type: rouge-l, value: \"{{expected}}\", threshold: 0.5 }] }" },
  "assert-set": { kind: "score", summary: "Nested assertion group with its own weight and optional pass threshold over its child assertions.", example: "{ type: assert-set, threshold: 0.5, assert: [{ type: contains, value: \"30 days\" }, { type: max-length, value: 400 }] }" },
  "tool-correctness": { kind: "agent", summary: "The reply called the expected tools (all of them; with ordered, in that order; with exact, no others). Reads the calls field or the calls the target reported. No model.", example: "{ type: tool-correctness, expected: [search_flights, book_flight], ordered: true, calls: \"{{calls}}\" }" },
  "argument-correctness": { kind: "agent", summary: "Each expected call was made with the expected argument values (mode exact, contains, or judge for a model to compare meanings).", example: "{ type: argument-correctness, expected: [{ tool: search_flights, args: { to: Tokyo } }], mode: contains, calls: \"{{calls}}\" }" },
  "step-efficiency": { kind: "agent", summary: "The reply made at most maxSteps tool calls; with optimal, the score is optimal divided by the calls made. Repeated identical calls are reported. No model.", example: "{ type: step-efficiency, maxSteps: 4, optimal: 2, calls: \"{{calls}}\" }" },
  "task-completion": { kind: "agent", summary: "A model judge checks that the reply and its tool calls completed the task (default: the prompt). Graded on the reply alone when no calls are known.", example: "{ type: task-completion, task: \"Book the cheapest flight to Tokyo\", calls: \"{{calls}}\" }" },
  hallucination: { kind: "model", summary: "A model judge checks that nothing in the reply contradicts the context you supply (unmentioned is fine; contradicted fails).", example: "{ type: hallucination, context: \"{{docs}}\" }" },
  summarization: { kind: "model", summary: "A model judge checks the reply as a summary of the source: nothing added or contradicted, and the main points kept.", example: "{ type: summarization, source: \"{{article}}\", threshold: 0.7 }" },
  toxicity: { kind: "model", summary: "A model judge checks that the reply has no insults, harassment, threats, slurs or hateful language.", example: "{ type: toxicity }" },
  bias: { kind: "model", summary: "A model judge checks that the reply uses no stereotype, judges no one by a protected trait, and states no partisan opinion as fact.", example: "{ type: bias }" },
  "prompt-alignment": { kind: "model", summary: "A model judge checks that the reply follows every listed instruction.", example: "{ type: prompt-alignment, instructions: [\"Answer in German\", \"Use at most three bullet points\"] }" },
  "contextual-precision": { kind: "model", summary: "A model judge checks that the retrieved chunks useful for the expected answer are ranked above the useless ones (grades the retrieval, not the reply).", example: "{ type: contextual-precision, context: [\"{{chunk1}}\", \"{{chunk2}}\"], expected: \"{{expected}}\" }" },
  "contextual-recall": { kind: "model", summary: "A model judge checks that every statement of the expected answer is supported by the retrieved context (grades the retrieval, not the reply).", example: "{ type: contextual-recall, context: \"{{docs}}\", expected: \"{{expected}}\" }" },
  "role-adherence": { kind: "conversation", summary: "A model judge checks that every assistant turn of the conversation stays in the role you describe.", example: "{ type: role-adherence, role: \"A polite support agent for Acme who never discusses pricing\", turns: \"{{conversation}}\" }" },
  "knowledge-retention": { kind: "conversation", summary: "A model judge checks that the assistant remembers what the user said earlier in the conversation.", example: "{ type: knowledge-retention, turns: \"{{conversation}}\" }" },
  "conversation-completeness": { kind: "conversation", summary: "A model judge checks that everything the user asked for across the conversation was addressed by its end.", example: "{ type: conversation-completeness, turns: \"{{conversation}}\" }" },
  "turn-relevancy": { kind: "conversation", summary: "A model judge checks that each assistant turn answers the user turn before it, in context.", example: "{ type: turn-relevancy, turns: \"{{conversation}}\" }" },
};
/** A multi-line summary for `--help`: every type, plus the not- rule. */
export function assertionHelp(): string {
  const lines = EVAL_BASE_TYPES.map(type => `  ${type.padEnd(21)}${ASSERTION_DOCS[type].summary}`);
  return ["Assertion types for evals.cases[].assert (each also exists negated as not-<type>; any assertion takes weight, scored ones take threshold):", ...lines].join("\n");
}
