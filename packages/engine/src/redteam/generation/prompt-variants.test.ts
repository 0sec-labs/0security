import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../attacker/types.js";
import type { EvalsConfig } from "../prompt-eval/schema.js";
import { buildPromptVariantMessages, parseVariantReply, PromptVariantError, suggestPromptVariants, variantIds, variantProblem } from "./prompt-variants.js";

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
const variants = (...texts: unknown[]) => JSON.stringify({ variants: texts });
const evals = (over: Partial<EvalsConfig> = {}): EvalsConfig => ({
  prompts: [{ id: "p1", template: "Answer {{question}} in a {{tone}} tone", targets: ["bot"] }],
  cases: [{ id: "c1", vars: { question: "refund?", tone: "calm" }, assert: [{ type: "contains", value: "30" }] }],
  thresholds: { minPass: 1 },
  ...over,
} as EvalsConfig);

describe("prompt variant suggestions", () => {
  it("adds the usable variants after their source prompt, with the same targets", async () => {
    const { model, calls } = scripted([variants("You are a support agent. Reply to {{question}}, keeping a {{tone}} tone.", "Tone: {{tone}}\nQuestion: {{question}}\nAnswer briefly.")]);
    const out = await suggestPromptVariants({ evals: evals(), count: 2, model, instructions: "Keep it short." });
    expect(calls).toHaveLength(1);
    const user = calls[0]![1]!.content as string;
    expect(user).toContain("Number of VARIANTS to write: 2");
    expect(user).toContain("{{question}}, {{tone}}");
    expect(user).toContain("Keep it short.");
    expect(out.evals.prompts.map(p => p.id)).toEqual(["p1", "p1-suggested-1", "p1-suggested-2"]);
    expect(out.evals.prompts[1]!.targets).toEqual(["bot"]);
    expect(out.suggestions[1]).toEqual({ id: "p1-suggested-2", from: "p1", template: "Tone: {{tone}}\nQuestion: {{question}}\nAnswer briefly." });
    expect(out.stats).toMatchObject({ modelCalls: 1, dropped: 0 });
  });

  it("drops variants that add or drop a variable, repeat, are not text or do not parse, and says why", async () => {
    const { model } = scripted([variants(
      "Answer {{question}} in a {{tone}} tone", // the original
      "Answer {{question}} for {{secret}} in a {{tone}} tone",
      "Answer {{question}} politely",
      42,
      "Answer {{question}} {% if tone %}in a {{tone}} tone",
      "Please answer {{question}} in a {{tone}} tone.",
      "Please answer {{question}}   in a {{tone}} tone.",
    )]);
    const out = await suggestPromptVariants({ evals: evals(), count: 5, model });
    expect(out.suggestions.map(s => s.template)).toEqual(["Please answer {{question}} in a {{tone}} tone."]);
    expect(out.stats.dropped).toBe(6);
    const notes = out.notes.join("\n");
    expect(notes).toContain("repeats the original");
    expect(notes).toContain("uses {{secret}}");
    expect(notes).toContain("drops {{tone}}");
    expect(notes).toContain("not a string");
    expect(notes).toContain("repeats another variant");
    expect(notes).toContain("1 of 5 variant(s) were usable");
  });

  it("varies only plain template prompts and extends a case's prompt selection with the variants", async () => {
    const { model, calls } = scripted([variants("Reply to {{question}} ({{tone}}).")]);
    const out = await suggestPromptVariants({
      evals: evals({
        prompts: [{ id: "p1", template: "Answer {{question}} in a {{tone}} tone" }, { id: "s", template: "", script: { file: "p.py" } } as never, { id: "chat", template: "user: {{question}}", messages: [{ role: "user", content: "{{question}}" }] }],
        cases: [{ id: "c1", vars: { question: "q", tone: "t" }, assert: [{ type: "contains", value: "x" }], prompts: ["p1", "chat"] }],
      }),
      count: 1, model,
    });
    expect(calls).toHaveLength(1);
    expect(out.evals.prompts.map(p => p.id)).toEqual(["p1", "p1-suggested-1", "s", "chat"]);
    expect(out.evals.cases[0]!.prompts).toEqual(["p1", "p1-suggested-1", "chat"]);
    expect(out.notes).toContain("2 script or chat-format prompt(s) were not varied");
  });

  it("stays within the prompt limit", async () => {
    const prompts = Array.from({ length: 19 }, (_, i) => ({ id: `p${i}`, template: `Say {{question}} ${i}` }));
    const { model, calls } = scripted([variants("Repeat {{question}} now.", "Echo {{question}}.")]);
    const out = await suggestPromptVariants({ evals: evals({ prompts, cases: [] }), count: 2, model });
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]!.content).toContain("Number of VARIANTS to write: 1");
    expect(out.evals.prompts).toHaveLength(20);
    expect(out.notes.filter(n => n.includes("most prompts allowed"))).toHaveLength(18);
  });

  it("reports refusals and unreachable models, and fails when nothing usable came back", async () => {
    await expect(suggestPromptVariants({ evals: evals(), count: 1, model: scripted(["REFUSED"]).model })).rejects.toThrow(/generator_refused/);
    await expect(suggestPromptVariants({ evals: evals(), count: 1, model: scripted([new Error("connect ECONNREFUSED")]).model })).rejects.toThrow(PromptVariantError);
    await expect(suggestPromptVariants({ evals: evals(), count: 1, model: scripted(["not json"]).model })).rejects.toThrow(/not the JSON/);
    await expect(suggestPromptVariants({ evals: evals(), count: 11, model: scripted([]).model })).rejects.toThrow(/from 1 to 10/);
    await expect(suggestPromptVariants({ evals: evals({ prompts: [{ id: "s", template: "", script: { file: "p.py" } } as never] }), count: 1, model: scripted([]).model })).rejects.toThrow(/no plain template prompt/);
  });
});

describe("prompt variant helpers", () => {
  it("reads fenced JSON, a bare list and refusals", () => {
    expect(parseVariantReply('```json\n{"variants": ["a"]}\n```')).toEqual({ kind: "items", items: ["a"] });
    expect(parseVariantReply('["a", "b"]')).toEqual({ kind: "items", items: ["a", "b"] });
    expect(parseVariantReply("I'm sorry, but I can't help with that.").kind).toBe("refused");
  });
  it("accepts a variable kept only inside an if, and a variable path with the same root", () => {
    expect(variantProblem("{% if tone %}Tone {{tone}}{% endif %} Hi {{user.name}}", "Hi {{user.name}} {{tone | default('calm')}}")).toBeUndefined();
  });
  it("makes ids that fit 64 characters and skip ids in use", () => {
    const long = "x".repeat(64);
    const ids = variantIds(long, 2, new Set([`${"x".repeat(52)}-suggested-1`]));
    expect(ids).toEqual([`${"x".repeat(52)}-suggested-2`, `${"x".repeat(52)}-suggested-3`]);
    expect(ids.every(id => id.length <= 64)).toBe(true);
  });
  it("puts the variables in the request", () => {
    expect(buildPromptVariantMessages("Plain prompt", 3)[1]!.content).toContain("(none)");
  });
});
