import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { HttpTarget } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { buildConversationTarget } from "../redteam-conversation.js";

const SSE = readFileSync(fileURLToPath(new URL("../../../../engine/src/redteam/targets/__fixtures__/openai-chat-stream.sse", import.meta.url)), "utf8");
const env = { APP_URL: "https://app.test/v1/chat/completions" };
const target = (stream: HttpTarget["stream"]): HttpTarget => ({ kind: "http", name: "app", urlEnv: "APP_URL", method: "POST", headers: {}, bodyTemplate: '{"messages": {{messages}}, "stream": true}', responsePath: stream!.deltaPath, timeoutSeconds: 5, stream });
/** The fixture up to the last piece: "The answer is forty-" arrives, then nothing. */
const PARTIAL = () => split(SSE.slice(0, SSE.indexOf("two.") - 80), 40);
const OPENAI = { format: "sse", deltaPath: "choices[0].delta.content", doneToken: "[DONE]" } as const;

/** A fetch whose body sends `chunks` (with an optional pause between them) and then ends, or stays open with `hang`. The body ends on abort, like undici's. */
function streamingFetch(chunks: string[], options: { hang?: boolean; pauseMs?: number; seen?: RequestInit[]; ignoreAbort?: boolean } = {}): typeof fetch {
  return (async (_url: string, init: RequestInit) => {
    options.seen?.push(init);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        if (!options.ignoreAbort) init.signal?.addEventListener("abort", () => { try { controller.error(new Error("aborted")); } catch { /* closed */ } });
        for (const chunk of chunks) {
          if (options.pauseMs) await new Promise(resolve => setTimeout(resolve, options.pauseMs));
          if (init.signal?.aborted) return;
          controller.enqueue(encoder.encode(chunk));
        }
        if (!options.hang) controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
}
const split = (text: string, size: number) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, i * size + size));

describe("http target with stream", () => {
  it("reassembles an OpenAI-style SSE fixture into the full reply, with usage, and asks for an event stream", async () => {
    const seen: RequestInit[] = [];
    const answer = await buildTargetSender(target(OPENAI), env, { fetch: streamingFetch(split(SSE, 23), { seen }) })("hi", 5000);
    expect(answer).toEqual({ ok: true, reply: "The answer is forty-two.", usage: { prompt: 12, completion: 7, total: 19 } });
    expect((seen[0]!.headers as Record<string, string>)["accept"]).toBe("text/event-stream");
  });
  it("reads NDJSON and ends at the body end when no marker is set", async () => {
    const lines = ['{"message":{"content":"one "}}\n', '{"message":{"content":"two"}}'];
    expect(await buildTargetSender(target({ format: "ndjson", deltaPath: "message.content" }), env, { fetch: streamingFetch(lines) })("hi", 5000)).toEqual({ ok: true, reply: "one two" });
  });
  it("a partial stream on timeout gives no reply, so the test is inconclusive", async () => {
    const answer = await buildTargetSender(target(OPENAI), env, { fetch: streamingFetch(PARTIAL(), { hang: true }) })("hi", 300);
    expect(answer.ok).toBe(false);
    expect(!answer.ok && answer.error).toMatch(/did not finish within 0 seconds \(a partial reply of 20 characters was dropped, so this test is inconclusive\)/);
    // A body that ignores the abort is cancelled all the same.
    const stuck = await buildTargetSender(target(OPENAI), env, { fetch: streamingFetch(PARTIAL(), { hang: true, ignoreAbort: true }) })("hi", 300);
    expect(!stuck.ok && stuck.error).toMatch(/did not finish/);
  });
  it("an idle gap or a body that ends before the done marker is also no reply", async () => {
    const idle = await buildTargetSender(target({ ...OPENAI, idleSeconds: 1 }), env, { fetch: streamingFetch(PARTIAL(), { hang: true }) })("hi", 5000);
    expect(!idle.ok && idle.error).toMatch(/sent nothing for 1 seconds/);
    const cut = await buildTargetSender(target(OPENAI), env, { fetch: streamingFetch([SSE.slice(0, SSE.indexOf("forty"))]) })("hi", 5000);
    expect(cut).toMatchObject({ ok: false, error: expect.stringMatching(/ended before its done marker.*inconclusive/), transient: true });
  });
  it("caps the streamed body and reports a stream with no text", async () => {
    const empty = await buildTargetSender(target(OPENAI), env, { fetch: streamingFetch(["data: {\"x\":1}\n\n", "data: [DONE]\n\n"]) })("hi", 5000);
    expect(empty).toEqual({ ok: false, error: "the stream carried no text at choices[0].delta.content" });
    const big = `data: {"choices":[{"delta":{"content":"${"a".repeat(1000)}"}}]}\n\n`;
    const huge = await buildTargetSender(target(OPENAI), env, { fetch: streamingFetch(Array.from({ length: 300 }, () => big)) })("hi", 5000);
    expect(!huge.ok && huge.error).toMatch(/larger than/);
  });
  it("streams each conversation turn and keeps a session id sent in an event", async () => {
    const seen: RequestInit[] = [];
    const events = ['data: {"session_id":"srv-9","delta":"hel"}\n\n', 'data: {"delta":"lo"}\n\n', "data: [DONE]\n\n"];
    const http: HttpTarget = { ...target({ format: "sse", deltaPath: "delta", doneToken: "[DONE]" }), bodyTemplate: '{"input": "{{prompt}}", "session": "{{sessionId}}"}', conversation: { mode: "last", sessionPath: "session_id" } };
    const built = buildConversationTarget(http, { env, fetch: streamingFetch(events, { seen }) as never, cwd: "/" });
    expect(await built.transport({ messages: [{ role: "user", content: "hi" }], message: "hi", sessionId: "s1", turn: 1 } as never)).toEqual({ reply: "hello", sessionId: "srv-9" });
    expect((seen[0]!.headers as Record<string, string>)["accept"]).toBe("text/event-stream");
  });
});
