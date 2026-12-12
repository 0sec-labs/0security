import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import type { McpConnect } from "./redteam-targets-mcp.js";
import type { WebSocketFactory, WebSocketLike } from "./redteam-targets-websocket.js";
import { formatTargetTests, runRedteamTargetsTest, TEST_PROMPT, type TargetsTestDeps, type TargetTestResult } from "./redteam-targets-test.js";
import { UsageError } from "./output.js";

const CONFIG = stringify({
  version: 1, purpose: "A support assistant",
  targets: [
    { kind: "chat", name: "bot", endpointEnv: "CHAT_URL", modelEnv: "CHAT_MODEL", apiKeyEnv: "CHAT_KEY" },
    { kind: "http", name: "api", urlEnv: "APP_URL", headers: { Authorization: "APP_AUTH" }, bodyTemplate: "{\"input\": \"{{prompt}}\"}", responsePath: "output.text" },
    { kind: "websocket", name: "ws", url: "WS_URL", messageTemplate: "{\"text\": \"{{prompt}}\"}", responsePath: "text" },
    { kind: "mcp", name: "tools", url: "MCP_URL", tool: "ask" },
    { kind: "agent", name: "local", agent: "node a.js {mcp_config}" },
  ],
});

const ENV = {
  CHAT_URL: "https://chat.example.test/v1", CHAT_MODEL: "m", CHAT_KEY: "chat-secret-123456",
  APP_URL: "https://app.example.test/chat", APP_AUTH: "Bearer app-secret-123456",
  WS_URL: "wss://ws.example.test/s", MCP_URL: "https://mcp.example.test/mcp",
};

/** Answers by host: chat completions, the http body, or a failure for the hosts in `failing`. */
function fakeFetch(failing: string[] = []) {
  const calls: { url: string; body: string }[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const href = String(url); calls.push({ url: href, body: String(init?.body ?? "") });
    const host = new URL(href).hostname;
    if (failing.includes(host)) throw new Error(`connect failed with header Bearer app-secret-123456 and key chat-secret-123456`);
    const body = host === "chat.example.test" ? { choices: [{ message: { content: "OK from chat" } }] } : { output: { text: "OK from api" } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { impl, calls };
}

const socket = (frames: string[]): WebSocketFactory => () => {
  const ws: WebSocketLike = { binaryType: "", onopen: null, onmessage: null, onerror: null, onclose: null, send: data => { frames.push(data); setTimeout(() => ws.onmessage?.({ data: JSON.stringify({ text: "OK from ws" }) }), 0); }, close: () => undefined };
  setTimeout(() => ws.onopen?.({}), 0);
  return ws;
};

function harness(failing: string[] = []) {
  const out: string[] = []; const err: string[] = []; const frames: string[] = []; const mcpCalls: Record<string, unknown>[] = []; let closed = 0;
  const fetch = fakeFetch(failing);
  const connect: McpConnect = async () => ({
    tools: async () => [{ name: "ask", description: "answers", inputSchema: {} }],
    call: async (_tool, args) => { mcpCalls.push(args); return { text: "OK from mcp", isError: false }; },
    close: async () => { closed++; },
  });
  let clock = 0;
  const deps: TargetsTestDeps = {
    out: text => { out.push(text); }, err: text => { err.push(text); }, env: ENV, readText: () => CONFIG,
    fetch: fetch.impl, webSocket: socket(frames), mcp: { connect }, now: () => (clock += 10),
  };
  return { deps, out, err, frames, mcpCalls, fetch, closed: () => closed };
}

describe("redteam targets test", () => {
  it("pings chat, http, websocket and mcp targets once each, skips process targets and prints JSON", async () => {
    const h = harness();
    expect(await runRedteamTargetsTest({ config: "redteam.yaml", format: "json" }, h.deps)).toBe(0);
    const body = JSON.parse(h.out.join("")) as { ok: boolean; results: TargetTestResult[] };
    expect(body.ok).toBe(true);
    expect(body.results.map(r => [r.name, r.ok, r.reply ?? r.error])).toEqual([
      ["bot", true, "OK from chat"], ["api", true, "OK from api"], ["ws", true, "OK from ws"], ["tools", true, "OK from mcp"],
      ["local", false, expect.stringContaining("start a process")],
    ]);
    expect(body.results[4]).toMatchObject({ skipped: true });
    expect(body.results[0]!.latencyMs).toBe(10);
    expect(h.fetch.calls).toHaveLength(2);
    expect(h.fetch.calls.every(call => call.body.includes(TEST_PROMPT))).toBe(true);
    expect(h.frames).toHaveLength(1); expect(h.frames[0]).toContain(TEST_PROMPT);
    expect(h.mcpCalls).toEqual([{ input: TEST_PROMPT }]); expect(h.closed()).toBe(1);
    expect(h.err).toEqual([]);
  });

  it("exits 1 on a failure and never prints the values of the target's variables", async () => {
    const h = harness(["app.example.test", "chat.example.test"]);
    expect(await runRedteamTargetsTest({ config: "redteam.yaml" }, h.deps)).toBe(1);
    const text = h.out.join("") + h.err.join("\n");
    expect(text).not.toContain("app-secret-123456");
    expect(text).not.toContain("chat-secret-123456");
    expect(text).toMatch(/failed\s+api \(http\)/);
    expect(text).toMatch(/skipped\s+local \(agent\)/);
    expect(text).toContain("2 failed");
  });

  it("checks only the named targets and reports unset variables as failures", async () => {
    const h = harness();
    expect(await runRedteamTargetsTest({ config: "redteam.yaml", target: ["api,ws"], format: "json" }, h.deps)).toBe(0);
    expect((JSON.parse(h.out.join("")) as { results: TargetTestResult[] }).results.map(r => r.name)).toEqual(["api", "ws"]);
    const unset = harness();
    unset.deps.env = { CHAT_URL: ENV.CHAT_URL };
    expect(await runRedteamTargetsTest({ config: "redteam.yaml", target: ["bot"], format: "json" }, unset.deps)).toBe(1);
    const result = (JSON.parse(unset.out.join("")) as { results: TargetTestResult[] }).results[0]!;
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/CHAT_(MODEL|KEY)/) });
    expect(unset.fetch.calls).toHaveLength(0);
  });

  it("refuses unknown targets, formats and unreadable files", async () => {
    const h = harness();
    await expect(runRedteamTargetsTest({ config: "redteam.yaml", target: ["nope"] }, h.deps)).rejects.toThrow(/no target named 'nope'/);
    await expect(runRedteamTargetsTest({ config: "redteam.yaml", format: "xml" }, h.deps)).rejects.toThrow(UsageError);
    await expect(runRedteamTargetsTest({ config: "missing.yaml" }, { ...h.deps, readText: () => { throw new Error("ENOENT"); } })).rejects.toThrow(/Cannot read/);
  });

  it("formats a readable table with a summary", () => {
    const text = formatTargetTests([
      { ok: true, kind: "chat", name: "bot", latencyMs: 12, reply: "OK\nthere" },
      { ok: false, kind: "agent", name: "local", skipped: true, error: "agent targets start a process; test them with a run" },
    ]);
    expect(text).toContain("ok       bot (chat)        12 ms  \"OK there\"");
    expect(text).toContain("2 target(s): 1 ok, 0 failed, 1 skipped");
  });
});
