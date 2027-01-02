/**
 * Azure OpenAI (key and Entra), ChatGPT Codex and the ChatGPT plan through pi-ai, against a mocked fetch (no network,
 * no credentials). Each scenario asserts the request on the wire (URL, auth headers, body), pinned to the fixtures
 * captured from the removed legacy client, and the result mapped from the reply.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diag } from "../../diagnostics/channel.js";
import { __resetChatGptCodexAuthStateForTests } from "../providers/codex-auth.js";
import { PiAiRuntime } from "./runtime.js";
import { createWorkbenchProviderBroker } from "../workbench-provider-broker.js";
import { ApiRuntime } from "../api-runtime.js";
import { resolvePiRoute } from "./route.js";
import { formatProviderResponsesBody } from "./provider-routes.js";
import { LEGACY_CODEX_BODY, LEGACY_PLAN_BODY, LEGACY_WIRE } from "./provider-route-fixtures.js";
import type { SiwcConnection } from "../siwc-connection.js";
import type { NativeMessage, NativeRuntime, NativeToolDef, RuntimeConfig } from "../types.js";

interface Call { url: string; method: string; headers: Headers; body: Record<string, any> | undefined }
type Reply = (call: Call) => Response | Promise<Response>;

const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
const sse = (events: unknown[]): Response =>
  new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

const IMDS = "http://169.254.169.254/metadata/identity/oauth2/token";
const REFRESH = "https://auth.openai.com/oauth/token";
const isCredentialCall = (c: Call): boolean => c.url.startsWith(IMDS) || c.url === REFRESH;

let calls: Call[] = [];
let credentialReplies: Reply[] = [];
let catalog = ["gpt-5.5", "gpt-5.6-luna"];
const inference = (): Call[] => calls.filter((c) => c.method === "POST" && !isCredentialCall(c));
function installFetch(replies: Reply[]): void {
  calls = [];
  let i = 0;
  let c = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input instanceof Request ? input.url : input), method: (init?.method ?? "GET").toUpperCase(),
      headers: new Headers(init?.headers as HeadersInit), body: typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    if (call.method === "GET" && call.url === "https://api.openai.com/v1/models") return json({ models: catalog.map((slug) => ({ slug, display_name: slug, visibility: "list" })) });
    if (isCredentialCall(call)) return credentialReplies[Math.min(c++, credentialReplies.length - 1)]!(call);
    return replies[Math.min(i++, replies.length - 1)]!(call);
  }));
}

const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const tool: NativeToolDef = { name: "echo", description: "echo", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };
const history: NativeMessage[] = [
  user("go"),
  { role: "assistant", content: [{ type: "text", text: "calling" }, { type: "tool_use", id: "call_9", name: "echo", input: { text: "x" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "call_9", content: "x-result" }] },
];

const jwt = (claims: Record<string, unknown>): string => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const future = (): number => Math.floor(Date.now() / 1000) + 3600;
const siwc = (overrides: Partial<SiwcConnection> = {}): SiwcConnection => ({
  accountId: "acct_1", clientId: "client_1", hostId: "host_1",
  resolveCredentials: async () => ({ accessToken: "siwc-token", scopes: ["resource.invoke", "chatgpt.tokens.use.direct"] }), ...overrides,
});

const AZURE_BASE = "https://res.openai.azure.com/openai/v1";
const home = mkdtempSync(join(tmpdir(), "provider-routes-"));
const quiet = { HOME: home, ZERO_CODEX_AUTH_JSON_PATH: join(home, "auth.json"), ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1", ZERO_LLM_429_MAX_RETRIES: "1" };

interface Route {
  name: string; wire: "responses" | "chat"; label: string; url: string;
  config: (extra?: Partial<RuntimeConfig>, env?: Record<string, string>) => RuntimeConfig;
  /** Header name -> expected value (null: must be absent). */
  headers: Record<string, string | RegExp | null>;
}
const azureEnv = (wire: string, extra: Record<string, string> = {}): Record<string, string> => ({ ...quiet, AZURE_OPENAI_API_KEY: "az-key", AZURE_OPENAI_BASE_URL: AZURE_BASE, AZURE_OPENAI_WIRE_API: wire, ...extra });
const codexEnv = (): Record<string, string> => ({ ...quiet, ZERO_CHATGPT_ACCESS_TOKEN: jwt({ exp: future(), chatgpt_account_id: "acct_codex" }) });
const entraEnv = (wire: string, extra: Record<string, string> = {}): Record<string, string> => ({ ...quiet, AZURE_OPENAI_AUTH: "entra", AZURE_OPENAI_BASE_URL: AZURE_BASE, AZURE_OPENAI_WIRE_API: wire, ...extra });

const routes: Route[] = [
  { name: "azure key, responses", wire: "responses", label: "Azure OpenAI", url: `${AZURE_BASE}/responses`,
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "azure", model: "dep-1", env: { ...azureEnv("responses"), ...env }, ...extra }),
    headers: { "api-key": "az-key", authorization: null, "content-type": "application/json" } },
  { name: "azure key, chat completions", wire: "chat", label: "Azure OpenAI", url: `${AZURE_BASE}/chat/completions`,
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "azure", model: "dep-1", env: { ...azureEnv("chat_completions"), ...env }, ...extra }),
    headers: { "api-key": "az-key", authorization: null, "content-type": "application/json" } },
  { name: "azure entra, responses", wire: "responses", label: "Azure OpenAI", url: `${AZURE_BASE}/responses`,
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "azure", model: "dep-1", env: { ...entraEnv("responses"), ...env }, ...extra }),
    headers: { authorization: "Bearer entra-token-1", "api-key": null, "content-type": "application/json" } },
  { name: "azure entra, chat completions", wire: "chat", label: "Azure OpenAI", url: `${AZURE_BASE}/chat/completions`,
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "azure", model: "dep-1", env: { ...entraEnv("chat_completions"), ...env }, ...extra }),
    headers: { authorization: "Bearer entra-token-1", "api-key": null } },
  { name: "chatgpt-codex", wire: "responses", label: "ChatGPT (Codex backend)", url: "https://chatgpt.com/backend-api/codex/responses",
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "chatgpt-codex", model: "gpt-5.5", env: { ...codexEnv(), ...env }, ...extra }),
    headers: {
      authorization: /^Bearer h\./, "chatgpt-account-id": "acct_codex", accept: "text/event-stream", "openai-beta": "responses=experimental",
      originator: "0", "x-codex-routing-hint": "model=gpt-5.5", "content-type": "application/json",
    } },
  { name: "chatgpt-plan (SIWC)", wire: "responses", label: "ChatGPT plan", url: "https://api.openai.com/v1/responses",
    config: (extra, env) => ({ type: "api", timeout: 5_000, provider: "chatgpt-plan", model: "gpt-5.5", siwcConnection: siwc(), env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ...env }, ...extra }),
    headers: { authorization: "Bearer siwc-token", "content-type": "application/json", "chatgpt-account-id": null, "api-key": null } },
];

const entraReply: Reply = () => json({ access_token: "entra-token-1", expires_in: 3599 });
const textReply = (text: string, usage?: { in: number; out: number; cached?: number }) => (route: Route): Reply => {
  const u = usage ?? { in: 12, out: 5 };
  if (route.wire === "chat") return () => json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: u.in, completion_tokens: u.out, ...(u.cached ? { prompt_tokens_details: { cached_tokens: u.cached } } : {}) } });
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return () => sse([
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: u.in, output_tokens: u.out, ...(u.cached ? { input_tokens_details: { cached_tokens: u.cached } } : {}) } } },
  ]);
};
const toolReply = (route: Route, namespace?: string): Reply => {
  if (route.wire === "chat") return () => json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "echo", arguments: "{\"text\":\"x\"}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  return () => {
    const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "echo", arguments: "{\"text\":\"x\"}", status: "completed", ...(namespace ? { namespace } : {}) };
    return sse([
      { type: "response.created", response: { id: "r1", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 0, item_id: "fc_1", delta: call.arguments },
      { type: "response.output_item.done", output_index: 0, item: call },
      { type: "response.completed", response: { id: "r1", status: "completed", output: [call], usage: { input_tokens: 3, output_tokens: 2 } } },
    ]);
  };
};

const impls = { "pi-ai": (c: RuntimeConfig): NativeRuntime => new PiAiRuntime(c) };
type Impl = keyof typeof impls;
const implNames = Object.keys(impls) as Impl[];
const saved = { ...process.env };
beforeEach(() => {
  __resetChatGptCodexAuthStateForTests();
  credentialReplies = [entraReply];
  catalog = ["gpt-5.5", "gpt-5.6-luna"];
  for (const k of Object.keys(process.env)) if (/^(KIMI|Z_AI|QWEN|OPENCODE|OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|XAI|AZURE|TOGETHER|GMI|AIAPI_NETWORK|VOIGHT|IDENTITY)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|RUNTIME|REQUIRE|CHATGPT|CODEX|MAX_COMPLETION)/.test(k)) delete process.env[k];
});
afterEach(() => { vi.unstubAllGlobals(); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });

const isNamespaced = (r: Route): boolean => r.name.startsWith("chatgpt-plan");

describe.each(routes)("$name", (route) => {
  it("is served by pi-ai (resolvePiRoute accepts it)", () => {
    const cfg = route.config();
    const resolved = resolvePiRoute(cfg, { ...process.env, ...cfg.env } as NodeJS.ProcessEnv);
    expect(resolved).toMatchObject({ model: cfg.model, label: route.label, api: route.wire === "chat" ? "openai-completions" : "openai-responses" });
  });

  describe.each(implNames)("%s", (impl) => {
    it("posts to the documented URL with the documented headers", async () => {
      installFetch([textReply("hello")(route)]);
      const result = await impls[impl](route.config()).executeNative("SYS", [user("hi")], []);
      expect(result.error).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "hello" }]);
      expect(result.stopReason).toBe("end_turn");
      expect(inference()).toHaveLength(1);
      const post = inference()[0]!;
      expect(post.url).toBe(route.url);
      for (const [name, value] of Object.entries(route.headers)) {
        if (value === null) expect(post.headers.has(name), name).toBe(false);
        else if (value instanceof RegExp) expect(post.headers.get(name), name).toMatch(value);
        else expect(post.headers.get(name), name).toBe(value);
      }
    });

    it("maps usage including cache reads to total prompt tokens", async () => {
      installFetch([textReply("hello", { in: 100, out: 7, cached: 40 })(route)]);
      const result = await impls[impl](route.config()).executeNative("SYS", [user("hi")], []);
      expect(result.usage).toMatchObject({ inputTokens: 100, outputTokens: 7, cachedInputTokens: 40 });
    });

    it("round-trips a tool call and replays the history", async () => {
      installFetch([toolReply(route, isNamespaced(route) ? "zero" : undefined), textReply("done")(route)]);
      const rt = impls[impl](route.config());
      const first = await rt.executeNative("SYS", [user("go")], [tool]);
      expect(first.stopReason).toBe("tool_use");
      expect(first.content.find((b) => b.type === "tool_use")).toMatchObject({ name: "echo", input: { text: "x" } });
      const second = await rt.executeNative("SYS", history, [tool]);
      expect(second.stopReason).toBe("end_turn");
      const sent = JSON.stringify(inference()[1]!.body);
      expect(sent).toContain("x-result");
      expect(sent).toContain("call_9");
    });

    it("401 is a labelled error and is not retried", async () => {
      installFetch([() => json({ error: { message: "bad key az-key" } }, 401)]);
      const result = await impls[impl](route.config()).executeNative("", [user("a")], []);
      expect(result.stopReason).toBe("error");
      expect(result.error).toContain("401");
      expect(result.error).toContain(route.label);
      expect(inference()).toHaveLength(1);
    });

    it("retries a 503 once and then succeeds", async () => {
      installFetch([() => json({ error: { message: "unavailable" } }, 503, { "retry-after": "0" }), textReply("after")(route)]);
      const result = await impls[impl](route.config()).executeNative("", [user("a")], []);
      expect(result.content).toEqual([{ type: "text", text: "after" }]);
      expect(inference()).toHaveLength(2);
    });

    it("an already-aborted signal sends nothing, not even a credential request", async () => {
      installFetch([textReply("x")(route)]);
      const controller = new AbortController();
      controller.abort();
      const result = await impls[impl](route.config()).executeNative("", [user("a")], [], undefined, controller.signal);
      expect(result.cancelled).toBe(true);
      expect(calls).toHaveLength(0);
    });
  });

  it("puts the captured request on the wire (body and headers)", async () => {
    for (const scenario of [{ messages: [user("hi")], tools: [] as NativeToolDef[] }, { messages: history, tools: [tool] }]) {
      __resetChatGptCodexAuthStateForTests();
      installFetch([textReply("ok")(route)]);
      await new PiAiRuntime(route.config()).executeNative("SYS", scenario.messages, scenario.tools);
      const post = inference()[0]!;
      const wire = ["content-type", "api-key", "authorization", "chatgpt-account-id", "session_id", "openai-beta", "originator", "version", "x-codex-routing-hint", "user-agent", "accept"];
      const expected = LEGACY_WIRE[`${route.name}|${scenario.messages.length}`]!;
      expect(post.body).toEqual(expected.body);
      const headers = Object.fromEntries([...post.headers.entries()].filter(([k]) => wire.includes(k)));
      expect(headers).toEqual(Object.fromEntries(Object.entries(expected.headers).map(([k, v]) =>
        [k, v === "@SESSION" ? expect.stringMatching(/^0-/) : v === "@JWT" ? expect.stringMatching(/^Bearer h\./) : k === "user-agent" && /^0\/\d+\.\d+\.\d+$/.test(v) ? expect.stringMatching(/^0\/\d+\.\d+\.\d+$/) : v])));
    }
  });
});

describe("azure specifics", () => {
  const key = routes[0]!;
  it("sends the operator's reasoning effort on both wires, and the model default only on Responses", async () => {
    const out: Record<string, unknown> = {};
    for (const [name, route] of [["responses", routes[0]!], ["chat", routes[1]!]] as const) for (const impl of implNames) {
      for (const effort of [undefined, "high"]) {
        installFetch([textReply("ok")(route)]);
        await impls[impl](route.config({ model: "gpt-5.5" }, effort ? { ZERO_REASONING_EFFORT: effort } : {})).executeNative("S", [user("a")], []);
        const body = inference()[0]!.body!;
        out[`${name}/${impl}/${effort ?? "none"}`] = name === "chat" ? body.reasoning_effort : body.reasoning;
      }
    }
    expect(out["responses/pi-ai/none"]).toEqual({ effort: "medium", summary: "auto" });
    expect(out["chat/pi-ai/none"]).toBeUndefined();
    expect(out["chat/pi-ai/high"]).toBe("high");
    expect(out["responses/pi-ai/high"]).toEqual({ effort: "high", summary: "auto" });
  });

  it("uses the Azure config's effort and drops it on a model change", async () => {
    const env = { ...azureEnv("responses"), ZERO_REASONING_EFFORT: "low" };
    const bodies: Record<string, any> = {};
    for (const impl of implNames) {
      const rt = impls[impl]({ type: "api", timeout: 5000, provider: "azure", model: "dep-1", env }) as NativeRuntime & { reconfigure(sel: { model: string }): void };
      installFetch([textReply("a")(key), textReply("b")(key)]);
      await rt.executeNative("S", [user("a")], []);
      rt.reconfigure({ model: "dep-2" });
      await rt.executeNative("S", [user("a")], []);
      bodies[impl] = inference().map((c) => [c.body!.model, c.body!.reasoning]);
    }
    expect(bodies["pi-ai"]).toEqual([["dep-1", { effort: "low", summary: "auto" }], ["dep-2", undefined]]);
    expect(bodies["pi-ai"][0][1]).toEqual({ effort: "low", summary: "auto" });
  });

  it("upgrades gpt-5.6-sol from chat completions to Responses, and no other deployment", async () => {
    for (const impl of implNames) {
      installFetch([textReply("a")(routes[0]!), textReply("b")(routes[1]!)]);
      await impls[impl](routes[1]!.config({ model: "gpt-5.6-sol" })).executeNative("S", [user("a")], []);
      await impls[impl](routes[1]!.config({ model: "dep-1" })).executeNative("S", [user("a")], []);
      expect(inference().map((c) => c.url), impl).toEqual([`${AZURE_BASE}/responses`, `${AZURE_BASE}/chat/completions`]);
    }
  });

  it("sends server-side compaction on Responses", async () => {
    const bodies: Record<string, unknown> = {};
    for (const impl of implNames) {
      installFetch([textReply("a")(key)]);
      await impls[impl](key.config({ serverCompactionTokens: 500 })).executeNative("S", [user("a")], []);
      bodies[impl] = inference()[0]!.body!.context_management;
    }
    expect(bodies["pi-ai"]).toEqual([{ type: "compaction", compact_threshold: 1000 }]);
  });

  it("honours the provider-enforced output cap on both wires", async () => {
    for (const route of [routes[0]!, routes[1]!]) {
      const out: unknown[] = [];
      for (const impl of implNames) {
        installFetch([textReply("a")(route)]);
        await impls[impl](route.config({}, { ZERO_MAX_COMPLETION_TOKENS: "777" })).executeNative("S", [user("a")], []);
        const body = inference()[0]!.body!;
        out.push(body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens);
      }
      expect(out).toEqual([777]);
    }
  });

  it.each([routes[0]!, routes[2]!])("honors the lower request cap on $name", async route => {
    installFetch([textReply("capped")(route)]);
    const runtime = new PiAiRuntime(route.config({}, { ZERO_MAX_COMPLETION_TOKENS: "777" }), {
      requestOptions: { maxTokens: 72 },
    });
    const result = await runtime.executeNative("S", [user("a")], []);
    expect(result.content).toEqual([{ type: "text", text: "capped" }]);
    expect(inference()[0]?.body?.max_output_tokens).toBe(72);
  });

  it("diagnostics and identity match the captured values for a key and for Entra", () => {
    const captured: Array<[RuntimeConfig, string]> = [
      [key.config(), "53d9c8022961ffd2d5424e0d81f78de4d7c9d2e7bc75562b339dca138c99018d"],
      [routes[2]!.config(), "b0e03f6d755595abc7fc1f5ffc651dd854d9d6e24562196d726df4233bd9cda4"],
    ];
    for (const [cfg, identity] of captured) {
      const pi = new PiAiRuntime(cfg);
      expect(pi.getConfigurationDiagnostics()).toEqual({ valid: true, provider: "azure", providerLabel: "Azure OpenAI" });
      expect(pi.connectionIdentity()).toBe(identity);
    }
  });

  it("reports reasoning options for a Responses deployment", () => {
    const cfg = key.config({ model: "gpt-5.6-sol" });
    expect(new PiAiRuntime(cfg).reasoningConfiguration()).toEqual({ effort: "medium", options: ["none", "low", "medium", "high", "xhigh", "max"] });
  });
});

describe("azure entra", () => {
  const route = routes[2]!;
  const rotating: Reply[] = [
    () => json({ access_token: "entra-token-1", expires_in: 60 }),
    () => json({ access_token: "entra-token-2", expires_in: 60 }),
  ];

  it("fetches the bearer per request and refreshes it when it is about to expire", async () => {
    for (const impl of implNames) {
      credentialReplies = rotating;
      installFetch([textReply("a")(route), textReply("b")(route)]);
      const rt = impls[impl](route.config());
      await rt.executeNative("", [user("a")], []);
      await rt.executeNative("", [user("a")], []);
      expect(inference().map((c) => c.headers.get("authorization")), impl).toEqual(["Bearer entra-token-1", "Bearer entra-token-2"]);
      expect(inference().every((c) => !c.headers.has("api-key")), impl).toBe(true);
    }
  });

  it.each([routes[2]!, routes[3]!])("cancels while waiting for Entra credentials and reuses the connection: $name", async (selected) => {
    const controller = new AbortController();
    const credentialStarted = Promise.withResolvers<void>();
    const credential = Promise.withResolvers<Response>();
    credentialReplies = [() => {
      credentialStarted.resolve();
      return credential.promise;
    }];
    installFetch([textReply("follow-up")(selected)]);
    const runtime = new PiAiRuntime(selected.config());
    const cancelled = runtime.executeNative("", [user("first")], [], undefined, controller.signal);
    await credentialStarted.promise;
    controller.abort();
    expect(await cancelled).toMatchObject({ cancelled: true });
    expect(inference()).toHaveLength(0);

    credential.resolve(entraReply(calls[0]!));
    const next = await runtime.executeNative("", [user("second")], []);
    expect(next).toMatchObject({ content: [{ type: "text", text: "follow-up" }], usage: { inputTokens: 12, outputTokens: 5 } });
    expect(calls.filter(isCredentialCall)).toHaveLength(1);
    expect(inference()).toHaveLength(1);
    expect(inference()[0]?.headers.get("authorization")).toBe("Bearer entra-token-1");
  });

  it("uses the captured Entra marker without an inherited authentication switch", async () => {
    installFetch([textReply("captured")(route)]);
    const runtime = new PiAiRuntime(route.config({ apiKey: "entra-id" }, { AZURE_OPENAI_AUTH: "", AZURE_CLIENT_ID: "fixture-client" }));
    const binding = runtime.exportPrivateWorkerBinding();
    expect(binding.env.AZURE_CLIENT_ID).toBe("fixture-client");
    expect(() => runtime.applyPrivateWorkerBinding({
      ...binding, env: { ...binding.env, AZURE_CLIENT_ID: "different-client" },
    })).toThrow("Worker checkpoint does not match");
    expect(() => runtime.applyPrivateWorkerBinding(binding)).not.toThrow();
    const worker = PiAiRuntime.fromPrivateWorkerBinding(binding);
    expect(worker.getConfigurationDiagnostics()).toMatchObject({ valid: true, provider: "azure" });
    const result = await worker.executeNative("", [user("a")], []);
    expect(result.content).toEqual([{ type: "text", text: "captured" }]);
    expect(inference()).toHaveLength(1);
    expect(inference()[0]?.headers.get("authorization")).toBe("Bearer entra-token-1");
    expect(inference()[0]?.headers.has("api-key")).toBe(false);
  });

  it("caches a token that is not near expiry", async () => {
    installFetch([textReply("a")(route), textReply("b")(route)]);
    const rt = new PiAiRuntime(route.config());
    await rt.executeNative("", [user("a")], []);
    await rt.executeNative("", [user("a")], []);
    expect(calls.filter(isCredentialCall)).toHaveLength(1);
  });

  it("sends the token only to an Azure endpoint, and reports why without any inference request", async () => {
    const invalid = new PiAiRuntime(route.config({ apiKey: "entra-id" }, {
      AZURE_OPENAI_AUTH: "", AZURE_OPENAI_BASE_URL: "https://api.openai.com/v1",
    }));
    expect(invalid.getConfigurationDiagnostics()).toMatchObject({
      valid: false, reason: "invalid_config",
      fatalError: expect.stringContaining("Entra ID sign-in sends its token only to an Azure OpenAI endpoint"),
    });
    const errors: string[] = [];
    for (const impl of implNames) {
      installFetch([textReply("a")(route)]);
      const result = await impls[impl](route.config({}, { AZURE_OPENAI_BASE_URL: "https://api.openai.com/v1" })).executeNative("", [user("a")], []);
      expect(result.stopReason).toBe("error");
      expect(inference()).toHaveLength(0);
      errors.push(result.error ?? "");
    }
    // The credential-side error is reported as itself, not wrapped in a transport "unknown outcome" text.
    for (const error of errors) expect(error).toContain("Entra ID sign-in sends its token only to an Azure OpenAI endpoint");
  });

  it("an identity failure is reported without replaying the request and without leaking the identity secret", async () => {
    credentialReplies = [() => json({ error: "denied" }, 403)];
    installFetch([textReply("a")(route)]);
    const result = await new PiAiRuntime(route.config()).executeNative("", [user("a")], []);
    expect(result.error).toMatch(/Entra ID token request failed with HTTP 403/);
    expect(inference()).toHaveLength(0);
    expect(calls.filter(isCredentialCall)).toHaveLength(1);
  });

  it.each([{}, { AZURE_OPENAI_API_KEY: "unused-key" }])("uses Entra credentials for a cold workbench broker (%j)", async env => {
    installFetch([textReply("broker reply")(route), textReply("direct reply")(route)]);
    const rt = new PiAiRuntime(route.config({}, env));
    const broker = createWorkbenchProviderBroker({
      ...rt.workbenchBrokerRoute(), provider: "azure", models: ["dep-1"],
      resolveCredentials: rt.workbenchCredentialResolver(), fetchImpl: fetch,
    });
    try {
      expect(calls).toHaveLength(0);
      const response = await broker.request({
        provider: "azure", model: "dep-1", body: JSON.stringify({ model: "dep-1", instructions: "hello", input: [], store: false, stream: true }),
      });
      expect(await response.text()).toContain("broker reply");
      const direct = await rt.executeNative("", [user("a")], []);
      expect(direct.content).toEqual([{ type: "text", text: "direct reply" }]);
      expect(calls.filter(isCredentialCall)).toHaveLength(1);
      expect(inference()).toHaveLength(2);
      for (const request of inference()) {
        expect(request.headers.get("authorization")).toBe("Bearer entra-token-1");
        expect(request.headers.has("api-key")).toBe(false);
      }
    } finally {
      await broker.close();
    }
  });

  it("rejects a non-Azure workbench destination before acquiring credentials", () => {
    installFetch([]);
    const rt = new PiAiRuntime(route.config({}, { AZURE_OPENAI_BASE_URL: "https://api.openai.com/v1" }));
    expect(() => rt.workbenchCredentialResolver()).toThrow(/only to an Azure OpenAI endpoint/);
    expect(calls).toHaveLength(0);
  });
});

describe("chatgpt-codex", () => {
  const route = routes[4]!;
  const body = (impl: Impl): Record<string, any> => inference()[0]!.body!;

  it("sends the Codex body: store false, top-level instructions, no output cap, tool policy", async () => {
    const out: Record<string, Record<string, any>> = {};
    for (const impl of implNames) {
      installFetch([textReply("a")(route)]);
      await impls[impl](route.config()).executeNative("SYS", [user("a")], [tool]);
      out[impl] = body(impl);
    }
    expect(out["pi-ai"]).toEqual(LEGACY_CODEX_BODY);
    expect(out["pi-ai"]).toMatchObject({ store: false, instructions: "SYS", stream: true, tool_choice: "auto", parallel_tool_calls: true });
    expect(out["pi-ai"]!.max_output_tokens).toBeUndefined();
    expect(out["pi-ai"]!.input.some((item: any) => item.role === "system" || item.role === "developer")).toBe(false);
    expect(out["pi-ai"]!.tools[0]).toMatchObject({ type: "function", name: "echo", strict: false });
  });

  it("keeps a direct Codex failure and its usage when the backend uses the done alias", async () => {
    installFetch([() => sse([{ type: "response.done", response: {
      status: "failed", error: { code: "server_error", message: "Service unavailable" },
      usage: { input_tokens: 19, output_tokens: 3 },
    } }])]);
    const onUsage = vi.fn();
    const result = await new PiAiRuntime(route.config()).executeNative("SYS", [user("Summarize the fixture.")], [], { onUsage });
    expect(inference()).toHaveLength(1);
    expect(result).toMatchObject({ stopReason: "error", error: expect.stringContaining("server_error"),
      usage: { inputTokens: 19, outputTokens: 3 } });
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({ inputTokens: 19, outputTokens: 3 });
  });

  it("refreshes an expired access token before the request, rotates the refresh token, and reuses it", async () => {
    for (const impl of implNames) {
      __resetChatGptCodexAuthStateForTests();
      credentialReplies = [() => json({ access_token: jwt({ exp: future(), chatgpt_account_id: "acct_new" }), refresh_token: "r2", expires_in: 3600 })];
      installFetch([textReply("a")(route), textReply("b")(route)]);
      const env = { ...quiet, ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "r1", ZERO_CHATGPT_ACCESS_TOKEN: jwt({ exp: 1, chatgpt_account_id: "acct_old" }) };
      const rt = impls[impl](route.config({}, env));
      await rt.executeNative("", [user("a")], []);
      await rt.executeNative("", [user("a")], []);
      const refreshes = calls.filter((c) => c.url === REFRESH);
      expect(refreshes, impl).toHaveLength(1);
      expect(String(refreshes[0]!.headers.get("content-type"))).toContain("x-www-form-urlencoded");
      for (const post of inference()) {
        expect(post.headers.get("authorization"), impl).toMatch(/^Bearer h\./);
        expect(post.headers.get("authorization"), impl).not.toBe(`Bearer ${env.ZERO_CHATGPT_ACCESS_TOKEN}`);
        expect(post.headers.get("chatgpt-account-id"), impl).toBe("acct_old");
      }
    }
  });

  it("a failed refresh is reported without an inference request", async () => {
    const errors: string[] = [];
    for (const impl of implNames) {
      __resetChatGptCodexAuthStateForTests();
      credentialReplies = [() => json({ error: "invalid_grant" }, 400)];
      installFetch([textReply("a")(route)]);
      const env = { ...quiet, ZERO_CHATGPT_OAUTH_REFRESH_TOKEN: "r1", ZERO_CHATGPT_ACCESS_TOKEN: "" };
      const result = await impls[impl](route.config({}, env)).executeNative("", [user("a")], []);
      expect(result.stopReason, impl).toBe("error");
      expect(inference(), impl).toHaveLength(0);
      errors.push(result.error ?? "");
    }
    expect(errors[0]).toContain("ChatGPT Codex token refresh failed: 400");
      });

  it("a 401 from the backend is reported, not retried and does not trigger a refresh (the backend decides)", async () => {
    for (const impl of implNames) {
      installFetch([() => json({ detail: "token_expired" }, 401)]);
      const result = await impls[impl](route.config()).executeNative("", [user("a")], []);
      expect(result.error, impl).toContain("401");
      expect(result.error, impl).toContain("token_expired");
      expect(calls.filter((c) => c.url === REFRESH), impl).toHaveLength(0);
      expect(inference(), impl).toHaveLength(1);
    }
  });

  it("sends the process-stable session_id on every request", async () => {
    installFetch([textReply("a")(route), textReply("b")(route)]);
    const rt = new PiAiRuntime(route.config());
    await rt.executeNative("", [user("a")], []);
    await rt.executeNative("", [user("a")], []);
    const ids = inference().map((c) => c.headers.get("session_id"));
    expect(ids[0]).toMatch(/^0-/);
    expect(ids[1]).toBe(ids[0]);
  });

  it("has no output-token cap to offer", () => {
    expect(new PiAiRuntime(route.config()).outputTokenLimit).toBeUndefined();
  });

  it("identity, pricing id, availability and diagnostics match the captured values", async () => {
    const pi = new PiAiRuntime(route.config());
    expect(pi.connectionIdentity()).toBe("1441492f45f66f8ddd8bf22ecf26b45955994b90e71badc50d0bf31a409fd8de");
    expect(pi.resolvedPricingModel()).toBe("gpt-5.5");
    expect(await pi.isAvailable()).toBe(true);
    expect(pi.getConfigurationDiagnostics()).toEqual({ valid: true, provider: "chatgpt-codex", providerLabel: "ChatGPT (Codex backend)" });
    expect(pi.reasoningConfiguration()).toBeNull();
    expect(pi.workbenchBrokerRoute()).toEqual({ baseUrl: "https://chatgpt.com/backend-api/codex/responses", wireApi: "responses" });
  });

  it("lists the account's models with the refreshed bearer", async () => {
    installFetch([(c) => (c.url.includes("/models") ? json({ models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", supported_in_api: true, context_window: 272000 }] }) : json({}))]);
    const catalog = await new PiAiRuntime(route.config()).codexModelCatalog();
    expect(catalog.map((m) => m.id)).toContain("gpt-5.5");
    expect(calls[0]!.url).toContain("chatgpt.com/backend-api/codex/models");
    expect(calls[0]!.headers.get("authorization")).toMatch(/^Bearer h\./);
    await expect(new PiAiRuntime(routes[0]!.config()).codexModelCatalog()).rejects.toThrow("No active Codex subscription");
  });

  it("quota exhaustion is never retried and fails over to the next provider in the chain", async () => {
    const limited: Reply = () => json({ error: { type: "usage_limit_reached", message: "quota", resets_at: 1 } }, 429);
    for (const impl of implNames) {
      installFetch([limited, textReply("from azure")(routes[0]!)]);
      const result = await impls[impl](route.config({}, { ZERO_LLM_FALLBACK: "azure:dep-9", AZURE_OPENAI_API_KEY: "az-key", AZURE_OPENAI_BASE_URL: AZURE_BASE, AZURE_OPENAI_WIRE_API: "responses" })).executeNative("", [user("a")], []);
      expect(result.content, impl).toEqual([{ type: "text", text: "from azure" }]);
      expect(inference().map((c) => c.url), impl).toEqual(["https://chatgpt.com/backend-api/codex/responses", `${AZURE_BASE}/responses`]);
      expect(inference()[1]!.headers.get("api-key"), impl).toBe("az-key");
    }
    installFetch([limited]);
    const result = await new PiAiRuntime(route.config()).executeNative("", [user("a")], []);
    expect(result.error).toMatch(/usage_limit_reached: plan quota exhausted/);
    expect(inference()).toHaveLength(1);
  });

  it("skips an invalid Azure Entra fallback without changing the active provider", async () => {
    installFetch([() => json({ error: { type: "usage_limit_reached", message: "quota", resets_at: 1 } }, 429)]);
    const runtime = new PiAiRuntime(route.config({}, {
      ZERO_LLM_FALLBACK: "azure:dep-9", AZURE_OPENAI_AUTH: "entra",
      AZURE_OPENAI_BASE_URL: "https://gateway.example.test/v1", AZURE_OPENAI_WIRE_API: "responses",
    }));
    const warn = vi.spyOn(diag, "warn");
    try {
      const result = await runtime.executeNative("", [user("a")], []);
      expect(result.error).toMatch(/usage_limit_reached: plan quota exhausted/);
      expect(runtime.resolvedProvider()).toBe("chatgpt-codex");
      expect(inference().map(call => call.url)).toEqual(["https://chatgpt.com/backend-api/codex/responses"]);
      expect(warn).toHaveBeenCalledWith("failover_provider_skipped",
        "ZERO_LLM_FALLBACK: skipping azure (invalid provider configuration)",
        { provider: "azure", model: "dep-9", cause: "invalid_config" });
    } finally {
      warn.mockRestore();
    }
  });

  it("fails over from azure to a codex entry using the captured OAuth credential", async () => {
    const limited: Reply = () => json({ error: { type: "usage_limit_reached", message: "quota", resets_at: 1 } }, 429);
    installFetch([limited, textReply("from codex")(route)]);
    const result = await new PiAiRuntime(routes[0]!.config({}, { ...codexEnv(), ZERO_LLM_FALLBACK: "chatgpt-codex:gpt-5.5" })).executeNative("", [user("a")], []);
    expect(result.content).toEqual([{ type: "text", text: "from codex" }]);
    expect(inference()[1]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(inference()[1]!.headers.get("authorization")).toMatch(/^Bearer h\./);
  });

  it("a worker binding carries the OAuth state and rehydrates to the same connection", () => {
    const rt = new PiAiRuntime(route.config());
    const binding = rt.exportPrivateWorkerBinding();
    expect(binding).toMatchObject({ runtimeKind: "pi-ai", provider: "chatgpt-codex", wireApi: "responses", apiKey: "" });
    expect(binding.codexAuthState).toMatchObject({ accountId: "acct_codex" });
    expect(binding.codexAuthState).not.toHaveProperty("inflightRefresh");
    expect(binding.identity).toBe("1441492f45f66f8ddd8bf22ecf26b45955994b90e71badc50d0bf31a409fd8de");
    const worker = PiAiRuntime.fromPrivateWorkerBinding(binding);
    expect(worker.connectionIdentity()).toBe(rt.connectionIdentity());
    expect(worker.resolvedProvider()).toBe("chatgpt-codex");
  });

  it("the factory serves Codex with pi-ai", () => {
    expect(new ApiRuntime(route.config()).resolvedProvider()).toBe("chatgpt-codex");
    // A cyber access program is carried by pi (access-program.ts).
    expect(new ApiRuntime(route.config({ cyberAccessProgram: "standard" })).resolvedProvider()).toBe("chatgpt-codex");
    // No credential: pi constructs and reports it through its diagnostics.
    expect(new ApiRuntime({ type: "api", timeout: 1, provider: "chatgpt-codex", model: "gpt-5.5", env: { ...quiet } }).getConfigurationDiagnostics()).toMatchObject({ valid: false });
  });
});

describe("chatgpt-plan (SIWC)", () => {
  const route = routes[5]!;

  it("sends namespaced tools, namespaced calls in history, store false and stream true", async () => {
    const out: Record<string, Record<string, any>> = {};
    for (const impl of implNames) {
      installFetch([textReply("a")(route)]);
      await impls[impl](route.config()).executeNative("SYS", history, [tool]);
      out[impl] = inference()[0]!.body!;
    }
    expect(out["pi-ai"]).toEqual(LEGACY_PLAN_BODY);
    const sent = out["pi-ai"]!;
    expect(sent).toMatchObject({ store: false, stream: true, instructions: "SYS" });
    expect(sent.max_output_tokens).toBeUndefined();
    expect(sent.tool_choice).toBeUndefined();
    expect(sent.tools).toEqual([{ type: "namespace", name: "zero", description: "0 local investigation tools", tools: [expect.objectContaining({ type: "function", name: "echo", strict: false })] }]);
    expect(sent.input.find((item: any) => item.type === "function_call")).toMatchObject({ namespace: "zero", call_id: "call_9" });
  });

  it("resolves the bearer per request from the host (the first lookup serves the catalog check)", async () => {
    for (const impl of implNames) {
      let n = 0;
      const connection = siwc({ resolveCredentials: async () => ({ accessToken: `tok-${++n}`, scopes: ["resource.invoke", "chatgpt.tokens.use.direct"] }) });
      installFetch([textReply("a")(route), textReply("b")(route)]);
      const rt = impls[impl](route.config({ siwcConnection: connection }));
      await rt.executeNative("", [user("a")], []);
      await rt.executeNative("", [user("a")], []);
      expect(inference().map((c) => c.headers.get("authorization")), impl).toEqual(["Bearer tok-2", "Bearer tok-3"]);
    }
  });

  it("refuses a connection without plan permission and sends no inference request", async () => {
    const errors: string[] = [];
    for (const impl of implNames) {
      installFetch([textReply("a")(route)]);
      const connection = siwc({ resolveCredentials: async () => ({ accessToken: "t", scopes: ["resource.invoke"] }) });
      const result = await impls[impl](route.config({ siwcConnection: connection })).executeNative("", [user("a")], []);
      expect(result.stopReason, impl).toBe("error");
      expect(inference(), impl).toHaveLength(0);
      errors.push(result.error ?? "");
    }
    expect(errors[0]).toContain("ChatGPT plan permission is not enabled");
      });

  it("ignores ambient credentials and fallback chains: the plan environment is sealed", async () => {
    process.env["OPENAI_API_KEY"] = "ambient";
    process.env["ZERO_LLM_FALLBACK"] = "openai:gpt-5";
    installFetch([() => json({ error: { type: "usage_limit_reached", message: "quota", resets_at: 1 } }, 429)]);
    const result = await new PiAiRuntime(route.config()).executeNative("", [user("a")], []);
    expect(result.error).toMatch(/quota exhausted/);
    expect(inference()).toHaveLength(1);
  });

  it("identity, availability, catalog and providers follow the verified connection", async () => {
    const cfg = route.config();
    const pi = new PiAiRuntime(cfg);
    expect(pi.connectionIdentity()).toBe("7e53da5e6e4cdac42d6ee431dd51c44b338e2607785848236906fc0d4cd8eacf");
    expect(await pi.isAvailable()).toBe(true);
    expect(pi.accessibleProviders()).toEqual(["chatgpt-plan"]);
    expect(pi.getConfigurationDiagnostics()).toEqual({ valid: true, provider: "chatgpt-plan", providerLabel: "ChatGPT plan" });
    expect(pi.outputTokenLimit).toBeUndefined();
    expect(pi.reasoningConfiguration()).toBeNull();
    catalog = ["gpt-5.5"];
    installFetch([() => json({})]);
    expect(await pi.availableModelCatalog()).toEqual([{ id: "gpt-5.5", source: "catalog" }]);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/models");
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer siwc-token");
  });

  it("cannot move to a host worker, and cannot change account in place", () => {
    const rt = new PiAiRuntime(route.config());
    expect(() => rt.exportPrivateWorkerBinding()).toThrow(/in-process transport/);
    expect(() => rt.reconfigure({ siwcConnection: siwc({ accountId: "other" }) })).toThrow(/new chat runtime/);
    expect(() => rt.reconfigure({ model: "gpt-5.6-luna" })).not.toThrow();
    expect(rt.resolvedModel()).toBe("gpt-5.6-luna");
  });

  it("the factory serves the plan with pi-ai and reports an invalid plan", () => {
    expect(new ApiRuntime(route.config()).resolvedProvider()).toBe("chatgpt-plan");
    // An unusable plan configuration constructs (pi reports it) but cannot run.
    const invalid = new ApiRuntime({ type: "api", timeout: 1, provider: "chatgpt-plan", model: "gpt-5.5" });
    expect(invalid.getConfigurationDiagnostics()).toMatchObject({ valid: false });
  });

  it("a console moves between the plan and another provider through reconfigure", () => {
    const rt = new ApiRuntime(route.config());
    rt.reconfigure({ provider: "azure", model: "dep-1", env: azureEnv("responses") as NodeJS.ProcessEnv });
    expect(rt.resolvedProvider()).toBe("azure");
    rt.reconfigure({ provider: "chatgpt-plan", model: "gpt-5.5", siwcConnection: siwc() });
    expect(rt.resolvedProvider()).toBe("chatgpt-plan");
    expect(rt.accessibleProviders()).toEqual(["chatgpt-plan"]);
  });
});

it.each([routes[1]!, routes[3]!].flatMap(route => [true, false].map(terminated => ({
  name: route.name, route, terminated,
}))))("settles DeepSeek SSE usage for $name only at the terminator (received: $terminated)", async ({ route, terminated }) => {
  const baseUrl = "https://res.cognitiveservices.azure.com/openai/v1";
  const chunk = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "DeepSeek-V4-Pro" };
  installFetch([() => sse([
    { ...chunk, choices: [{ index: 0, delta: { content: "streamed" }, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { ...chunk, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } },
    ...(terminated ? ["[DONE]"] : []),
  ])]);
  const runtime = new PiAiRuntime(route.config({ model: "DeepSeek-V4-Pro" }, {
    AZURE_OPENAI_BASE_URL: baseUrl, ZERO_REQUIRE_RETRY_SAFE_RECEIPT: "1", ZERO_MAX_COMPLETION_TOKENS: "24",
  }));
  const result = await runtime.executeNative("", [user("fixture")], []);
  expect(result).toMatchObject({ content: [{ type: "text", text: "streamed" }] });
  expect(result.usage).toEqual(terminated ? { inputTokens: 12, outputTokens: 5 } : undefined);
  expect(inference()).toHaveLength(1);
  expect(inference()[0]).toMatchObject({ url: `${baseUrl}/chat/completions`, body: { stream: true, stream_options: { include_usage: true }, max_tokens: 24 } });
  expect(inference()[0]?.body).not.toHaveProperty("max_completion_tokens");
  expect(inference()[0]?.body).not.toHaveProperty("max_output_tokens");
  expect(inference()[0]?.headers.get("api-key")).toBe(route.headers["api-key"]);
  expect(inference()[0]?.headers.get("authorization")).toBe(route.headers.authorization);
  expect(calls.filter(isCredentialCall)).toHaveLength(route.headers.authorization ? 1 : 0);
});

describe("plan catalog and cancellation", () => {
  const plan = routes[5]!;

  it("sends nothing for a model outside the account catalog, and looks the catalog up once per connection", async () => {
    for (const impl of implNames) {
      catalog = ["other"];
      installFetch([textReply("a")(plan)]);
      const result = await impls[impl](plan.config()).executeNative("", [user("a")], []);
      expect(result.error, impl).toContain("Selected model is not in this ChatGPT account's available catalog");
      expect(inference(), impl).toHaveLength(0);
      catalog = ["gpt-5.5"];
      installFetch([textReply("a")(plan), textReply("b")(plan)]);
      const rt = impls[impl](plan.config());
      await rt.executeNative("", [user("a")], []);
      await rt.executeNative("", [user("a")], []);
      expect(calls.filter((c) => c.method === "GET"), impl).toHaveLength(1);
      expect(inference(), impl).toHaveLength(2);
    }
  });

  it.each(routes)("operator cancellation is terminal and the connection can settle a follow-up: $name", async (route) => {
    for (const impl of implNames) {
      const controller = new AbortController();
      // The request hangs until the operator aborts, as a real fetch would reject on the signal.
      installFetch([() => new Promise<Response>((_, reject) => {
        queueMicrotask(() => controller.abort());
        controller.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }), textReply("follow-up")(route)]);
      const runtime = impls[impl](route.config());
      const result = await runtime.executeNative("", [user("a")], [], undefined, controller.signal);
      expect(result.cancelled, `${impl} ${route.name}`).toBe(true);
      expect(inference(), impl).toHaveLength(1);

      const followUp = await runtime.executeNative("", [user("b")], []);
      expect(followUp).toMatchObject({
        content: [{ type: "text", text: "follow-up" }],
        usage: { inputTokens: 12, outputTokens: 5 },
      });
      expect(inference(), impl).toHaveLength(2);
      expect(inference().map(call => call.url)).toEqual([route.url, route.url]);
      if (route.name.startsWith("azure entra")) {
        expect(calls.filter(isCredentialCall)).toHaveLength(1);
        expect(inference().map(call => call.headers.get("authorization"))).toEqual(["Bearer entra-token-1", "Bearer entra-token-1"]);
      }
    }
  });
});

describe("formatProviderResponsesBody", () => {
  it("keeps pi's rendered reasoning items and ids when a reasoning item pairs them, and rejects a malformed request", () => {
    const input = [
      { role: "developer", content: "SYS" },
      { type: "reasoning", id: "rs_1", encrypted_content: "e", summary: [] },
      { type: "function_call", id: "fc_1", call_id: "c1", name: "echo", arguments: "{}", status: "completed" },
    ];
    const body = formatProviderResponsesBody("chatgpt-plan", { input }, { model: "m" }, { system: "SYS", tools: [], maxTokens: 1, responsesEffort: "low", compactionTokens: undefined });
    expect(body.input).toEqual([input[1], { ...input[2], namespace: "zero" }]);
    expect(body.reasoning).toEqual({ effort: "low", summary: "auto" });
    expect(() => formatProviderResponsesBody("azure", { input: "x" }, { model: "m" }, { system: "", tools: [], maxTokens: 1, responsesEffort: undefined, compactionTokens: undefined })).toThrow(/Invalid Responses request/);
  });
});
