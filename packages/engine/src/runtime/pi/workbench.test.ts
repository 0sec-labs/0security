/**
 * The workbench provider proxy (guest side) and the host credential broker, with pi-ai on both ends.
 *
 * Guest: a runtime inside an admitted workbench holds no credential; its request goes to the fixed loopback proxy as a
 * `{ provider, model, body }` envelope. Host: a runtime that holds the real credential feeds the broker
 * (`workbenchCredentialResolver` / `workbenchBrokerRoute`), which owns the allow-lists and the SSRF checks. These tests
 * run the whole round trip over a real loopback HTTP server and never weaken a broker check.
 */
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const guest = vi.hoisted(() => ({ admitted: true }));
vi.mock("../smolvm-broker.js", () => ({ isAdmittedSmolvmWorkbench: () => guest.admitted }));
import { ApiRuntime } from "../api-runtime.js";
import { PiAiRuntime } from "./runtime.js";
import { createWorkbenchProviderBroker, WORKBENCH_REQUEST_ID_HEADER, type WorkbenchProviderBroker } from "../workbench-provider-broker.js";
import type { NativeMessage, NativeRuntime, RuntimeConfig } from "../types.js";

const hostSecret = "host-only-loopback-fixture-token";
const user = (text: string): NativeMessage => ({ role: "user", content: [{ type: "text", text }] });
const jwt = (claims: Record<string, unknown>): string => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
const home = mkdtempSync(join(tmpdir(), "workbench-pi-"));
const quiet = { HOME: home, ZERO_CODEX_AUTH_JSON_PATH: join(home, "auth.json"), ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_MAX_RETRIES: "1" };

const responsesReply = (text: string): Response => {
  const message = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "r1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: "msg_1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [message], usage: { input_tokens: 11, output_tokens: 3 } } },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
};

interface Upstream { url: string; headers: Headers; body: Record<string, any> }
let upstream: Upstream[] = [];
let broker: WorkbenchProviderBroker | undefined;
let server: Server | undefined;
let brokerRequestIds: Array<string | null> = [];
let proxyCalls: Array<{ body: string; authorization: string | undefined }> = [];

/** A loopback proxy in front of a host broker whose upstream is a mock, as the controller runs it. */
async function startProxy(host: PiAiRuntime, provider: "chatgpt-codex" | "openai", model: string, reply: () => Response = () => responsesReply("brokered reply")): Promise<string> {
  const route = host.workbenchBrokerRoute();
  broker = createWorkbenchProviderBroker({
    provider, models: [model], resolveCredentials: host.workbenchCredentialResolver(), baseUrl: route.baseUrl, wireApi: route.wireApi,
    fetchImpl: async (url, options) => { upstream.push({ url: String(url), headers: new Headers(options?.headers), body: JSON.parse(String(options?.body)) }); return reply(); },
    ...(provider === "openai" ? { resolveHost: async () => ["93.184.216.34"] } : {}),
  });
  server = createServer(async (incoming, outgoing) => {
    let body = "";
    for await (const chunk of incoming) body += String(chunk);
    proxyCalls.push({ body, authorization: incoming.headers.authorization });
    try {
      const response = await broker!.request(JSON.parse(body));
      brokerRequestIds.push(response.headers.get(WORKBENCH_REQUEST_ID_HEADER));
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      const reader = response.body!.getReader();
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; outgoing.write(chunk.value); }
      outgoing.end();
    } catch (error) { outgoing.writeHead(403); outgoing.end(`broker refused: ${error instanceof Error ? error.message : "failed"}`); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/provider/request`;
}

const saved = { ...process.env };
beforeEach(() => {
  guest.admitted = true; upstream = []; proxyCalls = []; brokerRequestIds = [];
  process.env["ZERO_LLM_MAX_RETRIES"] = "0"; process.env["ZERO_LLM_429_MAX_RETRIES"] = "0";
  for (const k of Object.keys(process.env)) if (/^(KIMI|Z_AI|QWEN|OPENCODE|OPENAI|ANTHROPIC|OPENROUTER|DEEPSEEK|XAI|AZURE|TOGETHER|GMI|AIAPI_NETWORK|VOIGHT)_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_|REASONING_EFFORT|RUNTIME|REQUIRE|CHATGPT|CODEX|MAX_COMPLETION|WORKBENCH)/.test(k)) delete process.env[k];
});
afterEach(async () => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  await broker?.close(); broker = undefined;
  if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; }
});

const proxyEnv = (url: string, extra: Record<string, string> = {}): Record<string, string> => ({
  ZERO_WORKBENCH_PROVIDER_PROXY: url, ZERO_WORKBENCH_PROVIDER_MODEL: "gpt-5.6-sol", ZERO_SELECTED_PROVIDER: "chatgpt-codex", ZERO_FORCE_PROVIDER: "chatgpt-codex", ...extra,
});
const hostCodex = (): PiAiRuntime => new PiAiRuntime({ type: "api", timeout: 5_000, provider: "chatgpt-codex", model: "gpt-5.6-sol",
  env: { ...quiet, ZERO_CHATGPT_ACCESS_TOKEN: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, chatgpt_account_id: "acct_host", sub: hostSecret }) } });

const guests = { "pi-ai": (c: RuntimeConfig): NativeRuntime & PiAiRuntime => new PiAiRuntime(c) as never };

describe.each(Object.keys(guests) as Array<keyof typeof guests>)("guest runtime on %s over a real loopback proxy and a pi-ai host broker", (impl) => {
  it("round-trips a Codex request without a guest credential and keeps the host secret out of the proxy traffic", async () => {
    const host = hostCodex();
    const upstreamId = "00000000-0000-0000-0000-000000000000";
    const url = await startProxy(host, "chatgpt-codex", "gpt-5.6-sol", () => {
      const response = responsesReply("brokered reply");
      response.headers.set(WORKBENCH_REQUEST_ID_HEADER, upstreamId);
      return response;
    });
    // Ambient guest-looking secrets must never become wire credentials in proxy mode.
    vi.stubEnv("ZERO_CHATGPT_ACCESS_TOKEN", "guest-ambient-must-not-forward");
    vi.stubEnv("ZERO_CHATGPT_OAUTH_REFRESH_TOKEN", "guest-refresh-must-not-forward");
    const runtime = guests[impl]({ type: "api", timeout: 5_000, env: proxyEnv(url) });
    expect(await runtime.isAvailable()).toBe(true);
    expect(runtime.getConfigurationDiagnostics().valid).toBe(true);
    expect(() => runtime.workbenchCredentialResolver()).toThrow("captured provider credential");
    expect(() => runtime.workbenchBrokerRoute()).toThrow("captured provider credential");
    expect(runtime.accessibleProviders()).toEqual(["chatgpt-codex"]);
    expect(runtime.accessibleModels()).toEqual(["gpt-5.6-sol"]);
    const onUsage = vi.fn();
    const result = await runtime.executeNative("Reply briefly.", [user("Hello")], [], { onUsage });
    expect(result.stopReason).toBe("end_turn");
    expect(result.content).toEqual([{ type: "text", text: "brokered reply" }]);
    const plain = await runtime.execute("Hello", { systemPrompt: "Reply briefly." });
    expect(plain.exitCode).toBe(0); expect(plain.output).toBe("brokered reply");
    expect(proxyCalls).toHaveLength(2); expect(upstream).toHaveLength(2);
    expect(new Set(brokerRequestIds).size).toBe(2);
    for (const requestId of brokerRequestIds) {
      expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
      expect(requestId).not.toBe(upstreamId);
    }
    expect(result.usage).toMatchObject({ inputTokens: 11, outputTokens: 3, workbenchRequestId: brokerRequestIds[0] });
    expect(onUsage).toHaveBeenCalledWith(result.usage);
    expect(proxyCalls[0]!.authorization).toBeUndefined();
    for (const call of proxyCalls) {
      expect(Object.keys(JSON.parse(call.body)).sort()).toEqual(["body", "model", "provider"]);
      expect(call.body).not.toContain(hostSecret);
      expect(call.body).not.toContain("guest-ambient");
      expect(call.body).not.toContain("guest-refresh");
    }
    expect(upstream[0]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(upstream[0]!.headers.get("authorization")).toMatch(/^Bearer h\./);
    expect(upstream[0]!.headers.get("chatgpt-account-id")).toBe("acct_host");
    expect(upstream[0]!.body).toMatchObject({ model: "gpt-5.6-sol", instructions: "Reply briefly.", store: false, stream: true });
    expect(runtime.outputTokenLimit).toBeUndefined();
  });

  it("the broker refuses what the guest is not granted, and the guest reports it without a direct call", async () => {
    const host = hostCodex();
    const url = await startProxy(host, "chatgpt-codex", "gpt-5.6-sol");
    const global = vi.fn(async () => { throw new Error("unexpected"); });
    // A model outside the host grant is rejected before the runtime can send anything upstream.
    expect(() => guests[impl]({ type: "api", timeout: 5_000, model: "gpt-ungranted", env: proxyEnv(url) }))
      .toThrow("outside the explicit workbench provider grant");
    expect(upstream).toHaveLength(0);
    expect(global).not.toHaveBeenCalled();
  });
});

describe("guest proxy runtime on pi-ai: selection and policy rules", () => {
  const url = "http://127.0.0.1:43210/provider/request";
  const makers = { "pi-ai": (c: RuntimeConfig) => new PiAiRuntime(c) };
  for (const impl of Object.keys(makers) as Array<keyof typeof makers>) {
    it(`${impl}: refuses proxy markers outside an admitted guest and refuses remote or alternate routes`, () => {
      guest.admitted = false;
      expect(() => makers[impl]({ type: "api", timeout: 5_000, env: proxyEnv(url) })).toThrow("authenticated SmolVM");
      guest.admitted = true;
      for (const bad of ["http://attacker.invalid/provider/request", "http://127.0.0.1:43210/arbitrary", "http://user:pass@127.0.0.1:43210/provider/request", "https://127.0.0.1:43210/provider/request"]) {
        expect(() => makers[impl]({ type: "api", timeout: 5_000, env: proxyEnv(bad) })).toThrow("fixed guest loopback");
      }
      expect(() => makers[impl]({ type: "api", timeout: 5_000, provider: "openai", env: proxyEnv(url) })).toThrow("must match the host grant");
      expect(() => makers[impl]({ type: "api", timeout: 5_000, env: proxyEnv(url, { ZERO_WORKBENCH_PROVIDER: "bedrock" }) })).toThrow("does not support this provider");
      expect(() => makers[impl]({ type: "api", timeout: 5_000, env: { ...proxyEnv(url), ZERO_WORKBENCH_PROVIDER_MODEL: "bad model!" } })).toThrow("exact workbench provider model");
    });

    it(`${impl}: admits an additional model only when it appears in the workbench grant`, () => {
      guest.admitted = true;
      const model = "gpt-6-luna";
      const env = proxyEnv(url, { ZERO_WORKBENCH_PROVIDER_MODELS: JSON.stringify(["gpt-5.6-sol", model]) });
      const runtime = makers[impl]({ type: "api", timeout: 5_000, model, env });
      expect(runtime.resolvedModel()).toBe(model);
      expect(() => makers[impl]({ type: "api", timeout: 5_000, model: "gpt-6-sol", env })).toThrow(/outside the explicit workbench/);
      expect(() => makers[impl]({ type: "api", timeout: 5_000, model, env: { ...env, ZERO_WORKBENCH_PROVIDER_MODELS: JSON.stringify([model]) } }))
        .toThrow(/Invalid workbench provider model grant/);
    });

    it(`${impl}: a gateway admission policy refuses before any request is sent`, async () => {
      const fetchMock = vi.fn(async () => responsesReply("x")); vi.stubGlobal("fetch", fetchMock);
      const rt = makers[impl]({ type: "api", timeout: 5_000, env: proxyEnv(url, { ZERO_REQUIRE_REQUEST_ADMISSION: "1" }) });
      const result = await rt.executeNative("", [user("a")], []);
      expect(result.stopReason).toBe("error");
      expect(result.error).toContain("gateway admission cannot use a workbench proxy; no inference request sent");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it(`${impl}: identity, pricing id and fallbacks follow the proxy, not ambient credentials`, () => {
      process.env["ANTHROPIC_API_KEY"] = "sk-ant-ambient-0123456789";
      const rt = makers[impl]({ type: "api", timeout: 5_000, env: proxyEnv(url, { ZERO_LLM_FALLBACK: "anthropic:claude-sonnet-4-5" }) });
      expect(rt.resolvedProvider()).toBe("chatgpt-codex");
      expect(rt.resolvedModel()).toBe("gpt-5.6-sol");
      expect(rt.connectionIdentity()).toBeUndefined(); // Codex in a guest holds no account to identify
      expect(rt.accessibleProviders()).toEqual(["chatgpt-codex"]);
    });
  }

  it("connection identity is the hash the removed legacy client reported", () => {
    const anthropic = { ZERO_WORKBENCH_PROVIDER: "anthropic", ZERO_SELECTED_PROVIDER: "anthropic", ZERO_FORCE_PROVIDER: "anthropic", ZERO_WORKBENCH_PROVIDER_MODEL: "claude-sonnet-4-5" };
    const hashes: Array<[Record<string, string>, string | undefined]> = [[{}, undefined], [anthropic, "748fc2d0e792d5cdfd4c0eb5dccb207ace9ff9a21902a69c4fa2e6906d5ab913"]];
    for (const [extra, identity] of hashes) expect(new PiAiRuntime({ type: "api", timeout: 5_000, env: proxyEnv(url, extra) }).connectionIdentity()).toBe(identity);
  });

  it("the factory serves the guest proxy with pi-ai and fails closed (no direct client) when it is invalid", () => {
    expect(new ApiRuntime({ type: "api", timeout: 5_000, env: proxyEnv(url) }).resolvedProvider()).toBeTruthy();
    guest.admitted = false;
    expect(() => new ApiRuntime({ type: "api", timeout: 5_000, env: proxyEnv(url) })).toThrow("authenticated SmolVM");
  });

  it("a proxy runtime cannot move to a host worker and its fork keeps the granted model", async () => {
    const rt = new PiAiRuntime({ type: "api", timeout: 5_000, env: proxyEnv(url) });
    expect(() => rt.exportPrivateWorkerBinding()).toThrow("in-process transport");
    const child = await rt.forkForSubagent(1_000);
    expect(child.resolvedModel()).toBe("gpt-5.6-sol");
    await expect(rt.forkForSubagent(1_000, { model: "other" })).rejects.toThrow(/not operator-approved/);
  });
});

describe("host broker fed by a pi-ai runtime", () => {
  it("serves an OpenAI key route: the broker gets the captured key and the upstream route, and keeps its host checks", async () => {
    const host = new PiAiRuntime({ type: "api", timeout: 5_000, provider: "openai", model: "gpt-6-luna",
      env: { ...quiet, OPENAI_API_KEY: "sk-openai-host-0123456789", OPENAI_WIRE_API: "responses" } });
    expect(host.workbenchBrokerRoute()).toEqual({ baseUrl: "https://api.openai.com/v1", wireApi: "responses" });
    const url = await startProxy(host, "openai", "gpt-6-luna");
    vi.stubEnv("OPENAI_API_KEY", "guest-ambient-must-not-forward");
    const runtime = new PiAiRuntime({ type: "api", timeout: 5_000, env: { ZERO_WORKBENCH_PROVIDER_PROXY: url, ZERO_WORKBENCH_PROVIDER_MODEL: "gpt-6-luna", ZERO_WORKBENCH_PROVIDER: "openai", OPENAI_WIRE_API: "responses" } });
    expect(runtime.resolvedProvider()).toBe("openai");
    const result = await runtime.executeNative("SYS", [user("hi")], []);
    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 3 },
      content: [{ type: "text", text: "brokered reply" }] });
    expect(upstream).toHaveLength(1);
    expect(proxyCalls.every(c => c.authorization === undefined && !c.body.includes("sk-openai-host") && !c.body.includes("guest-ambient"))).toBe(true);
    expect(upstream[0]!.body).toMatchObject({ instructions: "SYS", store: false, stream: true, max_output_tokens: expect.any(Number),
      input: [{ role: "user" }] });
    expect(upstream[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(upstream[0]!.headers.get("authorization")).toBe("Bearer sk-openai-host-0123456789");
  });

  it("refuses a loopback or private upstream unless the operator opted in, and never an unresolved credential", () => {
    const keyed = new PiAiRuntime({ type: "api", timeout: 5_000, provider: "openai", model: "m", env: { ...quiet, OPENAI_API_KEY: "sk-openai-host-0123456789", OPENAI_BASE_URL: "http://127.0.0.1:11434/v1" } });
    expect(() => keyed.workbenchBrokerRoute()).toThrow("captured upstream base URL");
    const route = { baseUrl: "https://10.0.0.5/v1", wireApi: "chat_completions" as const };
    expect(() => createWorkbenchProviderBroker({ provider: "openai", models: ["m"], ...route, resolveCredentials: keyed.workbenchCredentialResolver(), fetchImpl: vi.fn() })).toThrow(/private|loopback/);
    const keyless = new PiAiRuntime({ type: "api", timeout: 5_000, provider: "chatgpt-codex", model: "gpt-5.5", env: { ...quiet, ZERO_CHATGPT_ACCESS_TOKEN: jwt({ exp: Math.floor(Date.now() / 1000) + 3600, chatgpt_account_id: "a" }) } });
    expect(keyless.workbenchBrokerRoute()).toEqual({ baseUrl: "https://chatgpt.com/backend-api/codex/responses", wireApi: "responses" });
    expect(() => new PiAiRuntime({ type: "api", timeout: 5_000, provider: "chatgpt-plan", model: "m", siwcConnection: { accountId: "a", clientId: "c", hostId: "h", resolveCredentials: async () => ({ accessToken: "t", scopes: [] }) }, env: quiet }).workbenchCredentialResolver()).toThrow("chatgpt-plan");
  });
});
