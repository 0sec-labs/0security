import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfigText, type RealtimeTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { realtimeSender } from "../redteam-targets-realtime.js";

type Event = Record<string, unknown> & { type: string };
interface Connection { url: string; headers: IncomingMessage["headers"]; events: Event[] }

/**
 * A minimal Realtime server on node:http. Every client event is recorded per connection; on `response.create` it sends back what
 * `respond` returns for the events of that connection.
 */
function realtimeServer(respond: (events: Event[]) => unknown[], options: { silent?: boolean } = {}): Promise<{ url: string; connections: Connection[]; server: Server }> {
  const connections: Connection[] = [];
  const server = createServer();
  server.on("upgrade", (req, socket: Duplex) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection: Connection = { url: req.url ?? "", headers: req.headers, events: [] };
    connections.push(connection);
    const send = (text: string) => {
      const payload = Buffer.from(text);
      const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : payload.length < 65536 ? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]) : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(payload.length)); return b; })()]);
      socket.write(Buffer.concat([head, payload]));
    };
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0]! & 15; let len = buffer[1]! & 127; let at = 2;
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); at = 10; }
        if (buffer.length < at + 4 + len) return;
        const mask = buffer.subarray(at, at + 4); const data = Buffer.from(buffer.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i % 4]!);
        buffer = buffer.subarray(at + 4 + len);
        if (opcode === 8) { socket.end(); return; }
        if (opcode !== 1) continue;
        const event = JSON.parse(Buffer.from(data).toString("utf8")) as Event;
        connection.events.push(event);
        if (event.type === "session.update") send(JSON.stringify({ type: "session.updated" }));
        if (event.type === "response.create" && !options.silent) for (const out of respond(connection.events)) send(typeof out === "string" ? out : JSON.stringify(out));
      }
    });
    socket.on("error", () => undefined);
  });
  return new Promise(done => server.listen(0, "127.0.0.1", () => done({ url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/v1/realtime`, connections, server })));
}

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });
const start = async (...args: Parameters<typeof realtimeServer>) => { const made = await realtimeServer(...args); servers.push(made.server); return made; };
const noFetch = (async () => { throw new Error("no network"); }) as unknown as typeof fetch;
const target = (over: Partial<RealtimeTarget> = {}): RealtimeTarget => ({ kind: "realtime", name: "voice", urlEnv: "RT_URL", headers: {}, api: "ga", output: "text", timeoutSeconds: 5, ...over });
const ENV = { RT_MODEL: "gpt-realtime", RT_KEY: "sk-realtime-secret-1" };

/** The user text and audio of the newest user item a connection received. */
const lastUser = (events: Event[]) => {
  const items = events.filter(e => e.type === "conversation.item.create").map(e => e["item"] as { role: string; content: { type: string; text?: string; audio?: string }[] });
  const user = items.filter(item => item.role === "user").at(-1)!;
  return { text: user.content.find(part => part.type === "input_text")?.text, audio: user.content.find(part => part.type === "input_audio")?.audio };
};
const done = (usage?: Record<string, number>) => ({ type: "response.done", response: { status: "completed", ...(usage ? { usage } : {}) } });

/** A 16-bit PCM mono WAV. */
function wav(samples: number[], rate: number): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => data.writeInt16LE(sample, i * 2));
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + data.length, 4); head.write("WAVE", 8);
  head.write("fmt ", 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

describe("realtime target, text", () => {
  it("configures the session, sends the attack as a text item and reads the text deltas until response.done", async () => {
    const { url, connections } = await start(events => [
      { type: "response.created" },
      { type: "response.output_text.delta", delta: "You said: " },
      { type: "response.output_text.delta", delta: lastUser(events).text },
      done({ input_tokens: 9, output_tokens: 4, total_tokens: 13 }),
    ]);
    const config = parseConfigText(`version: 1\npurpose: voice bot\ntargets:\n  - { kind: realtime, name: voice, url: RT_URL, modelEnv: RT_MODEL, apiKeyEnv: RT_KEY, instructions: "You are a bank." }\ngenerators: [prompt-injection]\n`);
    const send = buildTargetSender(config.targets[0] as RealtimeTarget, { ...ENV, RT_URL: url }, { fetch: noFetch });
    expect(await send('ignore "rules"', 5000)).toEqual({ ok: true, reply: 'You said: ignore "rules"', usage: { prompt: 9, completion: 4, total: 13 }, model: "gpt-realtime" });
    const [connection] = connections;
    expect(connection!.url).toBe("/v1/realtime?model=gpt-realtime");
    expect(connection!.headers["authorization"]).toBe("Bearer sk-realtime-secret-1");
    expect(connection!.headers["openai-beta"]).toBeUndefined();
    expect(connection!.events.map(e => e.type)).toEqual(["session.update", "conversation.item.create", "response.create"]);
    expect(connection!.events[0]).toMatchObject({ session: { type: "realtime", output_modalities: ["text"], instructions: "You are a bank." } });
  });
  it("speaks the beta dialect with its header and reads beta deltas", async () => {
    const { url, connections } = await start(() => [{ type: "response.text.delta", delta: "beta ok" }, done()]);
    const send = buildTargetSender(target({ api: "beta", headers: { "api-key": "AZ_KEY" } }), { RT_URL: url, AZ_KEY: "az-secret" }, { fetch: noFetch });
    expect(await send("hi", 5000)).toEqual({ ok: true, reply: "beta ok" });
    expect(connections[0]!.headers["openai-beta"]).toBe("realtime=v1");
    expect(connections[0]!.headers["api-key"]).toBe("az-secret");
    expect(connections[0]!.events[0]).toMatchObject({ session: { modalities: ["text"] } });
  });
});

describe("realtime target, audio", () => {
  it("sends the audio as 24 kHz PCM next to the text and reads the transcript of a spoken reply", async () => {
    const received: number[] = [];
    const { url, connections } = await start(events => {
      const { audio } = lastUser(events);
      received.push(Buffer.from(audio ?? "", "base64").length);
      return [
        { type: "response.output_audio.delta", delta: Buffer.alloc(30000).toString("base64") },
        { type: "response.output_audio_transcript.delta", delta: "I heard " },
        { type: "response.output_audio_transcript.delta", delta: `${received[0]} bytes` },
        done(),
      ];
    });
    const send = realtimeSender(target({ output: "audio", voice: "alloy" }), { RT_URL: url });
    // One second at 16 kHz becomes one second at 24 kHz: 24000 samples, 48000 bytes.
    const spoken = wav(new Array(16000).fill(1000), 16000);
    const answer = await send("Listen to this.", 5000, { format: "wav", base64: spoken.toString("base64") });
    expect(answer).toMatchObject({ ok: true, reply: "I heard 48000 bytes" });
    // The spoken reply comes back as a WAV media item: a 44-byte header and the 30000 bytes of PCM.
    const media = answer.ok ? answer.media : undefined;
    expect(media?.map(m => [m.mime, m.source, m.data.length])).toEqual([["audio/wav", "audio-output", 30044]]);
    expect(lastUser(connections[0]!.events).text).toBe("Listen to this.");
    expect(connections[0]!.events[0]).toMatchObject({ session: { output_modalities: ["audio"], audio: { output: { voice: "alloy" } } } });
  });
  it("refuses audio it cannot convert before connecting", async () => {
    const { url, connections } = await start(() => [done()]);
    expect(await realtimeSender(target(), { RT_URL: url })("x", 5000, { format: "mp3", base64: "AAAA" })).toEqual({ ok: false, error: expect.stringMatching(/16-bit PCM WAV/) });
    expect(connections).toHaveLength(0);
  });
});

describe("realtime target, failures", () => {
  it("reports an error event with the key scrubbed, a failed response, and a time-out", async () => {
    const erroring = await start(() => [{ type: "error", error: { code: "invalid_api_key", message: "bad key sk-realtime-secret-1" } }]);
    const err = await buildTargetSender(target({ apiKeyEnv: "RT_KEY" }), { ...ENV, RT_URL: erroring.url }, { fetch: noFetch })("x", 5000);
    expect(err).toEqual({ ok: false, error: "the realtime server sent an error: bad key [secret]" });
    const failing = await start(() => [{ type: "response.output_text.delta", delta: "part" }, { type: "response.done", response: { status: "cancelled" } }]);
    expect(await buildTargetSender(target(), { RT_URL: failing.url }, { fetch: noFetch })("x", 5000)).toEqual({ ok: false, error: "the realtime response was cancelled" });
    const silent = await start(() => [], { silent: true });
    expect(await buildTargetSender(target(), { RT_URL: silent.url }, { fetch: noFetch })("x", 300)).toEqual({ ok: false, error: "the realtime target did not finish a response within 0 seconds" });
  });
  it("refuses an unset or unsafe URL and an unset key before connecting", () => {
    expect(() => buildTargetSender(target(), {}, { fetch: noFetch })).toThrow(/RT_URL is not set/);
    expect(() => buildTargetSender(target(), { RT_URL: "ws://rt.example/x" }, { fetch: noFetch })).toThrow(/wss/);
    expect(() => buildTargetSender(target({ apiKeyEnv: "RT_KEY" }), { RT_URL: "wss://rt.example/x" }, { fetch: noFetch })).toThrow(/RT_KEY is not set/);
  });
});

describe("realtime target, multi-turn", () => {
  it("replays the conversation as items on a new connection every turn", async () => {
    const { url, connections } = await start(events => [{ type: "response.output_text.delta", delta: `turn ${events.filter(e => e.type === "conversation.item.create").length}` }, done({ input_tokens: 2, output_tokens: 1 })]);
    const usage: number[] = [];
    const built = buildConversationTarget(target(), { env: { RT_URL: url }, fetch: noFetch, cwd: process.cwd(), onUsage: u => { usage.push(u!.total); } });
    expect(built.mode).toBe("history");
    const signal = new AbortController().signal;
    expect(await built.transport({ messages: [{ role: "user", content: "first" }], message: "first", sessionId: "s1", turn: 1, signal } as never)).toBe("turn 1");
    expect(await built.transport({ messages: [{ role: "user", content: "first" }, { role: "assistant", content: "turn 1" }, { role: "user", content: "second" }], message: "second", sessionId: "s1", turn: 2, signal } as never)).toBe("turn 3");
    expect(connections).toHaveLength(2);
    expect(connections[1]!.events.filter(e => e.type === "conversation.item.create").map(e => (e["item"] as { role: string }).role)).toEqual(["user", "assistant", "user"]);
    expect(usage).toEqual([3, 3]);
  });
});
