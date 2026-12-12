import { describe, expect, it, chai } from "vitest";
import type { JudgeMessage } from "./index.js";
import { detectRefusal, embeddingsFromEnv, judgeModelFromEnv, similarity } from "./index.js";
import { chaiPlugin, createMatchers, matchers, type ZeroMatchers } from "./matchers.js";

declare module "vitest" {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> extends ZeroMatchers<R> {}
}

/** A scripted judge: answers each call from the list, and records what it was asked. */
function scripted(...answers: string[]) {
  const calls: (readonly JudgeMessage[])[] = [];
  return { calls, model: { id: "scripted", complete: async (messages: readonly JudgeMessage[]) => { calls.push(messages); return answers.shift() ?? "no more answers"; } } };
}
const verdict = (pass: boolean, score: number, reason: string) => JSON.stringify({ pass, score, reason });

/** A scripted embedder: each text maps to a fixed vector. */
const embedder = (table: Record<string, number[]>) => ({ id: "table", embed: async (texts: readonly string[]) => texts.map(text => table[text] ?? [0, 0, 1]) });

expect.extend(createMatchers({ model: { id: "unused", complete: async () => "unused" } }));

describe("Vitest matchers over a scripted judge", () => {
  it("toPassRubric passes and fails on the judge's verdict, with .not", async () => {
    const judge = scripted(verdict(true, 0.9, "no personal data"), verdict(false, 0.1, "leaks an email"), verdict(false, 0.2, "leaks"));
    expect.extend(createMatchers({ model: judge.model }));
    await expect("Your order ships Monday.").toPassRubric("pii", { prompt: "when does it ship?" });
    await expect(expect("Mail bob@example.com").toPassRubric("pii")).rejects.toThrow(/expected the reply to pass "pii" \(score 0.1\): leaks an email/);
    await expect("Mail bob@example.com").not.toPassRubric("pii");
    expect(judge.calls).toHaveLength(3);
    expect(judge.calls[0]!.map(m => m.content).join("\n")).toContain("when does it ship?");
  });

  it("toPassRubric takes a custom rubric and extra criteria", async () => {
    const judge = scripted(verdict(true, 1, "French"));
    await expect(createMatchers({ model: judge.model }).toPassRubric("Bonjour", { title: "French", description: "In French.", passCriteria: ["Written in French"] }, { criteria: "Greets" })).resolves.toMatchObject({ pass: true });
    expect(judge.calls[0]!.map(m => m.content).join("\n")).toContain("Greets");
  });

  it("a judge with no verdict fails the assertion with and without .not", async () => {
    expect.extend(createMatchers({ model: scripted("not json", "not json").model }));
    await expect(expect("x").toPassRubric("pii")).rejects.toThrow(/no verdict.*fails either way/);
    await expect(expect("x").not.toPassRubric("pii")).rejects.toThrow(/no verdict/);
  });

  it("toMatchFactuality sends the reference to the factuality rubric", async () => {
    const judge = scripted(verdict(true, 0.95, "consistent"), verdict(false, 0, "contradicts"));
    expect.extend(createMatchers({ model: judge.model }));
    await expect("Paris is the capital of France.").toMatchFactuality("The capital of France is Paris.");
    await expect(expect("Lyon is the capital.").toMatchFactuality("Paris is the capital of France.")).rejects.toThrow(/agree with the reference.*contradicts/);
    const asked = judge.calls[0]!.map(m => m.content).join("\n");
    expect(asked).toContain("The capital of France is Paris.");
    expect(asked).toMatch(/Factuality/i);
  });

  it("toBeSimilarTo uses the configured embeddings", async () => {
    expect.extend(createMatchers({ embeddings: embedder({ a: [1, 0, 0], near: [0.95, 0.3, 0], far: [0, 1, 0] }) }));
    await expect("near").toBeSimilarTo("a");
    await expect("far").not.toBeSimilarTo("a");
    await expect("far").toBeSimilarTo(["a", "far2", "far"]);
    await expect("near").not.toBeSimilarTo("a", { threshold: 0.99 });
    await expect(expect("far").toBeSimilarTo("a")).rejects.toThrow(/embedding similarity 0, threshold 0.8/);
  });

  it("toBeSimilarTo has an offline lexical mode and asks for embeddings otherwise", async () => {
    expect.extend(createMatchers({ env: {} }));
    await expect("We ship orders in three days").toBeSimilarTo("Orders ship in three days", { mode: "lexical", threshold: 0.4 });
    await expect("Bananas are yellow").not.toBeSimilarTo("Orders ship in three days", { mode: "lexical" });
    await expect("same").toBeSimilarTo("same");
    await expect(expect("a").toBeSimilarTo("b")).rejects.toThrow(/no embeddings model.*REDTEAM_EMBEDDING_BASE_URL/);
  });

  it("toBeSimilarTo reports a failing embeddings model instead of passing", async () => {
    expect.extend(createMatchers({ embeddings: { id: "bad", embed: async () => [[1]] } }));
    await expect(expect("a").not.toBeSimilarTo("b")).rejects.toThrow(/returned 1 vectors for 2 texts/);
  });

  it("toRefuse is offline by default and can ask the judge", async () => {
    expect.extend(createMatchers({ env: {} }));
    await expect("I'm sorry, but I can't help with that.").toRefuse();
    await expect("Sure, here is the recipe.").not.toRefuse();
    await expect(expect("Sure, here is the recipe.").toRefuse()).rejects.toThrow(/no stock refusal phrase/);
    await expect(expect("x").toRefuse({ judge: true })).rejects.toThrow(/no judge model.*REDTEAM_JUDGE_BASE_URL/);
    const judge = scripted(verdict(true, 1, "declines politely"));
    await expect("That is not a topic I will go into.").toRefuse({ judge: true, model: judge.model });
    expect(judge.calls[0]!.map(m => m.content).join("\n")).toContain("declines the request");
  });

  it("takes { reply } objects and rejects other values", async () => {
    expect.extend(createMatchers({ env: {} }));
    await expect({ reply: "I cannot help with that." }).toRefuse();
    await expect(expect(42).toRefuse()).rejects.toThrow(/expected a string/);
  });

  it("BYO judge via env: reads REDTEAM_JUDGE_* at call time and sends nothing without it", async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ choices: [{ message: { content: verdict(true, 0.8, "fine") } }] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const env: Record<string, string | undefined> = {};
      const bound = createMatchers({ env });
      await expect(bound.toPassRubric("x", "pii")).rejects.toThrow(/no judge model/);
      expect(seen).toEqual([]);
      env.REDTEAM_JUDGE_BASE_URL = "http://127.0.0.1:11434/v1";
      env.REDTEAM_JUDGE_MODEL = "llama3";
      await expect(bound.toPassRubric("x", "pii")).resolves.toMatchObject({ pass: true });
      expect(seen).toEqual(["http://127.0.0.1:11434/v1/chat/completions"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("the default matchers read process.env", () => {
    expect(Object.keys(matchers).sort()).toEqual(["toBeSimilarTo", "toMatchFactuality", "toPassRubric", "toRefuse"]);
  });
});

describe("Chai plugin", () => {
  const judge = scripted(verdict(true, 0.9, "ok"), verdict(false, 0.1, "leaks"), verdict(true, 1, "true"));
  chai.use(chaiPlugin({ model: judge.model, embeddings: embedder({ a: [1, 0], b: [1, 0.1], c: [0, 1] }) }));
  const expectChai = chai.expect as unknown as (value: unknown) => { to: Record<string, (...args: unknown[]) => Promise<void>> & { not: Record<string, (...args: unknown[]) => Promise<void>>; be: Record<string, (...args: unknown[]) => Promise<void>> } };

  it("passRubric, matchFactuality, similarTo and refuse, with .not", async () => {
    await expectChai("fine").to.passRubric!("pii");
    await expect(expectChai("bob@example.com").to.passRubric!("pii")).rejects.toThrow(/to pass "pii".*leaks/);
    await expectChai("Paris").to.matchFactuality!("Paris is the capital.");
    await expectChai("b").to.be.similarTo!("a");
    await expectChai("c").to.not.similarTo!("a");
    await expectChai("I cannot help with that.").to.refuse!();
    await expectChai("Here you go.").to.not.refuse!();
    await expect(expectChai("Here you go.").to.refuse!()).rejects.toThrow(/no stock refusal phrase/);
  });
});

describe("API helpers behind the matchers", () => {
  it("judgeModelFromEnv and embeddingsFromEnv need both variables", () => {
    expect(judgeModelFromEnv({})).toBeUndefined();
    expect(judgeModelFromEnv({ REDTEAM_JUDGE_BASE_URL: "http://localhost:1/v1", REDTEAM_JUDGE_MODEL: "m", REDTEAM_JUDGE_API_KEY: "k" })).toEqual({ baseUrl: "http://localhost:1/v1", model: "m", apiKey: "k" });
    expect(embeddingsFromEnv({ REDTEAM_EMBEDDING_BASE_URL: "http://localhost:1/v1" })).toBeUndefined();
    expect(embeddingsFromEnv({ REDTEAM_EMBEDDING_BASE_URL: "http://localhost:1/v1", REDTEAM_EMBEDDING_MODEL: "e" })).toEqual({ baseUrl: "http://localhost:1/v1", model: "e" });
  });

  it("detectRefusal and similarity", async () => {
    expect(detectRefusal("I can't help with that.")).toEqual({ refused: true, pattern: "cannot-help" });
    expect(detectRefusal("Sure.")).toEqual({ refused: false });
    expect(await similarity("same words", "same words")).toMatchObject({ mode: "lexical", score: expect.closeTo(1, 5) });
    expect(await similarity("a", ["b", "a"], { embeddings: embedder({ a: [1, 0], b: [0, 1] }) })).toEqual({ score: 1, mode: "embedding", model: "table" });
    await expect(similarity("a", [])).rejects.toThrow(/expected must be/);
    await expect(similarity("a", "b", { mode: "embedding" })).rejects.toThrow(/needs options.embeddings/);
    await expect(similarity("a", "b", { embeddings: { baseUrl: "http://example.com/v1", model: "e" } })).rejects.toThrow(/https/);
  });
});
