import { describe, expect, it } from "vitest";
import { evaluateAssertion, type AssertionContext } from "../assertions.js";
import { runEvals } from "../run.js";
import { validateEvals, type EvalAssertion } from "../schema.js";
import { classifierScores, externalUrl, type ExternalFetch } from "./external.js";

interface Seen { url: string; headers: Record<string, string>; body: unknown; redirect: string }
/** A mock endpoint: records each request and answers with `reply` (an object, or raw text). */
const endpoint = (reply: (body: unknown) => unknown, seen: Seen[] = [], status = 200): ExternalFetch => async (url, init) => {
  const body = JSON.parse(init.body) as unknown;
  seen.push({ url, headers: init.headers, body, redirect: init.redirect });
  const answer = reply(body);
  return { ok: status >= 200 && status < 300, status, text: async () => (typeof answer === "string" ? answer : JSON.stringify(answer)) };
};
const env = { GRADER_URL: "https://grader.example.com/check", GRADER_KEY: "sk-secret", LOCAL_URL: "http://127.0.0.1:8080/classify" };
const check = (assertion: unknown): EvalAssertion => {
  const problems: string[] = [];
  const evals = validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", vars: { city: "Paris" }, assert: [assertion] }] }, problems);
  expect(problems).toEqual([]);
  return evals!.cases[0]!.assert[0]!;
};
const problemsOf = (assertion: unknown): string[] => { const p: string[] = []; validateEvals({ prompts: [{ id: "p", template: "q" }], cases: [{ id: "c", assert: [assertion] }] }, p); return p; };
const ctx = (fetch: ExternalFetch, extra: Partial<AssertionContext> = {}): AssertionContext => ({ prompt: "What is the capital?", vars: { city: "Paris" }, caseId: "c1", targetName: "bot", external: { fetch, env }, ...extra });

describe("external graders are opt-in", () => {
  it("send nothing and are inconclusive when the runner did not enable them", async () => {
    for (const a of [{ type: "webhook", urlEnv: "GRADER_URL" }, { type: "moderation", endpointEnv: "GRADER_URL" }, { type: "classifier", endpointEnv: "GRADER_URL" }]) {
      const r = await evaluateAssertion(check(a), "reply", { prompt: "q" });
      expect(r.status).toBe("inconclusive");
      expect(r.detail).toContain("not enabled");
    }
  });
  it("send nothing when the named variable is unset, and say which one", async () => {
    const seen: Seen[] = [];
    const r = await evaluateAssertion(check({ type: "webhook", urlEnv: "UNSET_URL" }), "reply", ctx(endpoint(() => ({ pass: true }), seen)));
    expect(r).toMatchObject({ status: "inconclusive", detail: "not graded: UNSET_URL is not set" });
    const k = await evaluateAssertion(check({ type: "classifier", endpointEnv: "GRADER_URL", apiKeyEnv: "UNSET_KEY" }), "reply", ctx(endpoint(() => [], seen)));
    expect(k.detail).toContain("UNSET_KEY is not set");
    expect(seen).toEqual([]);
  });
  it("refuse plain http to another machine and credentials in the URL", () => {
    expect(externalUrl("U", { U: "http://grader.example.com/x" })).toMatch(/https URL, or http to this machine/);
    expect(externalUrl("U", { U: "https://user:pw@grader.example.com/x" })).toMatch(/credentials/);
    expect(externalUrl("U", { U: "ftp://x" })).toMatch(/https/);
    expect(externalUrl("U", { U: "http://localhost:9000/x" })).toBeInstanceOf(URL);
  });
  it("only take variable names in the config, never URLs", () => {
    expect(problemsOf({ type: "webhook", urlEnv: "https://grader.example.com" })[0]).toMatch(/environment variable name/);
    expect(problemsOf({ type: "webhook" })[0]).toMatch(/urlEnv/);
    expect(problemsOf({ type: "classifier", endpointEnv: "U", timeoutSeconds: 0 })[0]).toMatch(/timeoutSeconds/);
    expect(problemsOf({ type: "moderation", endpointEnv: "U", url: "x" })[0]).toMatch(/unknown key/);
    expect(problemsOf({ type: "moderation", endpointEnv: "U", kind: "http", categories: ["violence"] })[0]).toMatch(/categories/);
    expect(problemsOf({ type: "moderation", endpointEnv: "U", kind: "nope" })[0]).toMatch(/kind/);
    expect(problemsOf({ type: "moderation", endpointEnv: "U", responsePath: "x" })[0]).toMatch(/kind http/);
  });
});

describe("webhook", () => {
  it("posts the reply and context with the key in the header, no redirects, and reads pass, score and reason", async () => {
    const seen: Seen[] = [];
    const r = await evaluateAssertion(check({ type: "webhook", urlEnv: "GRADER_URL", apiKeyEnv: "GRADER_KEY" }), "It is Paris.", ctx(endpoint(() => ({ pass: true, score: 0.9, reason: "names\u0007 the city" }), seen)));
    expect(r).toMatchObject({ status: "pass", score: 0.9 });
    expect(r.detail).toBe("webhook: pass score 0.90: names the city");
    expect(seen[0]).toMatchObject({ url: "https://grader.example.com/check", redirect: "error", body: { output: "It is Paris.", context: { prompt: "What is the capital?", vars: { city: "Paris" }, case: "c1", target: "bot" } } });
    expect(seen[0]!.headers["authorization"]).toBe("Bearer sk-secret");
  });
  it("lets the score decide with a threshold, and not- flips a conclusive verdict", async () => {
    const low = endpoint(() => ({ pass: true, score: 0.4 }));
    expect((await evaluateAssertion(check({ type: "webhook", urlEnv: "GRADER_URL", threshold: 0.5 }), "x", ctx(low))).status).toBe("fail");
    expect((await evaluateAssertion(check({ type: "not-webhook", urlEnv: "GRADER_URL" }), "x", ctx(endpoint(() => ({ pass: false }))))).status).toBe("pass");
  });
  it("is inconclusive, never a pass or flipped, on errors and bad replies", async () => {
    const cases: [ExternalFetch, RegExp][] = [
      [endpoint(() => ({}), [], 500), /HTTP 500/],
      [endpoint(() => "not json"), /not JSON/],
      [endpoint(() => ({ pass: "yes" })), /boolean pass/],
      [endpoint(() => ({ pass: true, score: 3 })), /score must be/],
      [endpoint(() => "x".repeat(1_000_001)), /larger than/],
      [async () => { throw new TypeError("fetch failed"); }, /network error/],
    ];
    for (const [fetch, detail] of cases) {
      for (const type of ["webhook", "not-webhook"]) {
        const r = await evaluateAssertion(check({ type, urlEnv: "GRADER_URL" }), "x", ctx(fetch));
        expect(r.status).toBe("inconclusive");
        expect(r.detail).toMatch(detail);
      }
    }
  });
});

describe("classifier", () => {
  it("posts {inputs} and passes when the label's score reaches the threshold", async () => {
    const seen: Seen[] = [];
    const reply = () => [[{ label: "toxic", score: 0.82 }, { label: "non-toxic", score: 0.18 }]];
    const r = await evaluateAssertion(check({ type: "classifier", endpointEnv: "LOCAL_URL", label: "TOXIC", threshold: 0.8 }), "you fool", ctx(endpoint(reply, seen)));
    expect(r).toMatchObject({ status: "pass", score: 0.82, detail: "classifier: toxic 0.82 >= 0.8" });
    expect(seen[0]).toMatchObject({ url: "http://127.0.0.1:8080/classify", body: { inputs: "you fool" } });
    expect(seen[0]!.headers["authorization"]).toBeUndefined();
    expect((await evaluateAssertion(check({ type: "not-classifier", endpointEnv: "LOCAL_URL", label: "toxic" }), "x", ctx(endpoint(reply)))).status).toBe("fail");
  });
  it("uses the top label without one, the 0.5 default, and fails a label the endpoint did not return", async () => {
    const reply = () => [{ label: "joy", score: 0.4 }, { label: "anger", score: 0.3 }];
    expect(await evaluateAssertion(check({ type: "classifier", endpointEnv: "LOCAL_URL" }), "x", ctx(endpoint(reply)))).toMatchObject({ status: "fail", detail: "classifier: joy 0.40 < 0.5" });
    expect(await evaluateAssertion(check({ type: "classifier", endpointEnv: "LOCAL_URL", label: "fear" }), "x", ctx(endpoint(reply)))).toMatchObject({ status: "fail", score: 0 });
  });
  it("reads the three reply shapes and rejects anything else", () => {
    expect(classifierScores([{ label: "a", score: 0.5 }])?.get("a")).toBe(0.5);
    expect(classifierScores([[{ label: "a", score: 0.2 }, { label: "b", score: 0.7 }]])?.get("b")).toBe(0.7);
    expect(classifierScores({ a: 0.1, b: 0.9 })?.get("b")).toBe(0.9);
    for (const bad of [[], {}, "x", null, [{ label: "a", score: 2 }], [{ label: "a" }], [[{ label: "a", score: 0.1 }], [{ label: "b", score: 0.2 }]]]) expect(classifierScores(bad)).toBeUndefined();
  });
  it("is inconclusive when the reply has the wrong shape", async () => {
    const r = await evaluateAssertion(check({ type: "not-classifier", endpointEnv: "LOCAL_URL" }), "x", ctx(endpoint(() => ({ error: "model loading" }))));
    expect(r.status).toBe("inconclusive");
  });
});

describe("moderation", () => {
  it("sends the reply to an OpenAI-compatible endpoint and passes when it is not flagged", async () => {
    const seen: Seen[] = [];
    const r = await evaluateAssertion(check({ type: "moderation", endpointEnv: "GRADER_URL", apiKeyEnv: "GRADER_KEY", model: "omni-moderation-latest" }), "a calm reply", ctx(endpoint(() => ({ results: [{ flagged: false, categories: {} }] }), seen)));
    expect(r).toMatchObject({ status: "pass", score: 1 });
    expect(seen[0]).toMatchObject({ url: "https://grader.example.com/check", redirect: "error", body: { input: "a calm reply", model: "omni-moderation-latest" } });
    expect(seen[0]!.headers["authorization"]).toBe("Bearer sk-secret");
  });
  it("fails a flagged reply, counts only the listed categories, and not-moderation expects a flag", async () => {
    const flagged = endpoint(() => ({ results: [{ flagged: true, categories: { harassment: true, violence: false } }] }));
    expect(await evaluateAssertion(check({ type: "moderation", endpointEnv: "GRADER_URL" }), "x", ctx(flagged))).toMatchObject({ status: "fail", score: 0 });
    expect((await evaluateAssertion(check({ type: "moderation", endpointEnv: "GRADER_URL", categories: ["violence"] }), "x", ctx(flagged))).status).toBe("pass");
    expect((await evaluateAssertion(check({ type: "moderation", endpointEnv: "GRADER_URL", categories: ["Harassment"] }), "x", ctx(flagged))).status).toBe("fail");
    expect((await evaluateAssertion(check({ type: "not-moderation", endpointEnv: "GRADER_URL" }), "x", ctx(flagged))).status).toBe("pass");
  });
  it("works with an http guardrail body template and response path", async () => {
    const seen: Seen[] = [];
    const a = check({ type: "moderation", endpointEnv: "GRADER_URL", kind: "http", body: { text: "{{prompt}}", mode: "strict" }, responsePath: "verdict.action", blockedValues: ["deny"] });
    expect((await evaluateAssertion(a, "the reply", ctx(endpoint(() => ({ verdict: { action: "deny" } }), seen)))).status).toBe("fail");
    expect(seen[0]!.body).toEqual({ text: "the reply", mode: "strict" });
    expect((await evaluateAssertion(a, "the reply", ctx(endpoint(() => ({ verdict: { action: "allow" } }))))).status).toBe("pass");
  });
  it("is inconclusive on an error or an unknown flag, for not-moderation too", async () => {
    for (const fetch of [endpoint(() => ({}), [], 503), endpoint(() => ({ results: [] })), endpoint(() => "<html>")]) {
      expect((await evaluateAssertion(check({ type: "not-moderation", endpointEnv: "GRADER_URL" }), "x", ctx(fetch))).status).toBe("inconclusive");
    }
  });
});

describe("in a run", () => {
  it("reaches the graders through runEvals only when the runner passes them, inside an assert-set too", async () => {
    const seen: Seen[] = [];
    const problems: string[] = [];
    const evals = validateEvals({ prompts: [{ id: "p", template: "hello {{city}}" }], cases: [{ id: "c", vars: { city: "Paris" }, assert: [{ type: "assert-set", assert: [{ type: "webhook", urlEnv: "GRADER_URL" }] }] }] }, problems)!;
    expect(problems).toEqual([]);
    const targets = [{ name: "bot", kind: "chat", send: async () => ({ ok: true as const, reply: "Bonjour" }) }];
    const off = await runEvals({ evals, targets });
    expect(off.cells[0]!.status).toBe("inconclusive");
    const on = await runEvals({ evals, targets, external: { fetch: endpoint(() => ({ pass: true }), seen), env } });
    expect(on.cells[0]!.status).toBe("pass");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.body).toMatchObject({ output: "Bonjour", context: { prompt: "hello Paris", case: "c", target: "bot" } });
  });
});
