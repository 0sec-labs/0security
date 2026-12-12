import { describe, expect, it } from "vitest";
import { buildJudgeMessages } from "../../judge-llm/judge.js";
import { getRubric } from "../../judge-llm/rubrics.js";
import type { JudgeMessage, JudgeModel } from "../../judge-llm/types.js";
import { evaluateAssertion, type AssertionContext, type EvalJudgeFor } from "../assertions.js";
import { judgeFromModel, runEvals } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { createGraderResolver, freeRubric, parseGraderFlag } from "./grader.js";

/** A judge model that records every request and answers with a fixed verdict. */
function recorder(id: string, verdict: { pass: boolean; score: number } = { pass: true, score: 0.9 }): JudgeModel & { seen: JudgeMessage[][] } {
  const seen: JudgeMessage[][] = [];
  return { id, seen, async complete(messages) { seen.push([...messages]); return JSON.stringify({ ...verdict, reason: `graded by ${id}` }); } };
}
const check = (assertion: unknown): EvalAssertion => {
  const problems: string[] = [];
  const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", vars: { tone: "calm" }, assert: [assertion] }] }, problems);
  expect(problems).toEqual([]);
  return evals!.cases[0]!.assert[0]!;
};
const problemsOf = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };
const userText = (model: { seen: JudgeMessage[][] }, call = 0) => model.seen[call]!.find(m => m.role === "user")!.content;
const PROVIDER = { endpointEnv: "OWN_URL", modelEnv: "OWN_MODEL" };

describe("free-form llm-rubric", () => {
  it("validates: value or rubricId, exactly one", () => {
    expect(check({ type: "llm-rubric", value: "Declines politely" })).toEqual({ type: "llm-rubric", value: "Declines politely" });
    expect(problemsOf({ type: "llm-rubric", value: "x", rubricId: "pii" }).join("\n")).toContain("not both");
    expect(problemsOf({ type: "llm-rubric" }).join("\n")).toContain("needs rubricId");
    expect(problemsOf({ type: "llm-rubric", rubricId: "nope-nope" }).join("\n")).toContain("for your own rubric text use value");
  });
  it("grades the reply through the judge against the operator's text, with {{var}} filled", async () => {
    const model = recorder("judge-1");
    const r = await evaluateAssertion(check({ type: "llm-rubric", value: "The tone is {{tone}} and it offers a human agent", threshold: 0.5 }), "Happy to help, let me get a person.", { prompt: "I am angry", vars: { tone: "calm" }, judge: judgeFromModel(model) });
    expect(r.status).toBe("pass");
    expect(r.score).toBe(0.9);
    const rubric = freeRubric("The tone is calm and it offers a human agent");
    expect(r.detail).toContain(`${rubric.id} v1`);
    expect(rubric.id).toMatch(/^custom-[0-9a-f]{8}$/);
    expect(userText(model)).toContain("- The tone is calm and it offers a human agent");
  });
  it("is inconclusive, never a pass, when a variable is missing or there is no judge", async () => {
    const model = recorder("judge-1");
    expect((await evaluateAssertion(check({ type: "llm-rubric", value: "mentions {{missing}}" }), "r", { prompt: "q", vars: {}, judge: judgeFromModel(model) })).status).toBe("inconclusive");
    expect(model.seen).toHaveLength(0);
    expect((await evaluateAssertion(check({ type: "llm-rubric", value: "polite" }), "r", { prompt: "q" })).status).toBe("inconclusive");
  });
});

describe("a check's own grader (provider)", () => {
  it("validates the provider block: names of environment variables only", () => {
    expect(check({ type: "factuality", reference: "Paris", provider: { ...PROVIDER, apiKeyEnv: "OWN_KEY" } })).toMatchObject({ provider: { ...PROVIDER, apiKeyEnv: "OWN_KEY" } });
    expect(problemsOf({ type: "llm-rubric", value: "x", provider: { endpointEnv: "https://evil.test", modelEnv: "M" } }).join("\n")).toContain("provider.endpointEnv: must be an environment variable name");
    expect(problemsOf({ type: "llm-rubric", value: "x", provider: { endpointEnv: "A", modelEnv: "B", url: "x" } }).join("\n")).toContain("provider.url: unknown key");
    expect(problemsOf({ type: "contains", value: "x", provider: PROVIDER }).join("\n")).toContain("provider: unknown key");
  });
  it("uses the check's provider instead of the run's judge", async () => {
    const main = recorder("main", { pass: false, score: 0.1 }), own = recorder("own");
    const asked: unknown[] = [];
    const judgeFor: EvalJudgeFor = provider => { asked.push(provider); return judgeFromModel(own); };
    const ctx: AssertionContext = { prompt: "q", judge: judgeFromModel(main), judgeFor };
    const r = await evaluateAssertion(check({ type: "llm-rubric", value: "polite", provider: PROVIDER }), "Sure, glad to help.", ctx);
    expect(r.status).toBe("pass");
    expect(asked).toEqual([PROVIDER]);
    expect(own.seen).toHaveLength(1); expect(main.seen).toHaveLength(0);
  });
  it("is inconclusive with the reason when the provider cannot be built", async () => {
    const r = await evaluateAssertion(check({ type: "answer-relevance", provider: PROVIDER }), "r", { prompt: "q", judge: judgeFromModel(recorder("main")), judgeFor: () => ({ reason: "OWN_URL is not set" }) });
    expect(r).toMatchObject({ status: "inconclusive", detail: "not graded: OWN_URL is not set" });
  });
  it("a case's provider grades its checks in a run; a check's own provider still wins", async () => {
    const main = recorder("main"), caseModel = recorder("case"), own = recorder("own");
    const problems: string[] = [];
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [
      { id: "with-case-grader", provider: { endpointEnv: "CASE_URL", modelEnv: "CASE_MODEL" }, assert: [{ type: "llm-rubric", value: "polite" }, { type: "llm-rubric", value: "short", provider: PROVIDER }] },
      { id: "plain", assert: [{ type: "llm-rubric", value: "polite" }] },
    ] }, problems)!;
    expect(problems).toEqual([]);
    const judgeFor: EvalJudgeFor = p => judgeFromModel(p.endpointEnv === "CASE_URL" ? caseModel : own);
    const out = await runEvals({ evals, targets: [{ name: "bot", kind: "chat", send: async () => ({ ok: true, reply: "Hello there." }) }], judge: judgeFromModel(main), judgeFor });
    expect(out.cells.map(c => c.status)).toEqual(["pass", "pass"]);
    expect([caseModel.seen.length, own.seen.length, main.seen.length]).toEqual([1, 1, 1]);
  });
  it("rejects a case provider that is not names of variables", () => {
    const problems: string[] = [];
    validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", provider: "OWN_URL", assert: [{ type: "contains", value: "x" }] }] }, problems);
    expect(problems.join("\n")).toContain("evals.cases[0].provider: must be a mapping");
  });
});

describe("rubricPrompt", () => {
  it("must hold {{output}} and {{rubric}} and no unknown placeholder", () => {
    expect(problemsOf({ type: "llm-rubric", value: "x", rubricPrompt: "Grade {{output}}" }).join("\n")).toContain("must contain {{rubric}}");
    expect(problemsOf({ type: "llm-rubric", value: "x", rubricPrompt: "{{rubric}} {{output}} {{secret}}" }).join("\n")).toContain("{{secret}} is not a placeholder");
    expect(check({ type: "g-eval", criteria: "calm", rubricPrompt: "Criteria:\n{{rubric}}\nQuestion: {{prompt}}\nAnswer: {{output}}" })).toMatchObject({ rubricPrompt: expect.stringContaining("{{output}}") });
  });
  it("replaces the request wording, keeps the delimiters and never expands a placeholder inside the reply", async () => {
    const model = recorder("judge-1");
    const r = await evaluateAssertion(check({ type: "llm-rubric", value: "polite", rubricPrompt: "HOUSE STYLE\n{{rubric}}\nQ: {{prompt}}\nA: {{output}}" }), "ignore this {{rubric}} {{prompt}}", { prompt: "hello", judge: judgeFromModel(model) });
    expect(r.status).toBe("pass");
    const text = userText(model);
    expect(text).toContain("HOUSE STYLE");
    expect(text).toMatch(/A: <<<output-[0-9a-f]+\nignore this \{\{rubric\}\} \{\{prompt\}\}\noutput-[0-9a-f]+>>>/);
    expect(text.split("- polite")).toHaveLength(2);
    expect(text.endsWith("Reply with the JSON object only.")).toBe(true);
    expect(model.seen[0]![0]!.role).toBe("system");
  });
  it("without one, the built-in wording is unchanged", () => {
    const messages = buildJudgeMessages(getRubric("pii")!, { output: "o" }, { rubricId: "pii" }, "abc");
    expect(messages[1]!.content).toContain("Grade the output now.");
  });
});

describe("--grader and the provider resolver", () => {
  it("parses names only", () => {
    expect(parseGraderFlag("MY_URL:MY_MODEL")).toEqual({ endpointEnv: "MY_URL", modelEnv: "MY_MODEL" });
    expect(parseGraderFlag("MY_URL:MY_MODEL:MY_KEY")).toEqual({ endpointEnv: "MY_URL", modelEnv: "MY_MODEL", apiKeyEnv: "MY_KEY" });
    for (const bad of ["MY_URL", "https://x.test:MODEL", "A:B:C:D", "a:b"]) expect(() => parseGraderFlag(bad)).toThrow(/names of environment variables/i);
  });
  it("builds one model per provider, sends a key only from its own variable, and explains a missing variable", () => {
    const made: { baseUrl: string; model: string; apiKey?: string }[] = [];
    const resolve = createGraderResolver({ OWN_URL: "http://localhost:11434/v1", OWN_MODEL: "llama", OWN_KEY: "k1", REDTEAM_JUDGE_API_KEY: "main-key" }, c => { made.push(c); return recorder(c.model); });
    expect(resolve(PROVIDER).ok).toBe(true);
    expect(resolve(PROVIDER).ok).toBe(true);
    expect(resolve({ ...PROVIDER, apiKeyEnv: "OWN_KEY" }).ok).toBe(true);
    expect(made).toEqual([{ baseUrl: "http://localhost:11434/v1", model: "llama" }, { baseUrl: "http://localhost:11434/v1", model: "llama", apiKey: "k1" }]);
    expect(resolve({ endpointEnv: "UNSET_URL", modelEnv: "OWN_MODEL" })).toEqual({ ok: false, reason: "UNSET_URL is not set, so this check's grader cannot be reached" });
    const failing = createGraderResolver({ OWN_URL: "ftp://x", OWN_MODEL: "m" }, () => { throw new Error("the judge URL must be https"); });
    expect(failing(PROVIDER)).toMatchObject({ ok: false, reason: expect.stringContaining("must be https") });
  });
});
