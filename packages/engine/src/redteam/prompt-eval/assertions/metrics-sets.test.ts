import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext, type EvalJudge } from "../assertions.js";
import { failingFromResults } from "../filter.js";
import { runEvals, type EvalTargetRun } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { aggregateScore } from "./max-score.js";
import { gleu, meteor, rougeL, rougeS, ROUGE_S_WORD_CAP } from "./scores.js";
import { porterStem } from "./stem.js";
import { flatAssertions } from "./types.js";

const ctx: AssertionContext = { prompt: "p" };
const run = (a: object, reply: string, c: AssertionContext = ctx) => evaluateAssertion(a as EvalAssertion, reply, c);
const problems = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "hi" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };

describe("Porter stemmer", () => {
  it("matches the reference vectors of the published algorithm", () => {
    const vectors: Record<string, string> = {
      caresses: "caress", ponies: "poni", ties: "ti", caress: "caress", cats: "cat", feed: "feed", agreed: "agre", plastered: "plaster",
      motoring: "motor", sing: "sing", conflated: "conflat", troubled: "troubl", sized: "size", hopping: "hop", tanned: "tan", falling: "fall",
      hissing: "hiss", fizzed: "fizz", failing: "fail", filing: "file", happy: "happi", sky: "sky", relational: "relat", conditional: "condit",
      rational: "ration", valenci: "valenc", digitizer: "digit", operator: "oper", feudalism: "feudal", decisiveness: "decis", hopefulness: "hope",
      callousness: "callous", formaliti: "formal", sensitiviti: "sensit", sensibiliti: "sensibl", triplicate: "triplic", formative: "form",
      formalize: "formal", electriciti: "electr", electrical: "electr", hopeful: "hope", goodness: "good", revival: "reviv", allowance: "allow",
      inference: "infer", airliner: "airlin", gyroscopic: "gyroscop", adjustable: "adjust", defensible: "defens", irritant: "irrit",
      replacement: "replac", adjustment: "adjust", dependent: "depend", adoption: "adopt", homologou: "homolog", communism: "commun",
      activate: "activ", angulariti: "angular", homologous: "homolog", effective: "effect", bowdlerize: "bowdler", probate: "probat", rate: "rate",
      cease: "ceas", controll: "control", roll: "roll", generalization: "gener", running: "run", runs: "run",
    };
    for (const [word, stem] of Object.entries(vectors)) expect(porterStem(word), word).toBe(stem);
  });
  it("leaves short words and non-letters alone", () => {
    expect(porterStem("is")).toBe("is");
    expect(porterStem("abc123")).toBe("abc123");
  });
});

describe("ROUGE-L and ROUGE-S reference vectors (Lin 2004)", () => {
  // The paper's example: S1 is the reference; S2 keeps the order, S3 reverses it, S4 swaps the halves.
  const s1 = "police killed the gunman", s2 = "police kill the gunman", s3 = "the gunman kill police", s4 = "the gunman police killed";
  it("ROUGE-L is the longest common subsequence F1", () => {
    expect(rougeL(s2, s1)).toBeCloseTo(0.75, 10);
    expect(rougeL(s3, s1)).toBeCloseTo(0.5, 10);
    expect(rougeL("the cat was sitting on the mat", "the cat sat on the mat")).toBeCloseTo(50 / 65, 10);
    expect(rougeL("", s1)).toBe(0);
    expect(rougeL(s1, s1)).toBe(1);
  });
  it("ROUGE-S counts word pairs in order with any gap", () => {
    expect(rougeS(s2, s1)).toBeCloseTo(3 / 6, 10);
    expect(rougeS(s3, s1)).toBeCloseTo(1 / 6, 10);
    expect(rougeS(s4, s1)).toBeCloseTo(2 / 6, 10);
    expect(rougeS("one", s1)).toBe(0);
    expect(rougeS(s1, s1)).toBe(1);
    expect(rougeS(Array.from({ length: ROUGE_S_WORD_CAP + 1 }, (_, i) => `w${i}`).join(" "), s1)).toBeUndefined();
  });
  it("repeated words count with multiplicity", () => {
    // The candidate has one pair (a a); the reference has six, three of them a a. One match: precision 1, recall 1/6.
    expect(rougeS("a a", "a a a b")).toBeCloseTo((2 * 1 * (1 / 6)) / (1 + 1 / 6), 10);
  });
});

describe("GLEU reference vectors", () => {
  it("is the lower of precision and recall over 1 to 4-grams", () => {
    // Candidate 3+2+1 n-grams, all present; reference 6+5+4+3 = 18. 6 / 18.
    expect(gleu("the cat sat", ["the cat sat on the mat"])).toBeCloseTo(1 / 3, 10);
    // Symmetric: the reference longer or the candidate longer gives the same score.
    expect(gleu("the cat sat on the mat", ["the cat sat"])).toBeCloseTo(1 / 3, 10);
    expect(gleu("the cat sat on the mat", ["the cat sat on the mat"])).toBe(1);
    expect(gleu("dogs bark", ["the cat sat"])).toBe(0);
    expect(gleu("", ["the cat"])).toBe(0);
  });
  it("takes the best reference", () => {
    expect(gleu("the cat sat", ["a dog ran", "the cat sat"])).toBe(1);
  });
});

describe("METEOR reference vectors (exact and stem stages)", () => {
  it("scores a perfect match below 1 only by the one-chunk penalty", () => {
    expect(meteor("the cat sat on the mat", ["the cat sat on the mat"])).toBeCloseTo(1 - 0.5 * (1 / 6) ** 3, 10);
  });
  it("computes Fmean and the fragmentation penalty", () => {
    // 5 exact matches of 7 candidate and 6 reference words, in 2 chunks.
    const p = 5 / 7, r = 5 / 6, fmean = (p * r) / (0.9 * p + 0.1 * r);
    expect(meteor("the cat was sitting on the mat", ["the cat sat on the mat"])).toBeCloseTo(fmean * (1 - 0.5 * 0.4 ** 3), 10);
  });
  it("matches stems after exact words", () => {
    // the, running exact; cats and cat share a stem. 3 matches of 4 and 4, in 2 chunks.
    expect(meteor("the cats are running", ["the cat is running"])).toBeCloseTo(0.75 * (1 - 0.5 * (2 / 3) ** 3), 10);
    // Without the stem stage the score would be lower.
    expect(meteor("the cats are running", ["the cat is running"])).toBeGreaterThan(meteor("the dogs are running", ["the cat is running"]));
  });
  it("takes alpha, beta and gamma, and is 0 without overlap", () => {
    expect(meteor("the cat sat on the mat", ["the cat sat on the mat"], { gamma: 0 })).toBe(1);
    expect(meteor("dogs", ["cats"])).toBe(0);
    expect(meteor("", ["cats"])).toBe(0);
  });
});

describe("the new score assertions", () => {
  it("rouge-l, rouge-s, gleu and meteor pass and fail on their thresholds and report the score", async () => {
    const ref = "the cat sat on the mat";
    for (const type of ["rouge-l", "rouge-s", "gleu", "meteor"]) {
      const same = await run({ type, value: ref }, "The cat sat on the mat.");
      expect(same.status, type).toBe("pass");
      expect(same.score, type).toBeGreaterThan(0.9);
      expect((await run({ type, value: ref }, "dogs bark loudly at night")).status, type).toBe("fail");
      expect((await run({ type: `not-${type}`, value: ref }, "dogs bark loudly at night")).status, type).toBe("pass");
      expect((await run({ type, value: ref, threshold: 0 }, "dogs bark")).status, type).toBe("pass");
    }
  });
  it("fill {{vars}} and are inconclusive when a variable is missing", async () => {
    expect((await run({ type: "meteor", value: "{{ref}}" }, "the cat", { prompt: "p", vars: { ref: "the cat" } })).status).toBe("pass");
    expect((await run({ type: "gleu", value: "{{ref}}" }, "the cat")).status).toBe("inconclusive");
  });
  it("rouge-s is inconclusive past the word cap", async () => {
    const long = Array.from({ length: ROUGE_S_WORD_CAP + 1 }, (_, i) => `w${i}`).join(" ");
    expect((await run({ type: "rouge-s", value: "the cat" }, long)).status).toBe("inconclusive");
  });
  it("validates fields", () => {
    expect(problems({ type: "rouge-l", value: "x", threshold: 0.5 })).toEqual([]);
    expect(problems({ type: "rouge-s", value: ["x", "y"] })).toEqual([]);
    expect(problems({ type: "gleu" })[0]).toContain("value");
    expect(problems({ type: "meteor", value: "x", alpha: 0.8, beta: 2, gamma: 0.3 })).toEqual([]);
    expect(problems({ type: "meteor", value: "x", alpha: 2 })[0]).toContain("alpha");
    expect(problems({ type: "rouge-l", value: "x", n: 2 })[0]).toContain("n");
  });
});

describe("model-graded-closedqa", () => {
  it("sends the closed-QA rubric with the filled criterion and follows the verdict", async () => {
    const seen: Parameters<EvalJudge>[0][] = [];
    const judge = (pass: boolean): EvalJudge => async input => { seen.push(input); return { pass, score: pass ? 1 : 0, reason: pass ? "yes" : "no", rubric: input.rubric! } as Awaited<ReturnType<EvalJudge>>; };
    const yes = await run({ type: "model-graded-closedqa", criteria: "names {{city}}" }, "Paris.", { prompt: "capital?", vars: { city: "Paris" }, judge: judge(true) });
    expect(yes.status).toBe("pass");
    expect(yes.detail).toContain("model-graded-closedqa v1");
    expect(seen[0]!.rubric!.id).toBe("model-graded-closedqa");
    expect(seen[0]!.criteria).toBe("names Paris");
    expect((await run({ type: "model-graded-closedqa", criteria: "names Paris" }, "Rome.", { prompt: "q", judge: judge(false) })).status).toBe("fail");
  });
  it("is inconclusive without a judge or a variable, never a pass", async () => {
    expect((await run({ type: "model-graded-closedqa", criteria: "x" }, "r")).status).toBe("inconclusive");
    expect((await run({ type: "not-model-graded-closedqa", criteria: "x" }, "r")).status).toBe("inconclusive");
    expect((await run({ type: "model-graded-closedqa", criteria: "{{nope}}" }, "r", { prompt: "q", judge: async () => { throw new Error("unused"); } })).status).toBe("inconclusive");
  });
  it("needs criteria", () => {
    expect(problems({ type: "model-graded-closedqa" })[0]).toContain("criteria");
    expect(problems({ type: "model-graded-closedqa", criteria: "is polite", threshold: 0.8 })).toEqual([]);
  });
});

describe("assert-set threshold semantics", () => {
  const set = (assert: object[], extra: object = {}) => ({ type: "assert-set", assert, ...extra });
  const yes = { type: "contains", value: "cat" }, no = { type: "contains", value: "dog" }, unknown = { type: "max-cost", value: 1 };
  it("without a threshold every member must pass", async () => {
    expect((await run(set([yes, yes]), "cat")).status).toBe("pass");
    const r = await run(set([yes, no]), "cat");
    expect(r.status).toBe("fail");
    expect(r.score).toBeCloseTo(0.5);
    expect(r.detail).toContain("1 of 2 checks passed");
    expect(r.detail).toContain("contains fail");
  });
  it("with a threshold the weighted share must reach it", async () => {
    expect((await run(set([yes, no], { threshold: 0.5 }), "cat")).status).toBe("pass");
    expect((await run(set([yes, no], { threshold: 0.51 }), "cat")).status).toBe("fail");
    expect((await run(set([yes, no, no, no], { threshold: 0.25 }), "cat")).status).toBe("pass");
    // Weights inside the set count: 3 of 4 by weight.
    expect((await run(set([{ ...yes, weight: 3 }, no], { threshold: 0.75 }), "cat")).status).toBe("pass");
    expect((await run(set([yes, { ...no, weight: 3 }], { threshold: 0.3 }), "cat")).status).toBe("fail");
  });
  it("a weight-0 member is advisory", async () => {
    expect((await run(set([yes, { ...no, weight: 0 }]), "cat")).status).toBe("pass");
  });
  it("an inconclusive member is inconclusive unless the set cannot reach the threshold anyway", async () => {
    expect((await run(set([yes, unknown]), "cat")).status).toBe("inconclusive");
    expect((await run(set([no, unknown]), "cat")).status).toBe("fail");
    expect((await run(set([yes, unknown], { threshold: 0.5 }), "cat")).status).toBe("inconclusive");
    expect((await run(set([no, no, unknown], { threshold: 0.5 }), "cat")).status).toBe("fail");
    expect((await run(set([yes, unknown]), "cat")).score).toBeUndefined();
  });
  it("is negated as a whole", async () => {
    expect((await run({ ...set([yes, no]), type: "not-assert-set" }, "cat")).status).toBe("pass");
    expect((await run({ ...set([yes]), type: "not-assert-set" }, "cat")).status).toBe("fail");
  });
  it("counts in the case with its own weight and score", async () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", threshold: 0.7, assert: [set([yes, no], { threshold: 0.5, weight: 2 }), yes] }] }, [])!;
    const out = await runEvals({ evals, targets: [{ name: "t", kind: "chat", send: async () => ({ ok: true, reply: "cat" }) }] });
    // The set passes with score 0.5 and weight 2, the contains passes with 1: (2 x 0.5 + 1) / 3 = 0.67, below 0.7.
    expect(out.cells[0]!.assertions[0]!.status).toBe("pass");
    expect(out.cells[0]!.score).toBeCloseTo(2 / 3);
    expect(out.cells[0]!.status).toBe("fail");
  });
  it("validates members with their own paths, and refuses nesting and cross-cell members", () => {
    expect(problems(set([yes, no], { threshold: 0.5, weight: 2 }))).toEqual([]);
    expect(problems(set([]))[0]).toContain("1 to 20");
    expect(problems(set([{ type: "contains" }]))[0]).toContain("assert[0].assert[0].value");
    expect(problems(set([set([yes])]))[0]).toContain("cannot be inside an assert-set");
    expect(problems(set([{ type: "select-best" }]))[0]).toContain("cannot be inside an assert-set");
    expect(problems(set([{ type: "not-max-score" }]))[0]).toContain("cannot be inside an assert-set");
    expect(problems(set([{ ...yes, weight: 0 }]))[0]).toContain("weight 0");
    expect(problems(set([yes], { threshold: 2 }))[0]).toContain("threshold");
  });
  it("flatAssertions reaches the members, for the checks of what a run needs", () => {
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [set([yes, { type: "factuality", reference: "r" }]), no] }] }, [])!;
    expect(flatAssertions(evals.cases[0]!.assert).map(a => a.type)).toEqual(["contains", "factuality", "contains"]);
  });
});

describe("max-score", () => {
  const target = (name: string, reply: string): EvalTargetRun => ({ name, kind: "chat", send: async () => ({ ok: true, reply }) });
  const cfg = (assert: object[], threshold?: number) => {
    const p: string[] = [];
    const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert, ...(threshold !== undefined ? { threshold } : {}) }] }, p);
    expect(p).toEqual([]);
    return evals!;
  };
  const checks = [{ type: "contains", value: "cat" }, { type: "contains", value: "mat" }, { type: "rouge-l", value: "the cat sat on the mat" }];
  it("passes the reply with the best weighted average and fails the others, with no model", async () => {
    const out = await runEvals({ evals: cfg([...checks, { type: "max-score" }]), targets: [target("a", "the cat"), target("b", "the cat sat on the mat"), target("c", "a dog")] });
    const ms = Object.fromEntries(out.cells.map(c => [c.target, c.assertions[3]!]));
    expect(ms["b"]!.status).toBe("pass");
    expect(ms["a"]!.status).toBe("fail");
    expect(ms["c"]!.status).toBe("fail");
    expect(ms["b"]!.detail).toContain("weighted average 1.00, the best of 3 replies");
    expect(ms["a"]!.detail).toContain("b / p");
  });
  it("counts a failing scored check by its score, so a near miss ranks above a wide one", () => {
    const asserts = cfg([{ type: "rouge-l", value: "x" }, { type: "max-score" }]).cases[0]!.assert;
    const near = aggregateScore([{ type: "rouge-l", status: "fail", detail: "", score: 0.6 }], asserts, {});
    const far = aggregateScore([{ type: "rouge-l", status: "fail", detail: "", score: 0.1 }], asserts, {});
    expect(near).toEqual({ score: 0.6 });
    expect(far).toEqual({ score: 0.1 });
  });
  it("applies weights by type, method sum and a threshold", async () => {
    // a passes contains cat only, b passes contains mat only. With mat weighted 3, b wins.
    const evals = cfg([checks[0]!, checks[1]!, { type: "max-score", weights: { contains: 0 } }]);
    const none = await runEvals({ evals, targets: [target("a", "cat"), target("b", "mat")] });
    expect(none.cells[0]!.assertions[2]!.status).toBe("inconclusive");
    expect(none.cells[0]!.assertions[2]!.detail).toContain("no other check");
    const sumCfg = cfg([checks[0]!, { ...checks[1]!, weight: 3 }, { type: "max-score", method: "sum" }]);
    const sum = await runEvals({ evals: sumCfg, targets: [target("a", "cat"), target("b", "mat")] });
    expect(sum.cells.find(c => c.target === "b")!.assertions[2]!.status).toBe("pass");
    expect(sum.cells.find(c => c.target === "b")!.assertions[2]!.detail).toContain("weighted sum 3.00");
    const high = await runEvals({ evals: cfg([...checks.slice(0, 2), { type: "max-score", threshold: 0.9 }]), targets: [target("a", "cat"), target("b", "mat")] });
    expect(high.cells.every(c => c.assertions[2]!.status === "fail")).toBe(true);
    expect(high.cells[0]!.assertions[2]!.detail).toContain("below the threshold");
  });
  it("passes every reply tied with the best, and not-max-score is the reverse", async () => {
    const tie = await runEvals({ evals: cfg([checks[0]!, { type: "max-score" }]), targets: [target("a", "cat"), target("b", "cat"), target("c", "dog")] });
    expect(tie.cells.map(c => c.assertions[1]!.status)).toEqual(["pass", "pass", "fail"]);
    expect(tie.cells[0]!.assertions[1]!.detail).toContain("tied with 1 other");
    const not = await runEvals({ evals: cfg([checks[0]!, { type: "not-max-score" }]), targets: [target("a", "cat"), target("b", "dog")] });
    expect(not.cells.map(c => c.assertions[1]!.status)).toEqual(["fail", "pass"]);
  });
  it("is inconclusive with one reply or an inconclusive counted check, never a pass", async () => {
    const one = await runEvals({ evals: cfg([checks[0]!, { type: "max-score" }]), targets: [target("a", "cat")] });
    expect(one.cells[0]!.assertions[1]!.status).toBe("inconclusive");
    const unknown = await runEvals({ evals: cfg([checks[0]!, { type: "max-cost", value: 1 }, { type: "max-score" }]), targets: [target("a", "cat"), target("b", "dog")] });
    expect(unknown.cells.map(c => c.assertions[2]!.status)).toEqual(["inconclusive", "inconclusive"]);
    expect(unknown.cells[0]!.assertions[2]!.detail).toContain("max-cost check is inconclusive");
  });
  it("recomputes the case status and score", async () => {
    const out = await runEvals({ evals: cfg([checks[0]!, { type: "max-score" }], 0.5), targets: [target("a", "cat"), target("b", "dog")] });
    const a = out.cells.find(c => c.target === "a")!, b = out.cells.find(c => c.target === "b")!;
    expect(a.status).toBe("pass"); expect(a.score).toBe(1);
    expect(b.status).toBe("fail"); expect(b.score).toBe(0);
  });
  it("validates method, weights and threshold", () => {
    expect(problems({ type: "max-score", method: "median" })[0]).toContain("method");
    expect(problems({ type: "max-score", weights: { nope: 1 } })[0]).toContain("not an assertion type");
    expect(problems({ type: "max-score", weights: { contains: "3" } })[0]).toContain("0 to 100");
    expect(problems({ type: "max-score", threshold: 2 })[0]).toContain("0 to 1");
    expect(problems({ type: "max-score", method: "sum", threshold: 2 })).toEqual([]);
    expect(problems({ type: "max-score", weights: { "not-contains": 2, factuality: 0 } })).toEqual([]);
  });
  it("makes --filter-failing re-run the whole case", () => {
    const evals = cfg([checks[0]!, { type: "max-score" }]);
    const selection = failingFromResults({ schema: "0.redteam.eval.v1", cells: [{ prompt: "p", case: "c", target: "a", status: "fail" }] }, evals, ["a", "b"])!;
    expect(selection.wholeCases).toEqual(["c"]);
    expect(selection.include({ prompt: "p", case: "c", target: "b" })).toBe(true);
  });
});
