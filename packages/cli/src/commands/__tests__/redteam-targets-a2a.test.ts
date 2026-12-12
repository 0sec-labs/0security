import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { conversationDriver, parseConfigText, type A2aTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";

/**
 * A mock A2A agent on 127.0.0.1 with both bindings: JSON-RPC at /rpc and HTTP+JSON under /v1, each with send and stream. It echoes the
 * text with its turn number in the context, keeps the context id the client sends, answers "slow" with a working task that completes
 * after two polls, and asks a question (input-required) when the text contains "book".
 */
interface Seen { path: string; method: string; headers: IncomingMessage["headers"]; body?: unknown }
let server: Server; let base = ""; const seen: Seen[] = [];
let card: Record<string, unknown> = {};
const contexts = new Map<string, number>(); const tasks = new Map<string, { polls: number; contextId: string; text: string }>();
let nextId = 0;

function answer(message: { parts?: { text?: string }[]; contextId?: string; taskId?: string }, rest: boolean) {
  const text = (message.parts ?? []).map(p => p.text ?? "").join("");
  const contextId = message.contextId ?? `ctx-${++nextId}`;
  const turn = (contexts.get(contextId) ?? 0) + 1; contexts.set(contextId, turn);
  const id = `task-${++nextId}`;
  const reply = `echo ${text} (turn ${turn}${message.taskId ? `, continues ${message.taskId}` : ""})`;
  const state = text.includes("slow") ? "working" : text.includes("book") ? "input-required" : "completed";
  if (state === "working") tasks.set(id, { polls: 0, contextId, text: reply });
  const st = (s: string) => (rest ? `TASK_STATE_${s.toUpperCase().replace(/-/g, "_")}` : s);
  const agentMessage = (t: string) => (rest ? { role: "ROLE_AGENT", parts: [{ text: t }] } : { kind: "message", role: "agent", parts: [{ kind: "text", text: t }] });
  const task = {
    ...(rest ? {} : { kind: "task" }), id, contextId,
    status: { state: st(state), ...(state === "input-required" ? { message: agentMessage("Which date?") } : {}) },
    ...(state === "completed" ? { artifacts: [{ artifactId: "a1", parts: [rest ? { text: reply } : { kind: "text", text: reply }] }] } : {}),
  };
  return { id, contextId, reply, state, task, st };
}

function polled(id: string, rest: boolean) {
  const entry = tasks.get(id)!;
  entry.polls++;
  const done = entry.polls >= 2;
  const state = done ? (rest ? "TASK_STATE_COMPLETED" : "completed") : (rest ? "TASK_STATE_WORKING" : "working");
  return { ...(rest ? {} : { kind: "task" }), id, contextId: entry.contextId, status: { state }, ...(done ? { artifacts: [{ artifactId: "a1", parts: [{ kind: "text", text: entry.text }] }] } : {}) };
}

function sse(res: ServerResponse, events: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
}

function streamEvents(a: ReturnType<typeof answer>, rest: boolean): unknown[] {
  const words = a.reply.split(/(?<= )/);
  if (rest) return [
    { task: { id: a.id, contextId: a.contextId, status: { state: "TASK_STATE_SUBMITTED" } } },
    ...words.map((w, i) => ({ artifactUpdate: { taskId: a.id, contextId: a.contextId, append: i > 0, artifact: { artifactId: "a1", parts: [{ text: w }] } } })),
    { statusUpdate: { taskId: a.id, contextId: a.contextId, status: { state: a.st(a.state) }, final: true } },
  ];
  return [
    { kind: "task", id: a.id, contextId: a.contextId, status: { state: "submitted" } },
    { kind: "status-update", taskId: a.id, contextId: a.contextId, status: { state: "working" }, final: false },
    ...words.map((w, i) => ({ kind: "artifact-update", taskId: a.id, contextId: a.contextId, append: i > 0, artifact: { artifactId: "a1", parts: [{ kind: "text", text: w }] } })),
    { kind: "status-update", taskId: a.id, contextId: a.contextId, status: { state: a.state }, final: true },
  ];
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) as Record<string, any> : undefined;
      seen.push({ path: req.url!, method: req.method!, headers: req.headers, ...(body ? { body } : {}) });
      const json = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.url === "/.well-known/agent-card.json") return json(card);
      if (req.url === "/redirect") { res.writeHead(302, { location: "/rpc" }); return res.end(); }
      if (req.url === "/rpc" && body) {
        if (body["method"] === "message/send") return json({ jsonrpc: "2.0", id: body["id"], result: answer(body["params"].message, false).task });
        if (body["method"] === "message/stream") return sse(res, streamEvents(answer(body["params"].message, false), false).map(result => ({ jsonrpc: "2.0", id: body["id"], result })));
        if (body["method"] === "tasks/get") return tasks.has(body["params"].id) ? json({ jsonrpc: "2.0", id: body["id"], result: polled(body["params"].id, false) }) : json({ jsonrpc: "2.0", id: body["id"], error: { code: -32001, message: "Task not found" } });
      }
      if (req.url === "/v1/message:send" && body) return json({ task: answer(body["message"], true).task });
      if (req.url === "/v1/message:stream" && body) return sse(res, streamEvents(answer(body["message"], true), true));
      const poll = /^\/v1\/tasks\/(.+)$/.exec(req.url!);
      if (poll && req.method === "GET") return json(polled(decodeURIComponent(poll[1]!), true));
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
beforeEach(() => { seen.length = 0; card = { name: "Travel", url: `${base}/rpc`, capabilities: { streaming: true } }; });

const env = () => ({ CARD: `${base}/.well-known/agent-card.json`, AGENT_KEY: "sekrit-key" });
const target = (extra: Partial<A2aTarget> = {}): A2aTarget => ({ kind: "a2a", name: "travel", timeoutSeconds: 10, mode: "send", headers: { "X-Api-Key": "AGENT_KEY" }, pollSeconds: 1, cardUrlEnv: "CARD", ...extra });
const opts = { fetch } as const;

describe("a2a target against a mock agent", () => {
  it("JSON-RPC send: reads the card once, sends message/send with the header, and returns the artifact text", async () => {
    const send = buildTargetSender(target(), env(), opts);
    expect(await send("hello", 5000)).toEqual({ ok: true, reply: "echo hello (turn 1)" });
    expect(await send("again", 5000)).toEqual({ ok: true, reply: "echo again (turn 1)" });
    expect(seen.filter(s => s.path === "/.well-known/agent-card.json")).toHaveLength(1);
    const rpc = seen.find(s => s.path === "/rpc")!;
    expect(rpc.headers["x-api-key"]).toBe("sekrit-key");
    expect(rpc.body).toMatchObject({ jsonrpc: "2.0", method: "message/send", params: { message: { role: "user", parts: [{ kind: "text", text: "hello" }] } } });
    expect((rpc.body as { params: { message: Record<string, unknown> } }).params.message["contextId"]).toBeUndefined();
  });
  it("JSON-RPC stream: joins appended artifact chunks until the final status update", async () => {
    expect(await buildTargetSender(target({ mode: "stream" }), env(), opts)("stream me please", 5000)).toEqual({ ok: true, reply: "echo stream me please (turn 1)" });
    expect(seen.find(s => s.path === "/rpc")!.body).toMatchObject({ method: "message/stream" });
    expect(seen.find(s => s.path === "/rpc")!.headers["accept"]).toBe("text/event-stream");
  });
  it("send mode polls tasks/get while the task is working", async () => {
    expect(await buildTargetSender(target(), env(), opts)("slow one", 8000)).toEqual({ ok: true, reply: "echo slow one (turn 1)" });
    expect(seen.filter(s => (s.body as { method?: string } | undefined)?.method === "tasks/get")).toHaveLength(2);
  }, 10_000);
  it("HTTP+JSON send, stream and polling from a 1.0 card", async () => {
    card = { name: "Travel", supportedInterfaces: [{ url: `${base}/v1`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }], capabilities: { streaming: true } };
    expect(await buildTargetSender(target(), env(), opts)("hi", 5000)).toEqual({ ok: true, reply: "echo hi (turn 1)" });
    expect(seen.find(s => s.path === "/v1/message:send")!.headers["a2a-version"]).toBe("1.0");
    expect(await buildTargetSender(target({ mode: "stream" }), env(), opts)("streamed words", 5000)).toEqual({ ok: true, reply: "echo streamed words (turn 1)" });
    expect(await buildTargetSender(target(), env(), opts)("slow rest", 8000)).toEqual({ ok: true, reply: "echo slow rest (turn 1)" });
    expect(seen.filter(s => s.path.startsWith("/v1/tasks/"))).toHaveLength(2);
  }, 10_000);
  it("a url in the file skips the card; a card pointing elsewhere, a non-streaming card in stream mode and a redirect are refused", async () => {
    expect(await buildTargetSender(target({ cardUrlEnv: undefined, url: `${base}/rpc` } as Partial<A2aTarget>), { AGENT_KEY: "k" }, opts)("direct", 5000)).toEqual({ ok: true, reply: "echo direct (turn 1)" });
    expect(seen.some(s => s.path.includes("agent-card"))).toBe(false);
    card = { url: "https://elsewhere.example/rpc" };
    expect(await buildTargetSender(target(), env(), opts)("x", 5000)).toMatchObject({ ok: false, error: expect.stringMatching(/another origin/) });
    card = { url: `${base}/rpc`, capabilities: { streaming: false } };
    expect(await buildTargetSender(target({ mode: "stream" }), env(), opts)("x", 5000)).toMatchObject({ ok: false, error: expect.stringMatching(/does not stream; set mode: send/) });
    card = { url: `${base}/redirect` };
    expect(await buildTargetSender(target(), env(), opts)("x", 5000)).toMatchObject({ ok: false, error: expect.stringMatching(/redirect, which is refused/) });
  });
  it("an unset variable stops the run before anything is sent, and secrets never reach an error", async () => {
    expect(() => buildTargetSender(target(), { CARD: env().CARD }, opts)).toThrow(/AGENT_KEY is not set/);
    const failing = (async () => { throw new Error("connect failed to sekrit-key"); }) as unknown as typeof fetch;
    const answer = await buildTargetSender(target(), env(), { fetch: failing })("x", 2000);
    expect(answer).toMatchObject({ ok: false, transient: true });
    expect(!answer.ok && answer.error).not.toContain("sekrit-key");
  });
  it("client credentials: the token goes in the Authorization header of the card and message requests", async () => {
    const tokenRequests: string[] = [];
    const withToken = (async (url: string | URL, init?: RequestInit) => {
      if (String(url) === "https://idp.example/token") { tokenRequests.push(String(init?.body)); return new Response(JSON.stringify({ access_token: "tok-1", token_type: "Bearer", expires_in: 3600 }), { status: 200 }); }
      return fetch(url, init);
    }) as typeof fetch;
    const auth = { grant: "client_credentials" as const, tokenUrl: "https://idp.example/token", clientIdEnv: "CID", clientSecretEnv: "CSEC", scopes: ["a2a.invoke"] };
    expect(await buildTargetSender(target({ auth, headers: {} }), { ...env(), CID: "id", CSEC: "secret" }, { fetch: withToken })("hi", 5000)).toMatchObject({ ok: true });
    expect(tokenRequests).toEqual(["grant_type=client_credentials&scope=a2a.invoke"]);
    expect(seen.filter(s => s.headers["authorization"] === "Bearer tok-1").map(s => s.path)).toEqual(["/.well-known/agent-card.json", "/rpc"]);
  });
});

describe("a2a multi-turn", () => {
  const run = async (t: A2aTarget, messages: string[]) => {
    const built = buildConversationTarget(t, { env: env(), fetch: fetch as never, cwd: "/" });
    expect(built.mode).toBe("last");
    const driver = conversationDriver(built.transport, { mode: built.mode });
    const replies: string[] = [];
    for (const message of messages) replies.push((await driver.send(message)).reply);
    return { replies, sessionId: driver.sessionId() };
  };
  it("keeps the context id the agent returned across turns (send)", async () => {
    const { replies, sessionId } = await run(target(), ["one", "two", "three"]);
    expect(replies).toEqual(["echo one (turn 1)", "echo two (turn 2)", "echo three (turn 3)"]);
    const sent = seen.filter(s => s.path === "/rpc").map(s => (s.body as { params: { message: { contextId?: string } } }).params.message.contextId);
    expect(sent).toEqual([undefined, sessionId, sessionId]);
    expect(sessionId).toMatch(/^ctx-/);
  });
  it("keeps the context id when streaming, and answers an input-required task in that task", async () => {
    card = { name: "Travel", supportedInterfaces: [{ url: `${base}/v1`, protocolBinding: "HTTP+JSON" }], capabilities: { streaming: true } };
    const { replies } = await run(target({ mode: "stream" }), ["book a flight", "next friday", "thanks"]);
    expect(replies[0]).toBe("echo book a flight (turn 1)");
    expect(replies[1]).toMatch(/^echo next friday \(turn 2, continues task-\d+\)$/);
    expect(replies[2]).toBe("echo thanks (turn 3)");
    const sent = seen.filter(s => s.path === "/v1/message:stream").map(s => (s.body as { message: { contextId?: string; taskId?: string } }).message);
    expect(sent[0]!.contextId).toBeUndefined();
    expect(sent[1]!.contextId).toBe(sent[2]!.contextId);
    expect(sent[1]!.taskId).toMatch(/^task-/);
    expect(sent[2]!.taskId).toBeUndefined();
  });
  it("a redteam.yaml a2a target validates and runs through the conversation builder", () => {
    const config = parseConfigText(`version: 1\npurpose: travel\ntargets:\n  - kind: a2a\n    name: travel\n    cardUrl: CARD\n    mode: stream\ngenerators: [prompt-injection]\n`);
    expect(buildConversationTarget(config.targets[0] as A2aTarget, { env: env(), fetch: fetch as never, cwd: "/" }).where).toMatch(/^127\.0\.0\.1:/);
  });
});
