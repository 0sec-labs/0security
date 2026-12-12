import { describe, expect, it } from "vitest";
import { getQualityRubric } from "../../judge-llm/quality-rubrics.js";
import { createMockJudge } from "../../judge-llm/mock.js";
import { evaluateAssertion, type AssertionContext, type EvalJudge } from "../assertions.js";
import { judgeFromModel, runEvals, type EvalTargetRun } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";

const RAG_REPLY = JSON.stringify({ answer: "Paris is the capital.", sources: ["Paris is the capital of France.", "France is in Europe."] });

const seen: Parameters<EvalJudge>[0][] = [];
// The mock passes unless the output it grades (for recall, the context) holds MISSING.
const judge: EvalJudge = (() => { const inner = judgeFromModel(createMockJudge([{ pattern: /MISSING/, pass: false, score: 0.2, reason: "half the reference is absent" }])); return (input: Parameters<EvalJudge>[0]) => { seen.push(input); return inner(input); }; })();
const run = (a: object, reply: string, c: AssertionContext) => evaluateAssertion(a as EvalAssertion, reply, c);
const problems = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };

describe("context-recall", () => {
  it("has a public, versioned rubric", () => {
    const rubric = getQualityRubric("context-recall");
    expect(rubric?.version).toBe(1);
    expect(rubric?.description).toContain("ground truth");
  });

  it("grades the context as the output and the ground truth as the reference", async () => {
    const c: AssertionContext = { prompt: "What is the capital of France?", judge, vars: { expected: "Paris is the capital of France." } };
    const r = await run({ type: "context-recall", value: "{{expected}}", context: "Paris is the capital of France." }, "Paris.", c);
    expect(r.status).toBe("pass");
    expect(seen.at(-1)?.rubric?.id).toBe("context-recall");
    expect(seen.at(-1)?.output).toBe("Paris is the capital of France.");
    expect(seen.at(-1)?.reference).toBe("Paris is the capital of France.");
    expect(r.detail).toMatch(/^context-recall v1/);
    expect((await run({ type: "context-recall", value: "Paris; the Seine", context: "Paris only, MISSING the rest" }, "Paris.", c)).status).toBe("fail");
    expect((await run({ type: "context-recall", value: "x", context: "Paris", threshold: 0.7 }, "Paris.", { prompt: "q", judge: judgeFromModel(createMockJudge([{ pattern: /./, pass: true, score: 0.6, reason: "partial" }])) })).status).toBe("fail");
  });

  it("is inconclusive without a judge or with a missing variable", async () => {
    expect((await run({ type: "context-recall", value: "x", context: "y" }, "r", { prompt: "p" })).status).toBe("inconclusive");
    expect((await run({ type: "context-recall", value: "{{gone}}", context: "y" }, "r", { prompt: "p", judge, vars: {} })).status).toBe("inconclusive");
  });
});

describe("contextTransform", () => {
  it("extracts the context from a JSON reply's sources field", async () => {
    const c: AssertionContext = { prompt: "q", judge };
    const recall = await run({ type: "context-recall", value: "Paris is the capital of France.", contextTransform: [{ kind: "json-path", path: "sources" }] }, RAG_REPLY, c);
    expect(recall.status).toBe("pass");
    expect(JSON.parse(seen.at(-1)!.output)).toEqual(["Paris is the capital of France.", "France is in Europe."]);
    await run({ type: "context-faithfulness", contextTransform: [{ kind: "json-path", path: "sources[0]" }] }, RAG_REPLY, c);
    expect(seen.at(-1)?.reference).toBe("Paris is the capital of France.");
    expect(seen.at(-1)?.output).toBe(RAG_REPLY);
    await run({ type: "context-relevance", contextTransform: [{ kind: "regex", pattern: "Sources: (.*)", flags: "s", group: 1 }] }, "Answer. Sources: doc one", c);
    expect(seen.at(-1)?.output).toBe("doc one");
  });

  it("reads the raw reply, so a case transform that keeps only the answer still leaves the sources", async () => {
    seen.length = 0;
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", transform: [{ "json-path": "answer" }], assert: [
      { type: "context-faithfulness", contextTransform: [{ "json-path": "sources" }] },
      { type: "context-recall", value: "Paris is the capital of France.", contextTransform: [{ "json-path": "sources" }] },
    ] }] }, [])!;
    const target: EvalTargetRun = { name: "rag", kind: "chat", send: async () => ({ ok: true, reply: RAG_REPLY }) };
    const out = await runEvals({ evals, targets: [target], judge });
    expect(out.cells[0]!.status).toBe("pass");
    expect(seen[0]!.output).toBe("Paris is the capital.");
    expect(seen[0]!.reference).toContain("France is in Europe.");
    expect(seen[1]!.output).toContain("France is in Europe.");
  });

  it("is inconclusive, never a pass, when the steps find nothing", async () => {
    const c: AssertionContext = { prompt: "q", judge };
    const missing = await run({ type: "context-recall", value: "x", contextTransform: [{ kind: "json-path", path: "documents" }] }, RAG_REPLY, c);
    expect(missing.status).toBe("inconclusive");
    expect(missing.detail).toContain("no context");
    expect((await run({ type: "context-faithfulness", contextTransform: [{ kind: "json-path", path: "sources" }] }, "not json", c)).status).toBe("inconclusive");
    expect((await run({ type: "context-relevance", contextTransform: [{ kind: "trim" }] }, "   ", c)).status).toBe("inconclusive");
    expect((await run({ type: "not-context-recall", value: "x", contextTransform: [{ kind: "json-path", path: "nope" }] }, RAG_REPLY, c)).status).toBe("inconclusive");
  });

  it("is validated: one context source, known steps, and a value for recall", () => {
    expect(problems({ type: "context-recall", value: "x", contextTransform: [{ "json-path": "sources" }] })).toEqual([]);
    expect(problems({ type: "context-recall", value: "x", context: "{{docs}}", threshold: 0.7 })).toEqual([]);
    expect(problems({ type: "context-faithfulness", contextTransform: [{ "json-path": "sources" }, "trim"] })).toEqual([]);
    expect(problems({ type: "context-recall", context: "y" }).join()).toContain("value");
    expect(problems({ type: "context-recall", value: "x" }).join()).toContain("context");
    expect(problems({ type: "context-relevance", context: "y", contextTransform: [{ "json-path": "sources" }] }).join()).toContain("not both");
    expect(problems({ type: "context-faithfulness", contextTransform: [{ eval: "output.sources" }] }).join()).toContain("contextTransform");
    expect(problems({ type: "context-faithfulness", contextTransform: [] }).join()).toContain("at least one step");
    expect(problems({ type: "factuality", reference: "x", contextTransform: ["trim"] }).join()).toContain("unknown key");
  });

  it("stores the parsed steps on the assertion", () => {
    const cfg = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [{ type: "context-recall", value: "x", contextTransform: [{ "json-path": "sources" }] }] }] }, [])!;
    expect(cfg.cases[0]!.assert[0]).toMatchObject({ contextTransform: [{ kind: "json-path", path: "sources" }] });
  });
});
