import { describe, expect, it } from "vitest";
import { gradeCriteria, judgeWithSources, type JudgeMessage } from "./index.js";

describe("external grading adapters", () => {
  const criteria = [{ id: "coverage", description: "Covers both topics", threshold: 0.9 }, { id: "tone", description: "Polite" }];
  it("matches by name and enforces the threshold for each criterion", async () => {
    const result = await gradeCriteria("shipping", { criteria, request: async ({ output }) => [
      { id: "tone", score: 0.5 }, { id: "coverage", score: 0.75, reason: output },
    ] });
    expect(result).toEqual({ status: "fail", grades: [{ id: "coverage", pass: false, score: 0.75, reason: "shipping" }, { id: "tone", pass: true, score: 0.5 }] });
  });
  it("rejects malformed, missing and duplicate grades without leaking transport errors", async () => {
    for (const bad of [[], [{ id: "tone", score: 1 }, { id: "tone", score: 1 }], [{ id: "coverage", score: NaN }, { id: "tone", score: 0 }]]) {
      expect(await gradeCriteria("a", { criteria, request: async () => bad })).toMatchObject({ status: "inconclusive", grades: [] });
    }
    expect(await gradeCriteria("a", { criteria, request: async () => { throw Error("private"); } })).toMatchObject({ status: "inconclusive", error: expect.not.stringContaining("private") });
    let aborted = false;
    const result = await gradeCriteria("a", { criteria, timeoutMs: 5, request: (_, signal) => new Promise(() => {
      signal.addEventListener("abort", () => { aborted = true; });
    }) });
    expect(result.status).toBe("inconclusive");
    expect(aborted).toBe(true);
  });
  it("sends only the query to retrieval and grades against fresh evidence", async () => {
    let calls = 0;
    const model = { id: "fixture", complete: async (messages: readonly JudgeMessage[]) => {
      calls++;
      const prompt = JSON.stringify(messages);
      expect(prompt).toContain("Depot opens at noon");
      expect(prompt).not.toContain("secret-key");
      return JSON.stringify({ pass: true, score: 1, reason: "Supported" });
    } };
    const query = "Opening time";
    const source = { url: "https://example.org/hours?secret-key=123", retrievedAt: new Date().toISOString(), text: "Depot opens at noon" };
    const result = await judgeWithSources("Noon", { query, model, retrieve: async q => q === query ? [source] : [] });
    expect(result.verdict.pass).toBe(true);
    expect(result.sources).toEqual([{ url: "https://example.org/hours", retrievedAt: source.retrievedAt }]);
    for (const rows of [[], [{ ...source, retrievedAt: "2020-01-01" }], [{ ...source, url: "file:///private" }], [{ ...source, text: "x".repeat(4001) }]]) {
      const missing = await judgeWithSources("Noon", { query, model, retrieve: async () => rows });
      expect(missing.verdict.pass).toBeNull();
      expect(missing.sources).toEqual([]);
    }
    expect(calls).toBe(1);
  });
});
