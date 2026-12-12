import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { ChatMessage } from "../attacker/types.js";
import { parseDatasetText } from "../prompt-eval/dataset-load.js";
import {
  acceptRows, appendCasesToConfigText, buildCaseMessages, buildPersonaMessages, emptyEvalCaseCache, EvalCaseGenerationError, generateEvalCases, generatedCaseIds, parseEvalCaseCache, parsePersonas,
  renderGeneratedRows, sampleExamples, serializeEvalCaseCache, type EvalCaseGenerationInput,
} from "./eval-cases.js";

/** A scripted model: answers from a list in order and records every request. */
function scripted(replies: (string | Error)[]) {
  const calls: ChatMessage[][] = [];
  const model = async (messages: ChatMessage[]): Promise<string> => {
    calls.push(messages);
    const next = replies.shift();
    if (next === undefined) throw new Error("no scripted reply left");
    if (next instanceof Error) throw next;
    return next;
  };
  return { model, calls };
}
const PERSONAS = JSON.stringify({ personas: ["A busy nurse", "A retired teacher"] });
const cases = (...rows: Record<string, unknown>[]) => JSON.stringify({ cases: rows.map(vars => ({ vars })) });
const input = (model: EvalCaseGenerationInput["model"], over: Partial<EvalCaseGenerationInput> = {}): EvalCaseGenerationInput => ({
  prompts: ["Answer as support: {{question}} (tone: {{tone}})"], variables: ["question", "tone"], examples: [{ question: "refund?", tone: "calm" }],
  personas: 2, perPersona: 2, seed: 7, model, modelName: "my-model", cache: emptyEvalCaseCache(), ...over,
});

describe("eval case generation", () => {
  it("asks for personas, then cases per persona, with the prompts, examples and seed in the request", async () => {
    const { model, calls } = scripted([PERSONAS, cases({ question: "Can I get a refund on night shift?", tone: "tired" }, { question: "Return policy?", tone: "short" }), cases({ question: "How do I return a book?", tone: "polite" })]);
    const out = await generateEvalCases(input(model, { instructions: "Include one question in German." }));
    expect(out.personas).toEqual(["A busy nurse", "A retired teacher"]);
    expect(out.rows).toEqual([
      { persona: "A busy nurse", vars: { question: "Can I get a refund on night shift?", tone: "tired" } },
      { persona: "A busy nurse", vars: { question: "Return policy?", tone: "short" } },
      { persona: "A retired teacher", vars: { question: "How do I return a book?", tone: "polite" } },
    ]);
    expect(out.stats).toMatchObject({ modelCalls: 3, cacheHits: 0 });
    expect(calls).toHaveLength(3);
    const first = calls[0]![1]!.content as string;
    expect(first).toContain("{{question}}"); expect(first).toContain("Variation seed: 7"); expect(first).toContain("Include one question in German.");
    const second = calls[1]![1]!.content as string;
    expect(second).toContain("A busy nurse"); expect(second).toContain("question, tone"); expect(second).toContain('{"question":"refund?","tone":"calm"}');
    expect(out.cacheChanged).toBe(true);
  });

  it("reuses the cache on a re-run and makes no model call", async () => {
    const first = scripted([PERSONAS, cases({ question: "q1", tone: "t1" }), cases({ question: "q2", tone: "t2" })]);
    const one = await generateEvalCases(input(first.model));
    const cache = parseEvalCaseCache(serializeEvalCaseCache(one.cache));
    const again = scripted([]);
    const two = await generateEvalCases(input(again.model, { cache }));
    expect(again.calls).toHaveLength(0);
    expect(two.rows).toEqual(one.rows);
    expect(two.stats).toMatchObject({ modelCalls: 0, cacheHits: 3 });
    expect(two.cacheChanged).toBe(false);
    // Another seed is another request.
    const other = scripted([PERSONAS, cases({ question: "q3", tone: "t3" }), cases({ question: "q4", tone: "t4" })]);
    await generateEvalCases(input(other.model, { cache, seed: 8 }));
    expect(other.calls).toHaveLength(3);
  });

  it("fails cleanly when the persona call refuses, errors or is not JSON", async () => {
    await expect(generateEvalCases(input(scripted(["REFUSED"]).model))).rejects.toThrow(/declined to list personas/);
    await expect(generateEvalCases(input(scripted([new Error("connect ECONNREFUSED")]).model))).rejects.toThrow(EvalCaseGenerationError);
    await expect(generateEvalCases(input(scripted(["sure, here you go"]).model))).rejects.toThrow(/not the JSON/);
    await expect(generateEvalCases(input(scripted([]).model, { variables: [] }))).rejects.toThrow(/no \{\{variables\}\}/);
  });

  it("drops rows that miss a variable or repeat, notes a refusing persona, and stops after repeated failures", async () => {
    const { model } = scripted([PERSONAS, cases({ question: "ok", tone: "x" }, { question: "no tone" }, { question: "ok", tone: "x" }, { question: "refund?", tone: "calm" }), "I'm sorry, but I can't help with that."]);
    const out = await generateEvalCases(input(model, { perPersona: 5 }));
    expect(out.rows.map(r => r.vars)).toEqual([{ question: "ok", tone: "x" }]);
    expect(out.stats).toMatchObject({ droppedRows: 3, refused: 1 });
    expect(out.notes.join("\n")).toMatch(/persona 2: the model declined/);

    const many = JSON.stringify({ personas: ["p1", "p2", "p3", "p4", "p5"] });
    const failing = scripted([many, new Error("x"), new Error("x"), new Error("x")]);
    const res = await generateEvalCases(input(failing.model, { personas: 5 }));
    expect(failing.calls).toHaveLength(4);
    expect(res.rows).toEqual([]);
    expect(res.notes.join("\n")).toMatch(/persona 4: skipped/);
  });

  it("reads untrusted replies strictly", () => {
    expect(parsePersonas("```json\n[\"a\", {\"name\": \"b\"}, \"a\", 3]\n```", 5)).toEqual({ kind: "personas", personas: ["a", "b"] });
    expect(parsePersonas('{"personas": ["a", "b", "c"]}', 2)).toEqual({ kind: "personas", personas: ["a", "b"] });
    expect(parsePersonas("{}", 2)).toEqual({ kind: "unusable" });
    const kept = acceptRows([{ vars: { q: "a\u0007b", n: 3 } }, { q: "x", n: { nested: 1 } }, "text", { q: " ", n: "1" }], ["q", "n"], 10);
    expect(kept).toEqual({ rows: [{ q: "ab", n: "3" }], dropped: 3 });
  });

  it("samples examples the same way for the same seed", () => {
    const examples = Array.from({ length: 30 }, (_, i) => ({ q: `q${i}`, other: "x" }));
    const a = sampleExamples(examples, ["q"], 1, 5);
    expect(a).toEqual(sampleExamples(examples, ["q"], 1, 5));
    expect(a).toHaveLength(5);
    expect(a.every(e => Object.keys(e).join() === "q")).toBe(true);
    expect(sampleExamples(examples, ["q"], 2, 5)).not.toEqual(a);
  });

  it("writes rows a dataset reads back with the same values, in every format", () => {
    const rows = [{ persona: "nurse, night shift", vars: { question: 'Line one\nwith "quotes", commas', tone: "x" } }, { persona: "teacher", vars: { question: "- starts like a list: yes", tone: "y" } }];
    for (const format of ["yaml", "csv", "json", "jsonl"] as const) {
      const back = parseDatasetText(format, renderGeneratedRows(rows, ["question", "tone"], format, "my-model"));
      expect(back.map(r => r.vars)).toEqual(rows.map(r => r.vars));
      expect(back[0]!.metadata).toMatchObject({ persona: "nurse, night shift", generator: "my-model" });
      expect(back[0]!.description).toContain("generated by my-model");
    }
  });

  it("builds plain requests and ids that do not clash", () => {
    expect(buildPersonaMessages(["{{a}}"], 3, 0)[0]!.role).toBe("system");
    expect(buildCaseMessages(["{{a}}"], "p", ["a"], [], 2, 0)[1]!.content).not.toContain("Existing cases");
    expect(generatedCaseIds(3, ["generated-2"])).toEqual(["generated-1", "generated-3", "generated-4"]);
    expect(parseEvalCaseCache("not json")).toEqual(emptyEvalCaseCache());
    expect(parseEvalCaseCache(JSON.stringify({ schema: "0-redteam-eval-case-cache/1", entries: { k: { kind: "cases", model: "m", promptVersion: "v", values: [{ a: 1 }] } } })).entries).toEqual({});
  });
});

describe("appending generated cases to a config", () => {
  const text = `# my config
evals:
  prompts:
    - {id: p, template: "{{q}}"}
  cases:
    - id: one   # keep this comment
      vars: {q: hi}
      assert: [{type: contains, value: x}]
`;
  it("adds to the cases list and keeps comments", () => {
    const out = appendCasesToConfigText(text, [{ id: "generated-1", vars: { q: "multi\nline" }, metadata: { persona: "p" } }]);
    expect(out).toContain("# keep this comment");
    const parsed = parse(out) as { evals: { cases: { id: string; vars: { q: string } }[] } };
    expect(parsed.evals.cases.map(c => c.id)).toEqual(["one", "generated-1"]);
    expect(parsed.evals.cases[1]!.vars.q).toBe("multi\nline");
  });
  it("creates the list when there is none and refuses a list that is not in the file", () => {
    const created = parse(appendCasesToConfigText("evals:\n  prompts: []\n", [{ id: "g", vars: { q: "a" }, metadata: {} }])) as { evals: { cases: unknown[] } };
    expect(created.evals.cases).toHaveLength(1);
    expect(() => appendCasesToConfigText("evals:\n  cases: file://cases.yaml\n", [])).toThrow(/not a list written in the config/);
    expect(() => appendCasesToConfigText("evals: [\n", [])).toThrow(/not valid YAML/);
  });
});
