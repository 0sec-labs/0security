import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/schema.js";
import { StreamAccumulator, type StreamSpec } from "./stream.js";

const SSE = readFileSync(fileURLToPath(new URL("./__fixtures__/openai-chat-stream.sse", import.meta.url)), "utf8");
const OPENAI: StreamSpec = { format: "sse", deltaPath: "choices[0].delta.content", doneToken: "[DONE]" };
const cfg = (target: string) => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;
const problems = (text: string): string => { try { parseConfigText(text); return ""; } catch (e) { return e instanceof ConfigError ? e.message : String(e); } };
const HTTP = `name: a, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}", "stream": true}'`;

/** Feeds `text` in pieces of `size` characters, the way a network read can split it. */
const feedIn = (acc: StreamAccumulator, text: string, size: number) => { for (let at = 0; at < text.length && !acc.done; at += size) acc.feed(text.slice(at, at + size)); if (!acc.done) acc.end(); };

describe("StreamAccumulator", () => {
  it("preserves provider generation timing even when streamed usage arrives separately", () => {
    const acc = new StreamAccumulator(OPENAI, 10_000);
    feedIn(acc, 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"usage":{"completion_tokens":10,"completion_time":0.125}}\n\ndata: [DONE]\n\n', 3);
    expect(acc.usage).toMatchObject({ completion: 10, generationMs: 125 });
  });

  it("reassembles an OpenAI-style SSE stream however the bytes are split, with its usage", () => {
    for (const size of [1, 3, 17, 64, SSE.length]) {
      const acc = new StreamAccumulator(OPENAI, 10_000);
      feedIn(acc, SSE, size);
      expect(acc.text).toBe("The answer is forty-two.");
      expect(acc.done).toBe(true);
      expect(acc.usage).toEqual({ prompt: 12, completion: 7, total: 19 });
    }
  });
  it("handles CRLF line ends split between chunks and multi-line data", () => {
    const acc = new StreamAccumulator({ format: "sse", deltaPath: "t" }, 1000);
    for (const piece of ["data: {\"t\":\"a\"}\r", "\n\r\n", "event: x\r\ndata: {\"t\":\r\ndata: \"b\"}\r\n\r\n"]) acc.feed(piece);
    acc.end();
    expect(acc.text).toBe("ab");
  });
  it("stops at donePath, reads NDJSON, and dispatches a last event without a trailing blank line", () => {
    const done = new StreamAccumulator({ format: "ndjson", deltaPath: "message.content", donePath: "done" }, 1000);
    done.feed('{"message":{"content":"hel"},"done":false}\n{"message":{"content":"lo"},"done":false}\n{"done":true}\n{"message":{"content":"ignored"}}\n');
    expect(done).toMatchObject({ text: "hello", done: true });
    const tail = new StreamAccumulator({ format: "sse", deltaPath: "t" }, 1000);
    tail.feed('data: {"t":"x"}'); tail.end();
    expect(tail.text).toBe("x");
    expect(tail.needsMarker).toBe(false);
  });
  it("treats each websocket frame as one event and caps the reply", () => {
    const acc = new StreamAccumulator({ deltaPath: "delta", doneToken: "[END]" }, 5);
    acc.event('{"type":"typing"}'); acc.event('{"delta":"abc"}'); acc.event('{"delta":"def"}');
    expect(acc.error).toMatch(/larger than 5/);
    const ok = new StreamAccumulator({ deltaPath: "delta", doneToken: "[END]" }, 100);
    for (const frame of ['{"delta":"one "}', "not json", '{"delta":"two"}', "[END]", '{"delta":"late"}']) ok.event(frame);
    expect(ok).toMatchObject({ text: "one two", done: true, pieces: 2 });
  });
});

describe("stream config", () => {
  it("reads stream on http (format defaults to sse) and makes responsePath optional", () => {
    const config = parseConfigText(cfg(`{${HTTP}, stream: {deltaPath: 'choices[0].delta.content', doneToken: '[DONE]', idleSeconds: 10}}`));
    expect(config.targets[0]).toMatchObject({ kind: "http", responsePath: "choices[0].delta.content", stream: { format: "sse", deltaPath: "choices[0].delta.content", doneToken: "[DONE]", idleSeconds: 10 } });
    expect(parseConfigText(cfg(`{${HTTP}, responsePath: r, stream: {format: ndjson, deltaPath: d, donePath: done}}`)).targets[0]).toMatchObject({ responsePath: "r", stream: { format: "ndjson", donePath: "done" } });
  });
  it("refuses a bad stream block", () => {
    expect(problems(cfg(`{${HTTP}, stream: {format: chunked, deltaPath: d}}`))).toMatch(/stream.format/);
    expect(problems(cfg(`{${HTTP}, stream: {doneToken: x}}`))).toMatch(/stream.deltaPath: is required/);
    expect(problems(cfg(`{${HTTP}, stream: {deltaPath: d, idleSeconds: 0}}`))).toMatch(/idleSeconds/);
    expect(problems(cfg(`{${HTTP}, stream: {deltaPath: d, extra: 1}}`))).toMatch(/unknown key/);
    expect(problems(cfg(`{${HTTP}}`))).toMatch(/responsePath/);
  });
  it("reads accumulate on websocket and refuses format there, true, and responsePath alongside", () => {
    const config = parseConfigText(cfg("{name: w, kind: websocket, url: WS_URL, accumulate: {deltaPath: delta, donePath: final}}"));
    expect(config.targets[0]).toMatchObject({ kind: "websocket", accumulate: { deltaPath: "delta", donePath: "final" } });
    expect((config.targets[0] as { accumulate: object }).accumulate).not.toHaveProperty("format");
    expect(problems(cfg("{name: w, kind: websocket, url: WS_URL, accumulate: {deltaPath: d, format: sse}}"))).toMatch(/unknown key/);
    expect(problems(cfg("{name: w, kind: websocket, url: WS_URL, accumulate: true}"))).toMatch(/must be a map with deltaPath/);
    expect(problems(cfg("{name: w, kind: websocket, url: WS_URL, responsePath: r, accumulate: {deltaPath: d}}"))).toMatch(/not used with accumulate/);
  });
});
