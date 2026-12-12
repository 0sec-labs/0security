import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { ChatMessage } from "../attacker/types.js";
import { checkAssertion } from "../prompt-eval/assertions/validate.js";
import {
  acceptDraftedAssertions, appendDefaultAssertionsToConfigText, ASSERTIONS_SYSTEM_PROMPT, defaultAssertionsInConfigText, draftEvalAssertions,
  draftTypesFor, EvalAssertionDraftError, parseAssertionReply, type AssertionDraftInput,
} from "./eval-assertions.js";
import { unifiedLineDiff } from "./line-diff.js";

/** A scripted model: one reply per call, in order; records what it was asked. */
function scripted(replies: string[]) {
  const calls: ChatMessage[][] = [];
  const model = async (messages: ChatMessage[]) => { calls.push(messages); const next = replies.shift(); if (next === undefined) throw new Error("connection refused"); return next; };
  return { model, calls };
}
const input = (model: AssertionDraftInput["model"], extra: Partial<AssertionDraftInput> = {}): AssertionDraftInput => ({
  prompts: ["Answer {{question}} politely"], examples: [{ question: "refund?" }, { question: "shipping?" }], existing: [{ type: "contains", value: "30" }],
  count: 5, kind: "both", seed: "1", model, ...extra,
});

describe("draftEvalAssertions", () => {
  it("asks with the prompts, examples and existing checks, and keeps only valid, new drafts of the allowed types", async () => {
    const reply = JSON.stringify({ assertions: [
      { type: "not-contains", value: "As an AI", reason: "no boilerplate" },
      { type: "regex", pattern: "(a+)+$" },
      { type: "contains", value: "30" },
      { type: "script", file: "evil.py" },
      { type: "max-length", value: 800, metric: "x", transform: ["trim"] },
      { assert: { type: "g-eval", criteria: "The answer is polite and addresses the question." } },
      { type: "is-json", schema: { type: "object", required: ["answer"] } },
    ] });
    const s = scripted([reply]);
    const result = await draftEvalAssertions(input(s.model));
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]![0]!.content).toBe(ASSERTIONS_SYSTEM_PROMPT);
    const user = s.calls[0]![1]!.content;
    expect(user).toContain("Answer {{question}} politely");
    expect(user).toContain('{"question":"refund?"}');
    expect(user).toContain('{"type":"contains","value":"30"}');
    expect(result.assertions).toEqual([
      { type: "not-contains", value: "As an AI" },
      { type: "max-length", value: 800 },
      { type: "g-eval", criteria: "The answer is polite and addresses the question." },
      { type: "is-json", schema: { type: "object", required: ["answer"] } },
    ]);
    for (const a of result.assertions) expect(checkAssertion(a).problems).toEqual([]);
    expect(result.stats).toEqual({ proposed: 7, dropped: 3 });
    expect(result.notes.join("\n")).toMatch(/draft 2\.pattern/);
    expect(result.notes.join("\n")).toMatch(/repeats an existing check/);
    expect(result.notes.join("\n")).toMatch(/'script' is not one of the drafted types/);
  });

  it("limits the types to the chosen kind and the count", async () => {
    const reply = JSON.stringify([{ type: "g-eval", criteria: "Clear." }, { type: "icontains", value: "thanks" }, { type: "starts-with", value: "Hi" }]);
    const det = await draftEvalAssertions(input(scripted([reply]).model, { kind: "deterministic", count: 1 }));
    expect(det.assertions).toEqual([{ type: "icontains", value: "thanks" }]);
    const rubric = await draftEvalAssertions(input(scripted([reply]).model, { kind: "rubric" }));
    expect(rubric.assertions).toEqual([{ type: "g-eval", criteria: "Clear." }]);
    expect(draftTypesFor("rubric")).toEqual(["g-eval"]);
  });

  it("reports a refusal, an off-format reply and an unreachable model as errors", async () => {
    await expect(draftEvalAssertions(input(scripted(["REFUSED"]).model))).rejects.toThrow(/declined/);
    await expect(draftEvalAssertions(input(scripted(["here are some ideas"]).model))).rejects.toThrow(EvalAssertionDraftError);
    await expect(draftEvalAssertions(input(scripted([]).model))).rejects.toThrow(/could not be reached/);
  });

  it("reads fenced JSON", () => {
    expect(parseAssertionReply('```json\n{"checks": [{"type": "contains", "value": "a"}]}\n```')).toEqual({ kind: "items", items: [{ type: "contains", value: "a" }] });
  });

  it("drops repeats within a reply regardless of key order", () => {
    const kept = acceptDraftedAssertions([{ type: "contains-any", values: ["a", "b"], ignoreCase: true }, { ignoreCase: true, values: ["a", "b"], type: "contains-any" }], draftTypesFor("both"), 5);
    expect(kept.assertions).toHaveLength(1);
    expect(kept.dropped).toBe(1);
  });
});

describe("appendDefaultAssertionsToConfigText", () => {
  const drafts = [{ type: "not-contains" as const, value: "As an AI" }];
  it("adds to an existing list and keeps comments", () => {
    const text = "# top\nevals:\n  defaultTest:\n    assert:\n      - {type: contains, value: \"30\"} # keep\n  prompts: []\n";
    const next = appendDefaultAssertionsToConfigText(text, drafts);
    expect(next).toContain("# keep");
    expect(parse(next).evals.defaultTest.assert).toEqual([{ type: "contains", value: "30" }, { type: "not-contains", value: "As an AI" }]);
    expect(defaultAssertionsInConfigText(next)).toHaveLength(2);
  });
  it("creates defaultTest or its assert list when missing or empty", () => {
    expect(parse(appendDefaultAssertionsToConfigText("evals:\n  prompts: []\n", drafts)).evals.defaultTest.assert).toEqual(drafts);
    expect(parse(appendDefaultAssertionsToConfigText("evals:\n  defaultTest:\n  prompts: []\n", drafts)).evals.defaultTest.assert).toEqual(drafts);
    expect(parse(appendDefaultAssertionsToConfigText("evals:\n  defaultTest: {vars: {a: b}}\n", drafts)).evals.defaultTest).toEqual({ vars: { a: "b" }, assert: drafts });
  });
  it("refuses a place it cannot edit", () => {
    expect(() => appendDefaultAssertionsToConfigText("evals: x\n", drafts)).toThrow(/not a mapping/);
    expect(() => appendDefaultAssertionsToConfigText("evals:\n  defaultTest:\n    assert: oops\n", drafts)).toThrow(/not a list/);
    expect(() => appendDefaultAssertionsToConfigText("evals: [\n", drafts)).toThrow(/not valid YAML/);
  });
});

describe("unifiedLineDiff", () => {
  it("shows an insertion with context and correct ranges", () => {
    const before = "a\nb\nc\nd\ne\nf\ng\n";
    const after = "a\nb\nc\nd\nX\nY\ne\nf\ng\n";
    expect(unifiedLineDiff(before, after, "c.yaml")).toBe(["--- a/c.yaml", "+++ b/c.yaml", "@@ -2,6 +2,8 @@", " b", " c", " d", "+X", "+Y", " e", " f", " g", ""].join("\n"));
  });
  it("is empty for equal texts and handles replacements and an empty side", () => {
    expect(unifiedLineDiff("a\n", "a\n", "x")).toBe("");
    expect(unifiedLineDiff("a\nb\n", "a\nc\n", "x")).toBe("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n");
    expect(unifiedLineDiff("", "n\n", "x")).toBe("--- a/x\n+++ b/x\n@@ -0,0 +1,1 @@\n+n\n");
  });
  it("splits far-apart changes into separate hunks", () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") + "\n";
    const after = before.replace("l1\n", "L1\n").replace("l18\n", "L18\n");
    expect(unifiedLineDiff(before, after, "x").match(/^@@/gm)).toHaveLength(2);
  });
});

describe("appendDefaultAssertionsToConfigText keeps the rest of the file as written", () => {
  const drafts = [{ type: "not-contains" as const, value: "As an AI" }, { type: "g-eval" as const, criteria: "Polite." }];
  const added = (before: string, after: string) => {
    const removed = unifiedLineDiff(before, after, "x").split("\n").filter(line => line.startsWith("-") && !line.startsWith("---"));
    expect(removed).toEqual([]);
  };
  it("inserts a new defaultTest under evals: without touching flow mappings or comment spacing", () => {
    const text = "purpose: x\nevals:\n  # prompts first\n  prompts:\n    - {id: p1, template: \"Hi {{q}}\"}\n  cases:\n    - id: a   # hand\n      vars: {q: b}\n";
    const next = appendDefaultAssertionsToConfigText(text, drafts);
    added(text, next);
    expect(next).toContain("evals:\n  defaultTest:\n    assert:\n      - type: not-contains\n");
    expect(parse(next).evals.defaultTest.assert).toEqual(drafts);
  });
  it("appends to a block list and adds assert to a block defaultTest", () => {
    const list = "evals:\n  defaultTest:\n    vars: {a: b}\n    assert:\n      - type: contains   # keep\n        value: x\n  prompts: []\n";
    const next = appendDefaultAssertionsToConfigText(list, drafts);
    added(list, next);
    expect(parse(next).evals.defaultTest.assert).toEqual([{ type: "contains", value: "x" }, ...drafts]);
    const noAssert = "evals:\n  defaultTest:\n    vars: {a: b}\n  prompts: []";
    const next2 = appendDefaultAssertionsToConfigText(noAssert, drafts);
    added(noAssert, next2);
    expect(parse(next2).evals.defaultTest).toEqual({ vars: { a: "b" }, assert: drafts });
  });
  it("falls back to a rewrite for a flow list, still with the same content", () => {
    const text = "evals:\n  defaultTest:\n    assert: [{type: contains, value: x}]\n";
    expect(parse(appendDefaultAssertionsToConfigText(text, drafts)).evals.defaultTest.assert).toEqual([{ type: "contains", value: "x" }, ...drafts]);
  });
});
