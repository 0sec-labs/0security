/**
 * A terminal SSE event ends the turn even when the server keeps the socket open afterwards: the turn succeeds promptly
 * with its content and usage, with exactly one request (no stall, no replay, no second billing). A real HTTP server on
 * 127.0.0.1 holds the connection; the stall watchdog (set long here) must never be what ends the turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { PiAiRuntime } from "./runtime.js";
import { user } from "./wire-fixtures.js";
import { chatSse, messagesSse, responsesSse } from "./stream-fixtures.js";

let server: Server | undefined;
let sockets: Set<Socket>;
let requests: string[];
const origEnv = { ...process.env };

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (/_API_KEY$|_BASE_URL$|^OPENAI_|^ZERO_(MODEL|SELECTED_PROVIDER|FORCE_PROVIDER|LLM_)/.test(k)) delete process.env[k];
  process.env["ZERO_CODEX_AUTH_JSON_PATH"] = "/tmp/0-provider-test-no-auth.json";
  process.env["ZERO_SUPPRESS_PROVIDER_STARTUP_LOG"] = "1";
  // Far beyond the assertion below: only the terminal-event close can make the turn finish in time.
  process.env["ZERO_LLM_STREAM_IDLE_TIMEOUT_MS"] = "60000";
  process.env["ZERO_LLM_STREAM_EVENT_IDLE_TIMEOUT_MS"] = "60000";
  sockets = new Set(); requests = [];
});
afterEach(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  for (const key of Object.keys(process.env)) if (!(key in origEnv)) delete process.env[key];
  Object.assign(process.env, origEnv);
});

/** Serves `sse` on every POST and never ends the response. */
async function holdOpen(sse: () => Response): Promise<string> {
  const body = await sse().text();
  server = createServer((req, res) => {
    if (req.method !== "POST") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [], models: [] })); return; }
    requests.push(req.url ?? "");
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(body); /* no end(): the socket stays open */ });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const rt = (provider: string, model: string, env: Record<string, string>): PiAiRuntime =>
  new PiAiRuntime({ type: "api", timeout: 20_000, provider: provider as never, model, env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1", ZERO_LLM_FALLBACK: "", ZERO_LLM_STREAM_IDLE_TIMEOUT_MS: "60000", ZERO_LLM_STREAM_EVENT_IDLE_TIMEOUT_MS: "60000", ...env } });

async function expectPrompt(runtime: PiAiRuntime, text: string, usage: { inputTokens: number; outputTokens: number }): Promise<void> {
  const t0 = Date.now();
  const result = await runtime.executeNative("sys", [user("go")], []);
  expect(Date.now() - t0).toBeLessThan(8000);
  expect(result.error).toBeUndefined();
  expect(result.stopReason).toBe("end_turn");
  expect(JSON.stringify(result.content)).toContain(text);
  expect(result.usage).toMatchObject(usage);
  expect(requests).toHaveLength(1);
}

describe("terminal SSE event with the socket held open", () => {
  it("Responses: response.completed ends the turn", async () => {
    const origin = await holdOpen(() => responsesSse({ items: [{ type: "message", text: "done-responses" }], usage: { input_tokens: 11, output_tokens: 7 } }));
    await expectPrompt(rt("openai", "gpt-5.5", { OPENAI_API_KEY: "k", OPENAI_BASE_URL: `${origin}/v1`, OPENAI_WIRE_API: "responses" }), "done-responses", { inputTokens: 11, outputTokens: 7 });
  });

  it("chat completions: [DONE] ends the turn", async () => {
    const origin = await holdOpen(() => chatSse("done-chat", { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }));
    await expectPrompt(rt("openai", "gpt-5.5", { OPENAI_API_KEY: "k", OPENAI_BASE_URL: `${origin}/v1`, OPENAI_WIRE_API: "chat_completions" }), "done-chat", { inputTokens: 11, outputTokens: 7 });
  });

  it("Anthropic: message_stop ends the turn", async () => {
    const origin = await holdOpen(() => messagesSse([{ type: "text", text: "done-anthropic" }], "end_turn", { input_tokens: 11, output_tokens: 7 }));
    await expectPrompt(rt("anthropic", "claude-sonnet-4-6", { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: origin }), "done-anthropic", { inputTokens: 11, outputTokens: 7 });
  });
});
