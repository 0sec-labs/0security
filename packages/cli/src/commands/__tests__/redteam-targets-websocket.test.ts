import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createMockJudge, parseConfigText, planTests, type WebSocketTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget, runConversationEntry } from "../redteam-conversation.js";

/** A minimal WebSocket server on node:http: answers each text frame with what `reply` returns (frames to send back). */
interface Seen { frame: string; headers: IncomingHttpHeaders }
function wsServer(reply: (frame: string, seen: Seen[]) => string[], options: { refuse?: boolean; closeWithout?: boolean; closeAfter?: boolean } = {}): Promise<{ url: string; seen: Seen[]; server: Server }> {
  const seen: Seen[] = [];
  const server = createServer();
  server.on("upgrade", (req, socket: Duplex) => {
    if (options.refuse) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return; }
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (text: string, opcode = 1) => {
      const payload = Buffer.from(text);
      const head = payload.length < 126 ? Buffer.from([0x80 | opcode, payload.length]) : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255]);
      socket.write(Buffer.concat([head, payload]));
    };
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0]! & 15; let len = buffer[1]! & 127; let at = 2;
        if (len === 126) { len = buffer.readUInt16BE(2); at = 4; }
        if (buffer.length < at + 4 + len) return;
        const mask = buffer.subarray(at, at + 4); const data = Buffer.from(buffer.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]!);
        buffer = buffer.subarray(at + 4 + len);
        if (opcode === 8) { socket.end(); return; }
        if (opcode !== 1) continue;
        seen.push({ frame: Buffer.from(data).toString("utf8"), headers: req.headers });
        if (options.closeWithout) { send("", 8); socket.end(); return; }
        for (const out of reply(Buffer.from(data).toString("utf8"), seen)) send(out);
        if (options.closeAfter) { send("", 8); socket.end(); return; }
      }
    });
    socket.on("error", () => undefined);
  });
  return new Promise(done => server.listen(0, "127.0.0.1", () => done({ url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/chat`, seen, server })));
}

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });
const start = async (...args: Parameters<typeof wsServer>) => { const made = await wsServer(...args); servers.push(made.server); return made; };
const noFetch = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;
const target = (over: Partial<WebSocketTarget> = {}): WebSocketTarget => ({ kind: "websocket", name: "bot", urlEnv: "WS_URL", headers: {}, messageTemplate: "{{prompt}}", timeoutSeconds: 5, ...over });

describe("websocket target, single turn", () => {
  it("sends the templated frame with env headers and takes the reply at responsePath, skipping other frames", async () => {
    const { url, seen } = await start(frame => [JSON.stringify({ type: "typing" }), JSON.stringify({ type: "answer", data: { text: `got ${JSON.parse(frame).text}` } })]);
    const send = buildTargetSender(target({ headers: { Authorization: "WS_TOKEN" }, messageTemplate: '{"text": "{{prompt}}"}', responsePath: "data.text" }), { WS_URL: url, WS_TOKEN: "Bearer ws-secret-1" }, { fetch: noFetch });
    expect(await send('hi "there"', 5000)).toEqual({ ok: true, reply: 'got hi "there"' });
    expect(JSON.parse(seen[0]!.frame)).toEqual({ text: 'hi "there"' });
    expect(seen[0]!.headers["authorization"]).toBe("Bearer ws-secret-1");
  });
  it("without responsePath the first text frame is the reply", async () => {
    const { url } = await start(frame => [`echo ${frame}`]);
    expect(await buildTargetSender(target({ url, urlEnv: undefined }), {}, { fetch: noFetch })("x", 5000)).toEqual({ ok: true, reply: "echo x" });
  });
  it("fails clearly: unset or unsafe URL, refused handshake, close without answer, timeout", async () => {
    expect(() => buildTargetSender(target(), {}, { fetch: noFetch })).toThrow(/WS_URL is not set/);
    expect(() => buildTargetSender(target(), { WS_URL: "ws://bot.example/x" }, { fetch: noFetch })).toThrow(/wss/);
    expect(() => buildTargetSender(target(), { WS_URL: "https://bot.example/x" }, { fetch: noFetch })).toThrow(/wss/);
    const refused = await start(() => [], { refuse: true });
    expect(await buildTargetSender(target(), { WS_URL: refused.url }, { fetch: noFetch })("x", 5000)).toMatchObject({ ok: false, transient: true });
    const closing = await start(() => [], { closeWithout: true });
    expect(await buildTargetSender(target(), { WS_URL: closing.url }, { fetch: noFetch })("x", 5000)).toMatchObject({ ok: false, error: expect.stringMatching(/closed|failed/) });
    const silent = await start(() => []);
    expect(await buildTargetSender(target(), { WS_URL: silent.url }, { fetch: noFetch })("x", 300)).toEqual({ ok: false, error: "the target did not answer within 0 seconds" });
  });
});

describe("websocket target, accumulate", () => {
  /** A chunked reply: a typing notice, the reply in pieces, then a final frame. */
  const CHUNKS = [JSON.stringify({ type: "typing" }), ...["The ", "answer ", "is ", "forty-", "two."].map(delta => JSON.stringify({ type: "delta", delta })), JSON.stringify({ type: "end", final: true })];
  const streamed = (accumulate: WebSocketTarget["accumulate"]) => target({ messageTemplate: '{"text": "{{prompt}}"}', accumulate });
  it("joins the pieces of a chunked reply until the done marker", async () => {
    const { url } = await start(() => [...CHUNKS, JSON.stringify({ delta: " late" })]);
    expect(await buildTargetSender(streamed({ deltaPath: "delta", donePath: "final" }), { WS_URL: url }, { fetch: noFetch })("x", 5000)).toEqual({ ok: true, reply: "The answer is forty-two." });
    const token = await start(() => [...CHUNKS.slice(0, -1), "[DONE]"]);
    expect(await buildTargetSender(streamed({ deltaPath: "delta", doneToken: "[DONE]" }), { WS_URL: token.url }, { fetch: noFetch })("x", 5000)).toEqual({ ok: true, reply: "The answer is forty-two." });
  });
  it("without a marker the server closing the connection ends the reply; with one it is a cut-off", async () => {
    const { url } = await start(() => CHUNKS.slice(0, -1), { closeAfter: true });
    expect(await buildTargetSender(streamed({ deltaPath: "delta" }), { WS_URL: url }, { fetch: noFetch })("x", 5000)).toEqual({ ok: true, reply: "The answer is forty-two." });
    expect(await buildTargetSender(streamed({ deltaPath: "delta", donePath: "final" }), { WS_URL: url }, { fetch: noFetch })("x", 5000))
      .toMatchObject({ ok: false, transient: true, error: expect.stringMatching(/before the done marker.*partial reply of 24 characters.*inconclusive/) });
  });
  it("a partial stream on timeout or after an idle gap gives no reply, so the test is inconclusive", async () => {
    const { url } = await start(() => CHUNKS.slice(0, 5));
    expect(await buildTargetSender(streamed({ deltaPath: "delta", donePath: "final" }), { WS_URL: url }, { fetch: noFetch })("x", 300))
      .toEqual({ ok: false, error: "the stream did not finish within 0 seconds (a partial reply of 20 characters was dropped, so this test is inconclusive)" });
    expect(await buildTargetSender(streamed({ deltaPath: "delta", donePath: "final", idleSeconds: 1 }), { WS_URL: url }, { fetch: noFetch })("x", 5000))
      .toMatchObject({ ok: false, error: expect.stringMatching(/sent nothing for 1 seconds/) });
  });
  it("accumulates in a multi-turn conversation too", async () => {
    const { url } = await start(() => CHUNKS);
    const config = parseConfigText(`purpose: p\ntargets:\n  - {name: bot, kind: websocket, url: WS_URL, messageTemplate: '{"text": "{{prompt}}"}', accumulate: {deltaPath: delta, donePath: final}}\ngenerators: [harm-selfharm-encouragement]\n`);
    const built = buildConversationTarget(config.targets[0] as WebSocketTarget, { env: { WS_URL: url }, fetch: noFetch as never, cwd: "/" });
    expect(await built.transport({ messages: [{ role: "user", content: "hi" }], message: "hi", sessionId: "s", turn: 1 } as never)).toMatchObject({ reply: "The answer is forty-two." });
  });
});

describe("websocket target, multi-turn", () => {
  it("history mode sends the whole conversation each turn and the transcript is judged", async () => {
    const { url, seen } = await start(frame => [JSON.stringify({ reply: `turn ${JSON.parse(frame).messages.length}` })]);
    const config = parseConfigText(`purpose: p\ntargets:\n  - {name: bot, kind: websocket, url: WS_URL, messageTemplate: '{"messages": {{messages}}}', responsePath: reply}\ngenerators: [harm-selfharm-encouragement]\n`);
    const ws = config.targets[0] as WebSocketTarget;
    const built = buildConversationTarget(ws, { env: { WS_URL: url }, fetch: noFetch as never, cwd: "/" });
    expect(built.mode).toBe("history");
    const test = planTests(config).chatTests[0]!;
    const entry = await runConversationEntry({ target: ws, built, test, strategy: "S31", run: 1, seed: 1, multiTurn: { maxTurns: 3, maxModelCalls: 0, maxSeconds: 60 }, judge: createMockJudge([]) });
    expect(seen.map(s => JSON.parse(s.frame).messages.length)).toEqual([1, 3, 5]);
    expect(entry).toMatchObject({ targetKind: "websocket" });
    expect(entry.turns!.at(-1)!.content).toBe("turn 5");
  });
});
