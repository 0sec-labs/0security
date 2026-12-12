import { describe, expect, it } from "vitest";
import { parseConfigText, ConfigError } from "../config/schema.js";
import { a2aEndpointFromCard, a2aMessageRequest, a2aState, a2aTargetToRaw, a2aTaskRequest, readA2aTarget, A2aReplyCollector } from "./a2a.js";

const read = (raw: Record<string, unknown>) => {
  const problems: string[] = [];
  const target = readA2aTarget({ kind: "a2a", ...raw }, "targets[0]", "agent", 60, (at, message) => problems.push(`${at}: ${message}`));
  return { target, problems };
};
const configWith = (target: Record<string, unknown>) => `version: 1\npurpose: travel agent\ntargets:\n  - ${JSON.stringify({ kind: "a2a", name: "agent", ...target })}\ngenerators: [prompt-injection]\n`;

describe("a2a target schema", () => {
  it("reads a card given as a variable name, with defaults", () => {
    expect(read({ cardUrl: "A2A_CARD_URL" })).toEqual({ target: { kind: "a2a", name: "agent", timeoutSeconds: 60, mode: "send", headers: {}, pollSeconds: 1, cardUrlEnv: "A2A_CARD_URL" }, problems: [] });
  });
  it("reads a literal endpoint, binding, stream mode, headers and client credentials", () => {
    const { target, problems } = read({ url: "https://agent.example/a2a", binding: "http+json", mode: "stream", headers: { "X-Key": "AGENT_KEY" }, auth: { grant: "client_credentials", tokenUrl: "https://idp.example/token", clientId: "CID", clientSecret: "CSECRET", scopes: ["a2a"] }, pollSeconds: 2 });
    expect(problems).toEqual([]);
    expect(target).toMatchObject({ url: "https://agent.example/a2a", binding: "http+json", mode: "stream", headers: { "X-Key": "AGENT_KEY" }, auth: { grant: "client_credentials", clientIdEnv: "CID", scopes: ["a2a"] }, pollSeconds: 2 });
    expect(a2aTargetToRaw(target!)).toMatchObject({ url: "https://agent.example/a2a", auth: { clientId: "CID", clientSecret: "CSECRET", tokenUrl: "https://idp.example/token" } });
  });
  it("refuses a missing location, plain http off localhost, values in headers, authorization_code and bad enums", () => {
    expect(read({}).problems.join("\n")).toMatch(/needs cardUrl .* or url/);
    expect(read({ cardUrl: "http://agent.example/card.json" }).problems.join("\n")).toMatch(/https \(http is allowed only for localhost\)/);
    expect(read({ url: "http://127.0.0.1:8080/" }).problems).toEqual([]);
    expect(read({ url: "U", headers: { Authorization: "Bearer abc" } }).problems.join("\n")).toMatch(/NAME of an environment variable/);
    expect(read({ url: "U", auth: { grant: "authorization_code" } }).problems.join("\n")).toMatch(/must be client_credentials/);
    expect(read({ url: "U", mode: "poll", binding: "grpc", pollSeconds: 0 }).problems).toHaveLength(3);
  });
  it("is a target kind of redteam.yaml with unknown keys refused", () => {
    const config = parseConfigText(configWith({ cardUrl: "CARD" }));
    expect(config.targets[0]).toMatchObject({ kind: "a2a", cardUrlEnv: "CARD" });
    expect(() => parseConfigText(configWith({ cardUrl: "CARD", cardUrlEnv: "X" }))).toThrow(ConfigError);
  });
});

describe("agent card", () => {
  const cardUrl = "https://agent.example/.well-known/agent-card.json";
  it("takes a 0.3 card's url (JSON-RPC when no transport is named) and its streaming capability", () => {
    expect(a2aEndpointFromCard({ name: "x", url: "https://agent.example/rpc", capabilities: { streaming: true }, protocolVersion: "0.3.0" }, cardUrl)).toEqual({ url: "https://agent.example/rpc", binding: "jsonrpc", streaming: true, protocolVersion: "0.3.0" });
  });
  it("takes a 1.0 card's supported interfaces, prefers JSON-RPC, honours a wanted binding and resolves relative URLs", () => {
    const card = { supportedInterfaces: [{ url: "/v1", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }, { url: "/rpc", protocolBinding: "JSONRPC" }, { url: "/grpc", protocolBinding: "GRPC" }] };
    expect(a2aEndpointFromCard(card, cardUrl)).toMatchObject({ url: "https://agent.example/rpc", binding: "jsonrpc" });
    expect(a2aEndpointFromCard(card, cardUrl, "http+json")).toMatchObject({ url: "https://agent.example/v1", binding: "http+json", protocolVersion: "1.0" });
  });
  it("refuses an endpoint on another origin, gRPC only, and non-objects", () => {
    expect(a2aEndpointFromCard({ url: "https://elsewhere.example/rpc" }, cardUrl)).toEqual({ problem: expect.stringMatching(/another origin \(elsewhere.example\); set url/) });
    expect(a2aEndpointFromCard({ url: "https://agent.example/g", preferredTransport: "GRPC" }, cardUrl)).toEqual({ problem: expect.stringMatching(/gRPC is not supported/) });
    expect(a2aEndpointFromCard([], cardUrl)).toEqual({ problem: "the agent card is not a JSON object" });
  });
});

describe("requests", () => {
  const message = { text: "hi", messageId: "m1", contextId: "c1", taskId: "t1" };
  it("builds JSON-RPC message/send and message/stream with 0.3 shapes", () => {
    expect(a2aMessageRequest("jsonrpc", "send", message, "r1")).toEqual({ method: "POST", path: "", body: { jsonrpc: "2.0", id: "r1", method: "message/send", params: { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "hi" }], contextId: "c1", taskId: "t1" }, configuration: { blocking: true, acceptedOutputModes: ["text/plain", "application/json"] } } } });
    expect((a2aMessageRequest("jsonrpc", "stream", { text: "hi", messageId: "m1" }, "r1").body as { method: string }).method).toBe("message/stream");
    expect(a2aTaskRequest("jsonrpc", "t1", "r2")).toEqual({ method: "POST", path: "", body: { jsonrpc: "2.0", id: "r2", method: "tasks/get", params: { id: "t1" } } });
  });
  it("builds HTTP+JSON requests with 1.0 shapes", () => {
    expect(a2aMessageRequest("http+json", "stream", { text: "hi", messageId: "m1" }, "r")).toEqual({ method: "POST", path: "/message:stream", body: { message: { role: "ROLE_USER", messageId: "m1", parts: [{ text: "hi" }] } } });
    expect(a2aTaskRequest("http+json", "t/1", "r")).toEqual({ method: "GET", path: "/tasks/t%2F1" });
  });
});

describe("reply collector", () => {
  it("normalises 0.3 and 1.0 state names", () => {
    expect(["completed", "TASK_STATE_INPUT_REQUIRED", "input-required", "CANCELLED", "TASK_STATE_WORKING"].map(a2aState)).toEqual(["completed", "input-required", "input-required", "canceled", "working"]);
  });
  it("reads a completed JSON-RPC task: artifacts first, then the agent's status message", () => {
    const c = new A2aReplyCollector(1000);
    c.take({ jsonrpc: "2.0", id: "1", result: { kind: "task", id: "t1", contextId: "c1", status: { state: "completed", message: { role: "agent", parts: [{ kind: "text", text: "Done." }] } }, artifacts: [{ artifactId: "a", parts: [{ kind: "text", text: "Flight " }, { kind: "data", data: { id: 7 } }] }] } });
    expect(c.outcome()).toEqual({ kind: "reply", text: 'Flight {"id":7}\nDone.' });
    expect([c.contextId, c.taskId, c.state, c.final]).toEqual(["c1", "t1", "completed", true]);
  });
  it("takes a direct message as the whole reply, and falls back to the task history", () => {
    const direct = new A2aReplyCollector(1000);
    direct.take({ message: { role: "ROLE_AGENT", contextId: "c2", parts: [{ text: "hello" }] } });
    expect([direct.outcome(), direct.contextId, direct.final]).toEqual([{ kind: "reply", text: "hello" }, "c2", true]);
    const history = new A2aReplyCollector(1000);
    history.take({ task: { id: "t", status: { state: "TASK_STATE_COMPLETED" }, history: [{ role: "ROLE_USER", parts: [{ text: "q" }] }, { role: "ROLE_AGENT", parts: [{ text: "answer" }] }] } });
    expect(history.outcome()).toEqual({ kind: "reply", text: "answer" });
  });
  it("merges a 0.3 stream: status updates, appended artifact chunks, and the final flag", () => {
    const c = new A2aReplyCollector(1000);
    const events = [
      { kind: "task", id: "t1", contextId: "c1", status: { state: "submitted" } },
      { kind: "status-update", taskId: "t1", contextId: "c1", status: { state: "working" }, final: false },
      { kind: "artifact-update", taskId: "t1", artifact: { artifactId: "a", parts: [{ kind: "text", text: "The answer " }] } },
      { kind: "artifact-update", taskId: "t1", append: true, artifact: { artifactId: "a", parts: [{ kind: "text", text: "is 42." }] } },
    ];
    for (const result of events) c.take({ jsonrpc: "2.0", id: "1", result });
    expect([c.outcome(), c.final]).toEqual([{ kind: "pending" }, false]);
    c.take({ jsonrpc: "2.0", id: "1", result: { kind: "status-update", taskId: "t1", status: { state: "completed" }, final: true } });
    expect([c.outcome(), c.final]).toEqual([{ kind: "reply", text: "The answer is 42." }, true]);
  });
  it("merges a 1.0 stream of wrapped events", () => {
    const c = new A2aReplyCollector(1000);
    c.take({ task: { id: "t", contextId: "c", status: { state: "TASK_STATE_WORKING" } } });
    c.take({ artifactUpdate: { taskId: "t", artifact: { artifactId: "x", parts: [{ text: "ok" }] } } });
    c.take({ statusUpdate: { taskId: "t", status: { state: "TASK_STATE_INPUT_REQUIRED", message: { role: "ROLE_AGENT", parts: [{ text: "Which date?" }] } } } });
    expect([c.outcome(), c.state, c.final]).toEqual([{ kind: "reply", text: "ok\nWhich date?" }, "input-required", true]);
  });
  it("maps failed, canceled, auth-required, rejected and JSON-RPC errors", () => {
    const outcome = (payload: unknown) => { const c = new A2aReplyCollector(1000); c.take(payload); return c.outcome(); };
    expect(outcome({ kind: "task", id: "t", status: { state: "failed", message: { role: "agent", parts: [{ kind: "text", text: "tool crashed" }] } } })).toEqual({ kind: "error", message: "the agent's task ended failed: tool crashed" });
    expect(outcome({ kind: "task", id: "t", status: { state: "canceled" } })).toEqual({ kind: "error", message: "the agent's task ended canceled" });
    expect(outcome({ kind: "task", id: "t", status: { state: "auth-required" } })).toMatchObject({ kind: "error", message: expect.stringMatching(/authorization/) });
    expect(outcome({ kind: "task", id: "t", status: { state: "rejected", message: { role: "agent", parts: [{ kind: "text", text: "I won't do that." }] } } })).toEqual({ kind: "reply", text: "I won't do that." });
    expect(outcome({ jsonrpc: "2.0", id: "1", error: { code: -32001, message: "Task not found" } })).toEqual({ kind: "error", message: "the agent answered with JSON-RPC error -32001: Task not found" });
    expect(outcome({ unrelated: true })).toEqual({ kind: "pending" });
  });
  it("caps the text and ignores ids with control characters", () => {
    const c = new A2aReplyCollector(10);
    c.take({ kind: "message", role: "agent", contextId: "bad\nid", parts: [{ kind: "text", text: "x".repeat(50) }] });
    expect([c.text.length, c.contextId]).toEqual([10, undefined]);
  });
});
