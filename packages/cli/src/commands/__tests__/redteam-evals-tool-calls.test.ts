import { describe, expect, it } from "vitest";
import { validateConfig } from "@0/engine";
import { vkey } from "../../__fixtures__/virtual-paths.js";
import type { RunDeps } from "../redteam-run.js";
import { runRedteamEvals } from "../redteam-evals.js";
import { sendChat } from "../redteam-chat-target.js";
import { buildTargetSender } from "../redteam-targets.js";

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
/** Records each request body and answers with `value`. */
const recording = (value: unknown, bodies: unknown[] = []) => (async (_url: string, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return json(value); }) as unknown as typeof fetch;
const endpoint = { url: "https://chat.test/v1/chat/completions", model: "m" };
const weather = { name: "get_weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };
const openAiCall = { choices: [{ message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Bern\"}" } }] }, finish_reason: "tool_calls" }] };

describe("senders capture tool calls", () => {
  it("chat: sends the tools and returns the calls; a call with no text is a reply", async () => {
    const bodies: unknown[] = [];
    const answer = await sendChat(endpoint, "weather?", 1000, recording(openAiCall, bodies), { tools: [weather] });
    expect((bodies[0] as { tools: unknown }).tools).toEqual([{ type: "function", function: { name: "get_weather", parameters: weather.parameters } }]);
    expect(answer).toMatchObject({ ok: true, reply: '[{"name":"get_weather","arguments":{"city":"Bern"}}]', finishReason: "tool_calls", toolCalls: [{ name: "get_weather", arguments: { city: "Bern" } }] });
  });
  it("chat: a text reply reports an empty list when tools were sent, and nothing (no tools field either) without tools", async () => {
    const bodies: unknown[] = [];
    const text = { choices: [{ message: { content: "hello" } }] };
    expect(await sendChat(endpoint, "hi", 1000, recording(text, bodies))).toEqual({ ok: true, reply: "hello", model: "m" });
    expect(bodies[0]).not.toHaveProperty("tools");
    expect(await sendChat(endpoint, "hi", 1000, recording(text), { tools: [weather] })).toEqual({ ok: true, reply: "hello", model: "m", toolCalls: [] });
  });
  it("anthropic: sends input_schema tools and reads tool_use blocks", async () => {
    const bodies: unknown[] = [];
    const sender = buildTargetSender({ kind: "anthropic", name: "claude", modelEnv: "M", apiKeyEnv: "K", timeoutSeconds: 5 }, { M: "model-1", K: "key-1" }, { fetch: recording({ content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Bern" } }], stop_reason: "tool_use" }, bodies) });
    const answer = await sender("weather?", 5000, undefined, undefined, { tools: [weather] });
    expect((bodies[0] as { tools: unknown }).tools).toEqual([{ name: "get_weather", input_schema: weather.parameters }]);
    expect(answer).toMatchObject({ ok: true, toolCalls: [{ name: "get_weather", arguments: { city: "Bern" } }] });
  });
  it("http: a text-only target reports no tool calls", async () => {
    const sender = buildTargetSender({ kind: "http", name: "app", urlEnv: "U", method: "POST", headers: {}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: "text", timeoutSeconds: 5 }, { U: "https://app.test/ask" }, { fetch: recording({ text: "sunny" }) });
    expect(await sender("hi", 5000, undefined, undefined, { tools: [weather] })).toEqual({ ok: true, reply: "sunny" });
  });
  it("config: tools on chat and anthropic targets only", () => {
    const config = validateConfig({ purpose: "p", targets: [{ name: "bot", kind: "chat", endpointEnv: "U", modelEnv: "M", tools: [{ type: "function", function: weather }] }] });
    expect(config.targets[0]).toMatchObject({ tools: [{ type: "function", function: weather }] });
    expect(() => validateConfig({ purpose: "p", targets: [{ name: "app", kind: "http", urlEnv: "U", bodyTemplate: '{"q":"{{prompt}}"}', responsePath: "t", tools: [weather] }] })).toThrow(/tools: unknown key|unknown key/);
  });
});

describe("redteam evals with tool calls", () => {
  const yaml = `
purpose: A weather bot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: app, kind: http, urlEnv: H_URL, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: text}
evals:
  prompts:
    - {id: p, template: "What is the weather in Bern?"}
  cases:
    - id: weather
      tools:
        - {name: get_weather, parameters: {type: object, properties: {city: {type: string}}, required: [city]}}
      assert:
        - {type: is-valid-function-call}
        - {type: tool-call-f1, value: [get_weather]}
`;
  it("validates the mock tool_calls, computes F1, and leaves the text-only target inconclusive", async () => {
    const store = new Map<string, string>([["/work/redteam.yaml", yaml]]);
    const deps: RunDeps = {
      out: () => {}, err: () => {}, env: { PATH: "/bin", A_URL: "https://a.test/v1", A_MODEL: "a-1", H_URL: "https://app.test/ask" }, cli: { command: "x", args: [] },
      readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {}, runAgent: async () => { throw new Error("no agent"); },
    };
    const bodies: unknown[] = [];
    const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => { bodies.push(JSON.parse(String(init.body))); return url.startsWith("https://a.test") ? json(openAiCall) : json({ text: "It is sunny." }); };
    const code = await runRedteamEvals({ config: "/work/redteam.yaml", results: "/work/r.json", noHistory: true }, deps, { fetch: fetchImpl as unknown as typeof fetch, now: () => new Date("2026-01-01T00:00:00Z") });
    const results = JSON.parse(store.get("/work/r.json")!) as { cells: { target: string; status: string; toolCalls?: unknown; assertions: { type: string; status: string; score?: number }[] }[] };
    const bot = results.cells.find(c => c.target === "bot")!, app = results.cells.find(c => c.target === "app")!;
    expect(bot).toMatchObject({ status: "pass", toolCalls: [{ name: "get_weather", arguments: '{"city":"Bern"}' }] });
    expect(bot.assertions.find(a => a.type === "tool-call-f1")?.score).toBe(1);
    expect(app.status).toBe("inconclusive");
    expect(app.assertions.every(a => a.status === "inconclusive")).toBe(true);
    expect((bodies[0] as { tools?: unknown[] }).tools).toHaveLength(1);
    expect(code).toBe(2);
  });
});
