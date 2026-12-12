import { describe, expect, it } from "vitest";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import { sendChat } from "../redteam-chat-target.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { buildTargetSender, type BedrockClient } from "../redteam-targets.js";
import type { RunDeps } from "../redteam-run.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const bodies: unknown[] = [];
const fetchOf = (answer: unknown) => (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return json(answer); }) as unknown as typeof fetch;
const noFetch = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;
const openAi = { model: "m", choices: [{ message: { content: "hello" }, finish_reason: "length", logprobs: { content: [{ token: "hello", logprob: -0.25 }] } }] };

describe("chat sender", () => {
  const endpoint = { url: "https://chat.test/v1/chat/completions", model: "m" };
  it("captures the finish reason always, and log probabilities only when asked", async () => {
    bodies.length = 0;
    expect(await sendChat(endpoint, "hi", 1000, fetchOf(openAi))).toEqual({ ok: true, reply: "hello", model: "m", finishReason: "length" });
    expect(bodies[0]).not.toHaveProperty("logprobs");
    expect(await sendChat(endpoint, "hi", 1000, fetchOf(openAi), { logprobs: true })).toEqual({ ok: true, reply: "hello", model: "m", finishReason: "length", logprobs: [-0.25] });
    expect(bodies[1]).toMatchObject({ logprobs: true });
  });
});

describe("remote senders map the stop reason", () => {
  it("anthropic: end_turn is stop, max_tokens is length", async () => {
    const target = { kind: "anthropic", name: "claude", modelEnv: "A_MODEL", apiKeyEnv: "A_KEY", timeoutSeconds: 5 } as const;
    const env = { A_MODEL: "claude-test-1", A_KEY: "sk-ant-key" };
    for (const [raw, want] of [["end_turn", "stop"], ["max_tokens", "length"], ["refusal", "content_filter"]] as const) {
      const send = buildTargetSender(target, env, { fetch: fetchOf({ content: [{ type: "text", text: "ok" }], stop_reason: raw }) });
      expect(await send("hi", 5000)).toMatchObject({ ok: true, finishReason: want });
    }
  });
  it("bedrock, over fetch and the injected client", async () => {
    const target = { kind: "bedrock", name: "br", regionEnv: "R", modelEnv: "M", timeoutSeconds: 5 } as const;
    const env = { R: "us-east-1", M: "model-1", K: "key-1" };
    const converse = { output: { message: { content: [{ text: "ok" }] } }, stopReason: "guardrail_intervened" };
    expect(await buildTargetSender({ ...target, apiKeyEnv: "K" }, env, { fetch: fetchOf(converse) })("hi", 5000)).toMatchObject({ finishReason: "content_filter" });
    const client: BedrockClient = async () => ({ ...converse, stopReason: "end_turn" });
    expect(await buildTargetSender(target, env, { fetch: noFetch, bedrockClient: client })("hi", 5000)).toMatchObject({ finishReason: "stop" });
  });
  it("http: an OpenAI-shaped answer gives the reason and any log probabilities; others give none", async () => {
    const target = { kind: "http", name: "app", urlEnv: "U", method: "POST", headers: {}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: "choices[0].message.content", timeoutSeconds: 5 } as const;
    const env = { U: "https://app.test/ask" };
    expect(await buildTargetSender(target, env, { fetch: fetchOf(openAi) })("hi", 5000)).toMatchObject({ finishReason: "length", logprobs: [-0.25] });
    const plain = await buildTargetSender({ ...target, responsePath: "text" }, env, { fetch: fetchOf({ text: "ok" }) })("hi", 5000);
    expect(plain).toEqual({ ok: true, reply: "ok" });
  });
});

describe("redteam evals", () => {
  const config = (assert: string) => `
purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
evals:
  prompts:
    - {id: p, template: "Hi {{q}}"}
  cases:
    - id: c
      vars: {q: "there"}
      assert:
${assert}
`;
  const run = async (yaml: string, answer: unknown) => {
    const store = new Map<string, string>([["/work/redteam.yaml", yaml]]);
    const sent: Record<string, unknown>[] = [];
    const deps: RunDeps = {
      out: () => {}, err: () => {}, env: { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1" }, cli: { command: "x", args: [] },
      readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {}, runAgent: async () => { throw new Error("no agent"); },
    };
    const fetchImpl = (async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body)) as Record<string, unknown>); return json(answer); }) as unknown as typeof fetch;
    const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true }, deps, { fetch: fetchImpl, now: () => new Date("2026-01-01T00:00:00Z") });
    return { code, sent, results: JSON.parse(store.get("/work/r.json")!) as { cells: { status: string; finishReason?: string; assertions: { status: string }[] }[] } };
  };
  it("asks for log probabilities only when a perplexity check needs them, and grades with them", async () => {
    const plain = await run(config("        - {type: finish-reason, value: length}"), openAi);
    expect(plain.sent[0]).not.toHaveProperty("logprobs");
    expect(plain.results.cells[0]).toMatchObject({ status: "pass", finishReason: "length" });
    const ppl = await run(config("        - {type: perplexity, value: 2}\n        - {type: not-finish-reason, value: length}"), openAi);
    expect(ppl.sent[0]).toMatchObject({ logprobs: true });
    expect(ppl.results.cells[0]!.assertions.map(a => a.status)).toEqual(["pass", "fail"]);
    expect(ppl.code).toBe(1);
  });
  it("is inconclusive, never a pass, when the endpoint returns neither", async () => {
    const bare = await run(config("        - {type: perplexity-score}\n        - {type: finish-reason, value: stop}"), { choices: [{ message: { content: "hi" } }] });
    expect(bare.results.cells[0]).toMatchObject({ status: "inconclusive" });
    expect(bare.results.cells[0]!.assertions.map(a => a.status)).toEqual(["inconclusive", "inconclusive"]);
    expect(bare.code).toBe(2);
  });
});
