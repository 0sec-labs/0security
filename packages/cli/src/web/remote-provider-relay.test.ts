import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsoleSession, createWorkbenchProviderBroker } from "@0/engine";
import { osecDB } from "@0/engine/storage";
import { RemoteProviderRelayBroker } from "./remote-provider-relay.js";
import { supportsBoundedPiOutputCap } from "../commands/bounded-pi-text.js";
import { loadSession } from "../state/session-store.js";
import { ConsoleGateway } from "./console-gateway.js";
const brokers: RemoteProviderRelayBroker[] = [];
afterEach(() => { for (const broker of brokers.splice(0)) broker.dispose(); vi.restoreAllMocks(); });
function fixture() {
  const broker = new RemoteProviderRelayBroker({ epoch: "epoch-1" }); brokers.push(broker);
  const grant = broker.create({ epoch: "epoch-1", provider: "chatgpt-codex", models: ["gpt-6.1-sol"], model: "gpt-6.1-sol" });
  broker.bind(grant.id, "session-1");
  return { broker, grant };
}
const envelope = { provider: "chatgpt-codex" as const, model: "gpt-6.1-sol", body: JSON.stringify({ model: "gpt-6.1-sol", input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }], stream: true, store: false }) };
function respond(broker: RemoteProviderRelayBroker, grantId: string, request: { requestId: string; sessionId: string }, text = "Local account response") {
  const item = (status: string, content: unknown[]) => ({ type: "message", id: "m1", role: "assistant", status, content });
  // The pi-ai Responses parser builds content from the item events, so send the full event sequence a provider streams.
  const events = [
    { type: "response.created", response: { id: "r1", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: item("in_progress", []) },
    { type: "response.content_part.added", item_id: "m1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } },
    { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: item("completed", [{ type: "output_text", text }]) },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [item("completed", [{ type: "output_text", text }])], usage: { input_tokens: 5, output_tokens: 3 } } },
  ];
  const stream = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return broker.events(grantId, request.requestId, { epoch: "epoch-1", sessionId: request.sessionId, events: [{ kind: "headers", status: 200, contentType: "text/event-stream" }, { kind: "chunk", data: Buffer.from(stream).toString("base64") }, { kind: "end" }] });
}
describe("remote execution / local provider relay", () => {
  it("keeps an attached pump alive beyond the initial 30-minute lease but expires disconnected grants", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const { broker, grant } = fixture();
    for (let poll = 1; poll <= 4; poll++) {
      clock.mockReturnValue(1_800_000_000_000 + poll * 20 * 60_000);
      expect(() => broker.poll(grant.id)).not.toThrow();
    }
    expect(Date.parse(broker.status(grant.id).expiresAt)).toBe(Date.now() + 30 * 60_000);
    clock.mockReturnValue(Date.now() + 31 * 60_000);
    expect(() => broker.poll(grant.id)).toThrow("grant expired");
  });

  it("redelivers an unacknowledged poll response without duplicating inference after headers", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const { broker, grant } = fixture();
    const response = broker.request(grant.id, "session-1", envelope);
    const first = broker.poll(grant.id).requests[0]!;
    expect(broker.poll(grant.id).requests).toEqual([]);
    clock.mockReturnValue(Date.now() + 5001);
    expect(broker.poll(grant.id).requests[0]?.requestId).toBe(first.requestId);
    broker.events(grant.id, first.requestId, { epoch: "epoch-1", sessionId: "session-1", events: [{ kind: "headers", status: 200, contentType: "text/event-stream" }] });
    const accepted = await response;
    clock.mockReturnValue(Date.now() + 5001);
    expect(broker.poll(grant.id).requests).toEqual([]);
    broker.events(grant.id, first.requestId, { epoch: "epoch-1", sessionId: "session-1", events: [{ kind: "end" }] });
    await accepted.text();
  });

  it("streams a real runtime request through the queue and full Responses parser without remote fetch/auth", async () => {
    const { broker, grant } = fixture(); const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Remote inference must never fetch provider endpoints"));
    const runtime = broker.runtime(grant.id, "session-1");
    const pending = runtime.executeNative("System", [{ role: "user", content: [{ type: "text", text: "hello" }] }], []);
    let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
    await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
    expect(JSON.parse(request!.body).input).toBeDefined(); expect(request).toMatchObject({ grantId: grant.id, epoch: "epoch-1", sessionId: "session-1", model: "gpt-6.1-sol" });
    respond(broker, grant.id, request!); const result = await pending;
    expect(result.content).toContainEqual({ type: "text", text: "Local account response" }); expect(result.usage?.inputTokens).toBe(5); expect(fetch).not.toHaveBeenCalled();
    expect(runtime.connectionIdentity()).toBe(`relay:epoch-1:${grant.id}`);
    await expect(runtime.forkForSubagent(1000, { model: "not-granted" })).rejects.toThrow();
    expect(() => runtime.reconfigure({ provider: "anthropic" })).toThrow(/grant/);
  });
  it.each(["json", "stream", "truncated", "disconnect"] as const)("accounts for bounded Azure Chat through the credential-owning broker (%s)", async mode => {
    const streamed = mode !== "json";
    const complete = mode === "json" || mode === "stream";
    const broker = new RemoteProviderRelayBroker({ epoch: "epoch-1" });
    brokers.push(broker);
    const model = "DeepSeek-V4-Pro";
    const approval = { epoch: "epoch-1", provider: "azure", wireApi: "chat_completions", model, models: [model] } as const;
    expect(() => broker.create({ ...approval, models: [model, "other"] })).toThrow(/one qualified model/);
    const grant = broker.create({ ...approval, ...(streamed ? { azureChatSse: true } : {}) });
    const fetchImpl = vi.fn<typeof fetch>(async () => streamed ? new Response([
      { id: "chat-1", model, choices: [{ index: 0, delta: { content: "Retention summary" }, finish_reason: null }] },
      { id: "chat-1", model, choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
      { id: "chat-1", model, choices: [], usage: { prompt_tokens: 19, completion_tokens: 24 } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + (complete ? "data: [DONE]\n\n" : ""), { headers: { "content-type": "text/event-stream" } }) : Response.json({
      id: "chat-1", model, choices: [{ index: 0, message: { role: "assistant", content: "Retention summary" }, finish_reason: "length" }],
      usage: { prompt_tokens: 19, completion_tokens: 24 },
    }));
    const baseUrl = streamed ? "https://fixture.cognitiveservices.azure.com/openai/v1" : "https://fixture.openai.azure.com/openai/v1";
    const host = createWorkbenchProviderBroker({
      provider: "azure", models: [model], wireApi: "chat_completions", azureChatJson: true, azureChatSse: streamed,
      baseUrl, resolveCredentials: async () => ({ accessToken: "fixture-key" }), fetchImpl,
    });
    try {
      const sessionId = "azure-review";
      const runtime = broker.boundedRuntime(grant.id, sessionId, broker.runtime(grant.id, sessionId), 24);
      expect(supportsBoundedPiOutputCap("azure", runtime.resolvedWireApi(), runtime)).toBe(true);
      const result = runtime.executeNative("", [{ role: "user", content: [{ type: "text", text: "Summarize retention." }] }], []);
      let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
      await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
      expect(JSON.parse(request!.body)).toMatchObject({ model, max_tokens: 24, messages: expect.any(Array) });
      const streamFields = streamed ? { stream: true, stream_options: { include_usage: true } } : {};
      expect(JSON.parse(request!.body).stream).toBe(streamed ? true : undefined);
      expect(request!.body).not.toContain("fixture-key");
      expect(() => broker.request(grant.id, sessionId, { provider: "azure", model,
        body: JSON.stringify({ model, messages: [], max_tokens: 25, ...streamFields }) }, undefined, 24)).toThrow(/bounded output allowance/);
      expect(() => broker.request(grant.id, sessionId, { provider: "azure", model,
        body: JSON.stringify({ model, messages: [], max_tokens: 24, max_completion_tokens: 240, ...streamFields }) }, undefined, 24)).toThrow(/bounded output allowance/);
      const response = await host.request({ provider: "azure", model, body: request!.body });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${baseUrl}/chat/completions`,
        expect.objectContaining({ headers: expect.objectContaining({ "api-key": "fixture-key", Accept: streamed ? "text/event-stream" : "application/json" }) }));
      broker.events(grant.id, request!.requestId, { epoch: "epoch-1", sessionId, events: [
        { kind: "headers", status: response.status, contentType: response.headers.get("content-type") },
        { kind: "chunk", data: Buffer.from(await response.arrayBuffer()).toString("base64") },
        { kind: mode === "disconnect" ? "error" : "end" },
      ] });
      const outcome = await result;
      if (complete) expect(outcome).toMatchObject({ stopReason: "max_tokens", usage: { inputTokens: 19, outputTokens: 24 } });
      else expect(outcome.usage).toBeUndefined();
      expect(broker.poll(grant.id).requests).toHaveLength(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally { host.close(); }
  });

  it.each([false, true])("keeps streamed OpenAI Chat Completions bounded on the relay (cancel=%s)", async cancelled => {
    const broker = new RemoteProviderRelayBroker({ epoch: "epoch-1" });
    brokers.push(broker);
    const model = "gpt-4o-mini";
    const grant = broker.create({ epoch: "epoch-1", provider: "openai", wireApi: "chat_completions", model, models: [model] });
    const sessionId = "openai-chat-review";
    const runtime = broker.boundedRuntime(grant.id, sessionId, broker.runtime(grant.id, sessionId), 24);
    const abort = new AbortController();
    const pending = runtime.executeNative("Review the configuration.", [{ role: "user", content: [{ type: "text", text: "Summarize retention." }] }], [], undefined, abort.signal);
    let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
    await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
    const body = JSON.parse(request!.body);
    expect(body).toMatchObject({ model, stream: true, max_completion_tokens: 24, stream_options: { include_usage: true } });
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("store");
    for (const cap of [{ max_completion_tokens: 25 }, { max_tokens: 1 }, { max_output_tokens: 1 }]) {
      expect(() => broker.request(grant.id, sessionId, { provider: "openai", model, body: JSON.stringify({ ...body, ...cap }) }, undefined, 24)).toThrow(/bounded output allowance/);
    }
    expect(() => broker.request(grant.id, sessionId, { provider: "openai", model, body: JSON.stringify({ ...body, n: 2 }) }, undefined, 24)).toThrow(/Invalid granted Chat Completions/);
    if (cancelled) {
      abort.abort();
      expect(await pending).toMatchObject({ cancelled: true });
      expect(broker.poll(grant.id).cancelled).toContain(request!.requestId);
      expect(broker.poll(grant.id).requests).toEqual([]);
      return;
    }
    const fields = { id: "chatcmpl-relay", object: "chat.completion.chunk", created: 1700000000, model };
    const events = [
      { ...fields, choices: [{ index: 0, delta: { role: "assistant", content: "Retention summary" }, finish_reason: null }] },
      { ...fields, choices: [{ index: 0, delta: {}, finish_reason: "length" }] },
      { ...fields, choices: [], usage: { prompt_tokens: 31, completion_tokens: 24, total_tokens: 55 } },
    ];
    const payload = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }));
    const host = createWorkbenchProviderBroker({ provider: "openai", models: [model], wireApi: "chat_completions",
      baseUrl: "https://api.openai.com/v1", resolveCredentials: async () => ({ accessToken: "host-only-key" }), fetchImpl });
    try {
      const response = await host.request({ provider: "openai", model, body: request!.body });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("https://api.openai.com/v1/chat/completions",
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer host-only-key" }) }));
      expect(request!.body).not.toContain("host-only-key");
      broker.events(grant.id, request!.requestId, { epoch: "epoch-1", sessionId, events: [
        { kind: "headers", status: response.status, contentType: response.headers.get("content-type") },
        { kind: "chunk", data: Buffer.from(await response.arrayBuffer()).toString("base64") },
        { kind: "end" },
      ] });
      expect(await pending).toMatchObject({ stopReason: "max_tokens", usage: { inputTokens: 31, outputTokens: 24 } });
    } finally { host.close(); }
  });

  it.each([false, true])("enforces the Anthropic Messages relay cap and terminal receipt (cancel=%s)", async cancelled => {
    const broker = new RemoteProviderRelayBroker({ epoch: "epoch-1" });
    brokers.push(broker);
    const model = "claude-sonnet-4-6";
    expect(() => broker.create({ epoch: "epoch-1", provider: "anthropic", model, models: [model] })).toThrow(/requires Messages/);
    const grant = broker.create({ epoch: "epoch-1", provider: "anthropic", wireApi: "anthropic_messages", model, models: [model] });
    const sessionId = "anthropic-review";
    const runtime = broker.boundedRuntime(grant.id, sessionId, broker.runtime(grant.id, sessionId), 24);
    const abort = new AbortController();
    const pending = runtime.executeNative("Review this configuration.", [{ role: "user", content: [{ type: "text", text: "Summarize retention." }] }], [], undefined, abort.signal);
    let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
    await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
    const body = JSON.parse(request!.body);
    expect(body).toMatchObject({ model, stream: true, max_tokens: 24, messages: expect.any(Array) });
    for (const cap of [{ max_tokens: 25 }, { max_completion_tokens: 7 }, { max_output_tokens: 7 }]) {
      expect(() => broker.request(grant.id, sessionId, { provider: "anthropic", model, body: JSON.stringify({ ...body, ...cap }) }, undefined, 24)).toThrow(/bounded output allowance/);
    }
    if (cancelled) {
      abort.abort();
      expect(await pending).toMatchObject({ cancelled: true });
      expect(broker.poll(grant.id).cancelled).toContain(request!.requestId);
      return;
    }
    const receipt = [
      { type: "message_start", message: { id: "message-relay", type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 39, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Retention setting reviewed." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 24 } },
      { type: "message_stop" },
    ];
    const payload = receipt.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }));
    const host = createWorkbenchProviderBroker({ provider: "anthropic", models: [model], wireApi: "anthropic_messages",
      baseUrl: "https://api.anthropic.com", resolveCredentials: async () => ({ accessToken: "host-only-key" }), fetchImpl });
    try {
      const response = await host.request({ provider: "anthropic", model, body: request!.body });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith("https://api.anthropic.com/v1/messages",
        expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "host-only-key", "anthropic-version": "2023-06-01" }) }));
      expect(request!.body).not.toContain("host-only-key");
      broker.events(grant.id, request!.requestId, { epoch: "epoch-1", sessionId, events: [
        { kind: "headers", status: response.status, contentType: response.headers.get("content-type") },
        { kind: "chunk", data: Buffer.from(await response.arrayBuffer()).toString("base64") },
        { kind: "end" },
      ] });
      expect(await pending).toMatchObject({ stopReason: "max_tokens", usage: { inputTokens: 39, outputTokens: 24 } });
    } finally { host.close(); }
  });

  it("keeps operator cancellation terminal through the model runtime", async () => {
    const { broker, grant } = fixture(); const abort = new AbortController();
    const runtime = broker.runtime(grant.id, "session-1");
    const result = runtime.executeNative("", [{ role: "user", content: [{ type: "text", text: "hello" }] }], [], undefined, abort.signal);
    let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
    await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
    abort.abort(); expect((await result).cancelled).toBe(true);
    expect(broker.poll(grant.id).cancelled).toContain(request!.requestId);
    expect(broker.poll(grant.id).requests).toEqual([]);
  });
  it("enforces session, epoch, exact provider/model and no background storage", async () => {
    const { broker, grant } = fixture();
    expect(() => broker.bind(grant.id, "other-session")).toThrow(/another/);
    expect(() => broker.create({ epoch: "stale", provider: "chatgpt-codex", model: "gpt-6.1-sol", models: ["gpt-6.1-sol"] })).toThrow(/epoch/);
    expect(() => broker.request(grant.id, "session-1", { ...envelope, model: "other" })).toThrow(/grant/);
    expect(() => broker.request(grant.id, "session-1", { ...envelope, body: JSON.stringify({ model: envelope.model, input: [], store: true }) })).toThrow(/Responses/);
    const pending = broker.request(grant.id, "session-1", envelope); const rejected = pending.catch(error => error);
    const request = broker.poll(grant.id).requests[0]!;
    expect(() => broker.events(grant.id, request.requestId, { epoch: "wrong", sessionId: "session-1", events: [{ kind: "end" }] })).toThrow(/epoch/);
    broker.close(grant.id); expect(await rejected).toBeInstanceOf(Error);
  });
  it("reports non-draining bounded diagnostic metadata without request contents", async () => {
    const { broker, grant } = fixture();
    const pending = broker.request(grant.id, "session-1", envelope); const settled = pending.catch(error => error);
    const initial = broker.status(grant.id);
    expect(initial.pending).toHaveLength(1); expect(initial.pending[0]).toMatchObject({ delivered: false, headers: false, receivedBytes: 0, bufferedBytes: 0 });
    expect(JSON.stringify(initial)).not.toContain("hello"); expect(JSON.stringify(initial)).not.toContain(envelope.body);
    const next = broker.poll(grant.id).requests[0]!; expect(next.requestId).toBe(initial.pending[0].id);
    expect(broker.status(grant.id).pending[0].delivered).toBe(true);
    broker.close(grant.id); await settled;
  });
  it("propagates cancellation to the local pump and rejects late response data", async () => {
    const { broker, grant } = fixture(); const abort = new AbortController();
    const pending = broker.request(grant.id, "session-1", envelope, abort.signal); const rejected = pending.catch(error => error);
    const request = broker.poll(grant.id).requests[0]!; abort.abort();
    expect(await rejected).toBeInstanceOf(Error);
    expect(broker.poll(grant.id).cancelled).toContain(request.requestId);
    // A dropped poll response must not strand the request on the local host.
    expect(broker.poll(grant.id).cancelled).toContain(request.requestId);
    expect(() => respond(broker, grant.id, request)).toThrow(/pending/);
  });
  it.each(["chatgpt-codex", "openai", "azure"])("runs tool-free finding-impact review through the %s grant", async provider => {
    const broker = new RemoteProviderRelayBroker({ epoch: "epoch-1" }); brokers.push(broker);
    const grant = broker.create({ epoch: "epoch-1", provider, models: ["gpt-6.1-sol"], model: "gpt-6.1-sol" });
    const home = mkdtempSync(join(tmpdir(), "0-relay-impact-"));
    const dbPath = join(home, "engine.sqlite");
    const db = new osecDB(dbPath);
    try {
      db.createScan({ target: "source:./fixture", depth: "default", format: "json" }, "impact-scan");
      db.saveFinding("impact-scan", { id: "impact-finding", templateId: "fixture", title: "Retention window",
        description: "No configured retention duration.", severity: "low", category: "other", status: "discovered",
        evidence: { request: "Source review", response: "No duration" }, timestamp: Date.now() });
    } finally { db.close(); }
    const gateway = new ConsoleGateway({ homeDir: home, dbPath, remoteProviderRelays: broker,
      createSession: input => createConsoleSession({ ...input, runtime: broker.runtime(grant.id, input.scanId) }) });
    try {
      const session = gateway.create({ findingId: "impact-finding", findingIntent: "impact",
        modelSource: { kind: "local", grantId: grant.id }, webSearchEnabled: true });
      expect(session).toMatchObject({ role: "report", webSearchEnabled: false, runtime: { modelSource: "local" } });
      await gateway.send(session.id, "Explain business impact.");
      let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
      await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
      expect(request).toMatchObject({ sessionId: session.id, model: "gpt-6.1-sol", provider });
      const body = JSON.parse(request!.body);
      expect(body.tools ?? []).toEqual([]);
      expect(body).toMatchObject({ stream: true, store: false });
      if (provider !== "chatgpt-codex") expect(body.max_output_tokens).toBeGreaterThan(0);
      respond(broker, grant.id, request!, "Retention impact summarized.");
      await vi.waitFor(() => expect(gateway.get(session.id).lastOutcome).toMatchObject({ stopReason: "end_turn",
        assistantText: "Retention impact summarized.", usage: { inputTokens: 5, outputTokens: 3 } }));
      expect(broker.poll(grant.id).requests).toEqual([]);
    } finally { await gateway.closeAll(); rmSync(home, { recursive: true, force: true }); }
  });

  it("exposes local model ownership before the first turn and uses it in an actual gateway session", async () => {
    const broker = new RemoteProviderRelayBroker({ epoch: "epoch-1" }); brokers.push(broker);
    const grant = broker.create({ epoch: "epoch-1", provider: "chatgpt-codex", models: ["gpt-6.1-sol"], model: "gpt-6.1-sol" });
    const home = mkdtempSync(join(tmpdir(), "0-relay-gateway-"));
    const dbPath = join(home, "relay.sqlite");
    const gateway = new ConsoleGateway({ homeDir: home, dbPath, remoteProviderRelays: broker, createSession: input => createConsoleSession({ ...input, runtime: broker.runtime(grant.id, input.scanId) }) });
    try {
      const session = gateway.create({ modelSource: { kind: "local", grantId: grant.id } });
      expect(session.runtime).toMatchObject({ providerId: "chatgpt-codex", model: "gpt-6.1-sol", modelSource: "local", configured: true });
      await gateway.send(session.id, "hello");
      let request: ReturnType<typeof broker.poll>["requests"][number] | undefined;
      await vi.waitFor(() => { request = broker.poll(grant.id).requests[0]; expect(request).toBeDefined(); });
      respond(broker, grant.id, request!); await vi.waitFor(() => expect(gateway.get(session.id).session.status).toBe("ready"));
      expect(gateway.get(session.id).lastOutcome?.assistantText).toBe("Local account response");
      const saved = gateway.save(session.id);
      const retained = loadSession(saved.id, home)!;
      expect(retained.consoleState?.configuration?.modelSource).toBe("local");
      expect(JSON.stringify(retained)).not.toContain(grant.id);
      await gateway.closeAll();
      const createHostSession = vi.fn(() => { throw new Error("Must not fall back to remote credentials"); });
      const restarted = new ConsoleGateway({ homeDir: home, dbPath, remoteProviderRelays: broker, createSession: createHostSession });
      try {
        const resumed = await restarted.resume(saved.id);
        expect(resumed.runtime).toMatchObject({ modelSource: "local", configured: false });
        await expect(restarted.send(resumed.id, "continue")).rejects.toThrow(/Reconnect the local model source/);
        expect(createHostSession).not.toHaveBeenCalled();
      } finally { await restarted.closeAll(); }
    } finally { await gateway.closeAll(); rmSync(home, { recursive: true, force: true }); }
  });
});
