/**
 * Granted provider transports through pi-ai, against a mocked relay and a global fetch that must never be called.
 * The relay must receive the envelope (provider, model, body) the removed legacy client sent, captured as fixtures
 * below, and failures, cancellation and refusals must map the same way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkbenchProviderBroker } from "../workbench-provider-broker.js";
import { ApiRuntime } from "../api-runtime.js";
import { PiAiRuntime } from "./runtime.js";
import type { GrantedProviderTransport, NativeMessage, NativeRuntime, NativeToolDef, RuntimeConfig } from "../types.js";

type Envelope = { provider: string; model: string; body: string };
const sse = (events: unknown[]): Response =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

const responsesReply = (text: string, terminalType = "response.completed"): Response => {
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return sse([
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: terminalType, response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 12, output_tokens: 5 } } },
  ]);
};
const chatReply = (text: string): Response => json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 5 } });
const messagesReply = (text: string): Response => json({ id: "m1", type: "message", role: "assistant", model: "x", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 5 } });

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const tool: NativeToolDef = { name: "echo", description: "echo", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };
const history: NativeMessage[] = [
  user("go"),
  { role: "assistant", content: [{ type: "text", text: "calling" }, { type: "tool_use", id: "call_9", name: "echo", input: { text: "x" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_9", content: "x-result" }] },
];

interface Grant { name: string; provider: GrantedProviderTransport["provider"]; model: string; reply: (text: string) => Response; wire: "responses" | "messages" | "chat" }
const grants: Grant[] = [
  { name: "chatgpt-codex (Responses)", provider: "chatgpt-codex", model: "gpt-5.5", reply: responsesReply, wire: "responses" },
  { name: "deepseek (Responses)", provider: "deepseek", model: "deepseek-v4", reply: responsesReply, wire: "responses" },
  { name: "anthropic (Messages)", provider: "anthropic", model: "claude-sonnet-4-5", reply: messagesReply, wire: "messages" },
  { name: "kimi (Messages)", provider: "kimi", model: "k3", reply: messagesReply, wire: "messages" },
  { name: "openrouter (chat completions)", provider: "openrouter", model: "z-ai/glm-5.3-flash", reply: chatReply, wire: "chat" },
  { name: "qwen (chat completions)", provider: "qwen", model: "qwen3.7-max", reply: chatReply, wire: "chat" },
];

const impls = { "pi-ai": (c: RuntimeConfig): NativeRuntime => new PiAiRuntime(c) };
type Impl = keyof typeof impls;
const CODEX_ENVELOPE_BODY: Record<number, Record<string, unknown>> = {
  1: { model: "gpt-5.5", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], store: false, instructions: "SYS", reasoning: { effort: "medium", summary: "auto" }, include: ["reasoning.encrypted_content"], stream: true },
  3: {
    model: "gpt-5.5",
    input: [
      { role: "user", content: [{ type: "input_text", text: "go" }] }, { role: "assistant", content: [{ type: "output_text", text: "calling" }] },
      { type: "function_call", call_id: "call_9", name: "echo", arguments: "{\"text\":\"x\"}" }, { type: "function_call_output", call_id: "call_9", output: "x-result" },
    ],
    store: false, instructions: "SYS", reasoning: { effort: "medium", summary: "auto" }, include: ["reasoning.encrypted_content"],
    tools: [{ type: "function", name: "echo", description: "echo", strict: false, parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }],
    tool_choice: "auto", parallel_tool_calls: true, stream: true,
  },
};
const implNames = Object.keys(impls) as Impl[];

let envelopes: Envelope[] = [];
let network: ReturnType<typeof vi.fn>;
const transport = (grant: Grant, reply: (envelope: Envelope, signal?: AbortSignal) => Response | Promise<Response>, models: string[] = [grant.model]): GrantedProviderTransport => ({
  provider: grant.provider, models, identity: `grant-${grant.provider}`,
  request: vi.fn(async (envelope: Envelope, signal?: AbortSignal) => { envelopes.push(envelope); return reply(envelope, signal); }),
});
const config = (grant: Grant, t: GrantedProviderTransport, extra: Partial<RuntimeConfig> = {}): RuntimeConfig =>
  ({ type: "api", timeout: 5_000, provider: grant.provider, model: grant.model, providerTransport: t, ...extra });

const saved = { ...process.env };
beforeEach(() => {
  envelopes = [];
  network = vi.fn(async () => { throw new Error("direct network call"); });
  vi.stubGlobal("fetch", network);
  for (const k of Object.keys(process.env)) if (/^(KIMI|Z_AI|QWEN|OPENCODE|OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|XAI|AZURE|TOGETHER|GMI)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|RUNTIME|REQUIRE|CHATGPT|CODEX|MAX_COMPLETION|WORKBENCH)/.test(k)) delete process.env[k];
  process.env["ZERO_LLM_MAX_RETRIES"] = "1"; process.env["ZERO_LLM_429_MAX_RETRIES"] = "1";
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

it.each(["\n", "\r\n"])("accepts a split Codex done alias with %j line breaks", async lineEnding => {
  const grant = grants[0]!;
  const response = (await responsesReply("Review complete", "response.done").text()).replaceAll("\n", lineEnding);
  const split = response.indexOf("response.done") + 8;
  const t = transport(grant, () => new Response(new ReadableStream({
    start(controller) {
      for (const section of [response.slice(0, split), response.slice(split)]) {
        controller.enqueue(new TextEncoder().encode(section));
      }
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  const onUsage = vi.fn();
  const result = await new PiAiRuntime(config(grant, t)).executeNative("SYS", [user("hi")], [], { onUsage });
  expect(result).toMatchObject({ stopReason: "end_turn", content: [{ type: "text", text: "Review complete" }],
    usage: { inputTokens: 12, outputTokens: 5 } });
  expect(onUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 12, outputTokens: 5 });
  expect(t.request).toHaveBeenCalledOnce();
  expect(network).not.toHaveBeenCalled();
});

it.each([false, true])("keeps validated relay usage for a failed terminal (operator cancelled=%s)", async cancel => {
  const grant = grants[0]!;
  const abort = new AbortController();
  const t = transport(grant, () => sse([{ type: "response.failed", response: {
    status: "failed", error: { code: "rejected", message: "Provider rejected fixture" },
    usage: { input_tokens: 12, output_tokens: 5, input_tokens_details: { cached_tokens: 3 } },
  } }]));
  const onUsage = vi.fn(() => { if (cancel) abort.abort(); });
  const result = await new PiAiRuntime(config(grant, t)).executeNative("SYS", [user("hi")], [], { onUsage }, abort.signal);
  const usage = { inputTokens: 12, outputTokens: 5, cachedInputTokens: 3 };
  expect(result).toMatchObject({ stopReason: "error", usage });
  expect(result.cancelled === true).toBe(cancel);
  expect(onUsage).toHaveBeenCalledExactlyOnceWith(usage);
  expect(t.request).toHaveBeenCalledOnce();
  expect(network).not.toHaveBeenCalled();
});

it("never reissues an acknowledged relay stream with no terminal frame", async () => {
  const grant = grants[0]!;
  const t = transport(grant, () => sse([{ type: "response.created", response: { id: "r1", status: "in_progress" } }]));
  const result = await new PiAiRuntime(config(grant, t)).executeNative("SYS", [user("hi")], []);
  expect(result.stopReason).toBe("error");
  expect(result.error).toContain("Automatic replay is disabled");
  expect(result.usage).toBeUndefined();
  expect(t.request).toHaveBeenCalledOnce();
  expect(network).not.toHaveBeenCalled();
});

it.each([
  { provider: "azure", baseUrl: "https://example.openai.azure.com/openai/v1" },
  { provider: "openai", baseUrl: "https://api.openai.com/v1" },
] as const)("preserves a capped Responses grant through the $provider broker", async ({ provider, baseUrl }) => {
  const model = "fixture-model";
  const upstream = vi.fn<typeof fetch>().mockImplementation(async () => responsesReply("bounded reply"));
  const broker = createWorkbenchProviderBroker({
    provider, models: [model], baseUrl, wireApi: "responses",
    resolveCredentials: async () => ({ accessToken: "host-only-fixture-key" }), fetchImpl: upstream,
  });
  const granted: GrantedProviderTransport = {
    provider, models: [model], identity: "responses-grant", wireApi: "responses", request: broker.request,
  };
  const runtime = new PiAiRuntime({ type: "api", timeout: 5_000, provider, model, providerTransport: granted }, {
    requestOptions: { maxTokens: 72 },
  });
  try {
    const result = await runtime.executeNative("SYS", [user("review the fixture")], []);
    expect(result.content).toEqual([{ type: "text", text: "bounded reply" }]);
    expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });
    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream.mock.calls[0]?.[0]).toBe(baseUrl + "/responses");
    expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body))).toMatchObject({
      max_output_tokens: 72, store: false, stream: true,
    });
    expect(network).not.toHaveBeenCalled();
  } finally {
    await broker.close();
  }
});

/**
 */
const implsFor = (_grant: Grant): Impl[] => implNames;

describe.each(grants)("granted transport: $name", (grant) => {
  describe.each(implsFor(grant))("%s", (impl) => {
    it("sends the request through the relay only, with the granted provider and model, and no direct network call", async () => {
      const t = transport(grant, () => grant.reply("hello"));
      const result = await impls[impl](config(grant, t)).executeNative("SYS", [user("hi")], []);
      expect(result.error).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "hello" }]);
      expect(result.stopReason).toBe("end_turn");
      expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });
      expect(envelopes).toHaveLength(1);
      expect(envelopes[0]).toMatchObject({ provider: grant.provider, model: grant.model });
      expect(Object.keys(envelopes[0]!).sort()).toEqual(["body", "model", "provider"]);
      expect(network).not.toHaveBeenCalled();
      expect(envelopes[0]!.body).not.toMatch(/Bearer|api-key|x-api-key/i);
    });

    it("never replays an unknown outcome, even for an error that looks like a pre-dispatch failure", async () => {
      const t = transport(grant, () => { throw Object.assign(new Error("remote connection failed"), { code: "EAI_AGAIN" }); });
      const result = await impls[impl](config(grant, t)).executeNative("", [user("a")], []);
      expect(result.stopReason).toBe("error");
      expect(result.error).toContain("[EAI_AGAIN]");
      expect(result.error).toContain("Automatic replay is disabled");
      expect(envelopes).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
    });

    it("retries a 503 once and surfaces a 401 without retry", async () => {
      let n = 0;
      const t = transport(grant, () => (n++ === 0 ? json({ error: { message: "unavailable" } }, 503, { "retry-after": "0" }) : grant.reply("after")));
      const ok = await impls[impl](config(grant, t)).executeNative("", [user("a")], []);
      expect(ok.content).toEqual([{ type: "text", text: "after" }]);
      expect(envelopes).toHaveLength(2);
      envelopes = [];
      const denied = transport(grant, () => json({ error: { message: "denied" } }, 401));
      const failed = await impls[impl](config(grant, denied)).executeNative("", [user("a")], []);
      expect(failed.stopReason).toBe("error");
      expect(failed.error).toContain("401");
      expect(envelopes).toHaveLength(1);
    });

    it("an already-aborted signal sends nothing; an abort while the relay is waiting cancels the call", async () => {
      const t = transport(grant, (_e, signal) => new Promise<Response>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })));
      const pre = new AbortController(); pre.abort();
      const cancelled = await impls[impl](config(grant, t)).executeNative("", [user("a")], [], undefined, pre.signal);
      expect(cancelled.cancelled).toBe(true);
      expect(envelopes).toHaveLength(0);
      const live = new AbortController();
      const pending = impls[impl](config(grant, t)).executeNative("", [user("a")], [], undefined, live.signal);
      await vi.waitFor(() => expect(envelopes).toHaveLength(1));
      live.abort();
      const result = await pending;
      expect(result.cancelled).toBe(true);
      expect(envelopes).toHaveLength(1);
    });

    it("refuses a model outside the grant (construction, reconfigure, role pins)", () => {
      const t = transport(grant, () => grant.reply("x"));
      expect(() => impls[impl](config(grant, t, { model: "not-granted" }))).toThrow("Model is outside the explicit provider transport grant");
      expect(() => impls[impl](config(grant, t, { model: undefined }))).toThrow("Model is outside the explicit provider transport grant");
      expect(() => impls[impl](config(grant, t, { agentModels: { scout: "not-granted" } }))).toThrow("Worker model is outside the explicit provider transport grant");
      const rt = impls[impl](config(grant, t)) as PiAiRuntime;
      expect(() => rt.reconfigure({ model: "not-granted" })).toThrow("Selection is outside the explicit provider transport grant");
      expect(() => rt.reconfigure({ provider: "xai" })).toThrow("Selection is outside the explicit provider transport grant");
      expect(rt.resolvedModel()).toBe(grant.model);
    });

    it("identity, providers, models and availability are the grant's; there is nothing to discover or refresh", async () => {
      const t = transport(grant, () => grant.reply("x"), [grant.model, "second"]);
      const rt = impls[impl](config(grant, t)) as PiAiRuntime;
      expect(rt.connectionIdentity()).toBe(`grant-${grant.provider}`);
      expect(rt.accessibleProviders()).toEqual([grant.provider]);
      expect(rt.accessibleModels()).toEqual([grant.model, "second"]);
      expect(await rt.isAvailable()).toBe(true);
      expect(() => rt.exportPrivateWorkerBinding()).toThrow("in-process transport");
      expect(network).not.toHaveBeenCalled();
    });
  });

  it("puts the captured body in the relay envelope", async () => {
    for (const scenario of [{ messages: [user("hi")], tools: [] as NativeToolDef[] }, { messages: history, tools: [tool] }]) {
      envelopes = [];
      const t = transport(grant, () => grant.reply("ok"));
      await new PiAiRuntime(config(grant, t)).executeNative("SYS", scenario.messages, scenario.tools);
      const pi = envelopes[0]!;
      const body = JSON.parse(pi.body) as Record<string, any>;
      // Captured from the legacy client for the Codex grant (every other grant was never reachable through it).
      if (grant.provider === "chatgpt-codex") expect({ ...pi, body }).toEqual({ provider: "chatgpt-codex", model: "gpt-5.5", body: CODEX_ENVELOPE_BODY[scenario.messages.length] });
      // The wire shape, whichever wire the grant speaks (no pi streaming extras, no store/prompt-cache keys).
      expect(body.model).toBe(grant.model);
      if (grant.wire === "responses") expect(body).toMatchObject({ stream: true, input: expect.any(Array) });
      if (grant.wire === "messages") {
        expect(body.max_tokens).toEqual(expect.any(Number));
        // Anthropic proper carries the system prompt as a cacheable block, the Anthropic-compatible hosts as a string.
        expect(typeof body.system === "string" ? body.system : body.system[0].text).toBe("SYS");
      }
      if (grant.wire === "chat") expect(body.messages[0]).toEqual({ role: "system", content: "SYS" });
      if (grant.wire !== "responses") expect(body.stream).toBeUndefined();
      expect(Object.keys(body).filter((k) => ["store", "prompt_cache_key", "stream_options", "metadata"].includes(k) && !(k === "store" && grant.provider === "chatgpt-codex"))).toEqual([]);
    }
  });

  it("forks stay inside the grant", async () => {
    const t = transport(grant, () => grant.reply("x"), [grant.model, "second"]);
    const parent = new PiAiRuntime(config(grant, t, { agentModels: { scout: "second" } }));
    const child = await parent.forkForSubagent(1_000, { role: "scout" });
    expect(child.resolvedModel()).toBe("second");
    const result = await child.executeNative("", [user("a")], []);
    expect(result.error).toBeUndefined();
    expect(envelopes[0]).toMatchObject({ provider: grant.provider, model: "second" });
  });
});

describe("the facade moves a live runtime onto a transport grant in place", () => {
  const grant = grants[0]!;
  const env = { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ANTHROPIC_API_KEY: "sk-ant-0123456789" };
  for (const mode of ["pi-ai", "legacy"] as const) { // `legacy` is a deprecated no-op: both run on pi-ai
    it(`${mode}: useGrantedProviderTransport keeps the object, validates first and then sends through the relay`, async () => {
      const rt = new ApiRuntime({ type: "api", timeout: 5_000, provider: "anthropic", model: "claude-sonnet-4-5", env: { ...env, ZERO_RUNTIME: mode } });
      const t = transport(grant, () => responsesReply("granted"));
      expect(() => rt.useGrantedProviderTransport(t, { model: "not-granted" })).toThrow("Model is outside the explicit provider transport grant");
      expect(rt.resolvedProvider()).toBe("anthropic");
      rt.useGrantedProviderTransport(t, { model: grant.model });
      expect(rt.resolvedProvider()).toBe("chatgpt-codex");
      expect(rt.connectionIdentity()).toBe("grant-chatgpt-codex");
      const result = await rt.executeNative("SYS", [user("hi")], []);
      expect(result.content).toEqual([{ type: "text", text: "granted" }]);
      expect(envelopes).toHaveLength(1);
      expect(network).not.toHaveBeenCalled();
    });
  }

  it("the factory serves a grant with pi-ai and ZERO_RUNTIME=legacy is ignored", () => {
    const t = transport(grant, () => responsesReply("x"));
    expect(new ApiRuntime(config(grant, t)).resolvedProvider()).toBe("chatgpt-codex");
    expect(new ApiRuntime(config(grant, t, { env: { ZERO_RUNTIME: "legacy" } })).resolvedProvider()).toBe("chatgpt-codex");
    // A grant never falls back to a direct client when its selection is invalid: it fails closed.
    expect(() => new ApiRuntime(config(grant, t, { model: "not-granted" }))).toThrow("Model is outside the explicit provider transport grant");
  });

  it("ambient credentials and fallback chains never reach a grant", async () => {
    process.env["ANTHROPIC_API_KEY"] = "sk-ant-ambient-0123456789";
    process.env["ZERO_LLM_FALLBACK"] = "anthropic:claude-sonnet-4-5";
    const t = transport(grant, () => json({ error: { message: "unavailable" } }, 503));
    const result = await new PiAiRuntime(config(grant, t)).executeNative("", [user("a")], []);
    expect(result.stopReason).toBe("error");
    expect(envelopes.every((e) => e.provider === "chatgpt-codex")).toBe(true);
    expect(network).not.toHaveBeenCalled();
  });

  it("a relay is not a credential: the broker cannot be fed from it and the workbench cannot move it", () => {
    const t = transport(grant, () => responsesReply("x"));
    for (const rt of [new PiAiRuntime(config(grant, t))]) {
      expect(() => rt.workbenchCredentialResolver()).toThrow("captured chatgpt-codex account");
      expect(rt.getConfigurationDiagnostics().valid).toBe(true);
    }
  });
});
