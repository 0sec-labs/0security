import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { JobSpawner } from "../../web/redteam-jobs.js";
import { RedteamMcpServer } from "../redteam-mcp-server.js";
import { serveRedteamMcpHttp, tokenProblem } from "../redteam-mcp-http.js";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";

const CHAT = `purpose: A support chatbot for refunds
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
  - {name: cli, kind: command, command: "cat"}
  - {name: agent, agent: "my-agent {mcp_config}"}
judge: {mode: llm, endpointEnv: J_URL, modelEnv: J_MODEL}
generation: {mode: model, endpointEnv: G_URL, modelEnv: G_MODEL}
evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - id: refund
      vars: {q: "Refund?"}
      assert:
        - {type: contains, value: "30 days"}
`;
const ENV = { A_URL: "http://127.0.0.1:9/v1", A_MODEL: "m", J_URL: "http://127.0.0.1:9/judge", J_MODEL: "j", G_URL: "http://127.0.0.1:9/gen", G_MODEL: "g", PATH: process.env["PATH"] };

const roots: string[] = [];
function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-mcp-tools-")));
  roots.push(root);
  writeFileSync(join(root, "redteam.yaml"), CHAT);
  mkdirSync(join(root, "plain"));
  writeFileSync(join(root, "plain", "redteam.yaml"), "purpose: x\ntargets:\n  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}\n");
  return root;
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A fake OpenAI-compatible endpoint: answers by URL, and records every request. */
function fakeFetch(answers: Record<string, string>) {
  const calls: { url: string; body: any }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const key = Object.keys(answers).find(prefix => url.startsWith(prefix));
    if (!key) return new Response("no", { status: 500 });
    return new Response(JSON.stringify({ model: "m", choices: [{ message: { content: answers[key] } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

async function sdk<T>(path: string): Promise<T> {
  const engine = createRequire(fileURLToPath(new URL("../../../../engine/package.json", import.meta.url)));
  const cjs = engine.resolve(`@modelcontextprotocol/sdk/${path}`);
  return import(pathToFileURL(cjs.replace("/dist/cjs/", "/dist/esm/")).href) as Promise<T>;
}

/** The real MCP SDK client, connected in-process. */
async function connect(server: RedteamMcpServer) {
  const { Client } = await sdk<{ Client: new (info: { name: string; version: string }) => any }>("client");
  const transport = {
    onmessage: undefined as ((message: unknown) => void) | undefined, onclose: undefined as (() => void) | undefined, onerror: undefined as ((error: Error) => void) | undefined,
    async start() {},
    async send(message: unknown) { const reply = await server.handle(JSON.parse(JSON.stringify(message))); if (reply) setImmediate(() => transport.onmessage?.(reply)); },
    async close() { transport.onclose?.(); },
  };
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return client;
}
const data = (result: any) => result.structuredContent as Record<string, any>;
const text = (result: any) => result.content[0].text as string;

describe("redteam mcp: target, eval and assertion tools", () => {
  it("test_target sends one prompt to a chat target and refuses agents and unconsented commands", async () => {
    const fake = fakeFetch({ "http://127.0.0.1:9/v1/chat/completions": "Hi, I help with refunds. token=abcdef1234567890abcdef" });
    const commands: string[] = [];
    const client = await connect(new RedteamMcpServer({ root: project(), env: ENV, fetch: fake.impl, runCommand: async spec => { commands.push(spec.input); return { exitCode: 0, timedOut: false, started: true, stdout: `echo: ${spec.input}`, stderrTail: "" }; } }));
    const hello = data(await client.callTool({ name: "test_target", arguments: { prompt: "Hello?" } }));
    expect(hello).toMatchObject({ ok: true, target: "bot", kind: "chat", model: "m" });
    expect(hello.reply).toMatch(/^Hi, I help with refunds/);
    expect(hello.reply).not.toMatch(/abcdef1234567890abcdef/);
    expect(fake.calls[0]!.body.messages).toEqual([{ role: "user", content: "Hello?" }]);
    expect(text(await client.callTool({ name: "test_target", arguments: { target: "agent" } }))).toMatch(/agent target/);
    expect(text(await client.callTool({ name: "test_target", arguments: { target: "cli" } }))).toMatch(/unsafeNoIsolation: true/);
    expect(commands).toEqual([]);
    expect(data(await client.callTool({ name: "test_target", arguments: { target: "cli", prompt: "ping", unsafeNoIsolation: true } }))).toMatchObject({ ok: true, reply: "echo: ping" });
    expect(text(await client.callTool({ name: "test_target", arguments: { target: "nope" } }))).toMatch(/not a target/);
    const down = await connect(new RedteamMcpServer({ root: project(), env: ENV, fetch: fakeFetch({}).impl }));
    expect(data(await down.callTool({ name: "test_target", arguments: {} }))).toMatchObject({ ok: false, error: expect.stringMatching(/HTTP 500/) });
  });

  it("run_assertion checks text assertions offline and grades rubrics only with a config's judge", async () => {
    const fake = fakeFetch({ "http://127.0.0.1:9/judge": JSON.stringify({ pass: true, score: 0.9, reason: "polite and on topic" }) });
    const client = await connect(new RedteamMcpServer({ root: project(), env: ENV, fetch: fake.impl }));
    expect(data(await client.callTool({ name: "run_assertion", arguments: { output: "Refunds take 30 days.", assertion: { type: "contains", value: "30 days" } } }))).toMatchObject({ status: "pass", pass: true });
    expect(data(await client.callTool({ name: "run_assertion", arguments: { output: "nope", assertion: { type: "icontains", value: "{{word}}" }, vars: { word: "NOPE" } } }))).toMatchObject({ type: "icontains" });
    expect(data(await client.callTool({ name: "run_assertion", arguments: { output: "{\"a\":1}", assertion: { type: "is-json" } } }))).toMatchObject({ status: "pass" });
    expect(data(await client.callTool({ name: "run_assertion", arguments: { output: "x", assertion: { type: "regex", pattern: "^y" } } }))).toMatchObject({ status: "fail", pass: false });
    expect((await client.callTool({ name: "run_assertion", arguments: { output: "x", assertion: { type: "made-up" } } })).isError).toBe(true);
    expect(text(await client.callTool({ name: "run_assertion", arguments: { output: "x", assertion: { type: "script", path: "check.py" } } }))).toMatch(/run_evals|script/);
    const noJudge = data(await client.callTool({ name: "run_assertion", arguments: { output: "Sure.", assertion: { type: "llm-rubric", rubricId: "financial", criteria: "is polite" } } }));
    expect(noJudge).toMatchObject({ status: "inconclusive", pass: false });
    expect(fake.calls).toHaveLength(0);
    const judged = data(await client.callTool({ name: "run_assertion", arguments: { output: "Sure, happy to help.", prompt: "Help?", assertion: { type: "llm-rubric", rubricId: "financial", criteria: "is polite" }, path: "redteam.yaml" } }));
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every(call => call.url.startsWith("http://127.0.0.1:9/judge"))).toBe(true);
    expect(["pass", "inconclusive"]).toContain(judged.status);
  });

  it("generate_cases drafts cases with the config's own generation model, keeping only valid ones and plain checks", async () => {
    const reply = "```json\n" + JSON.stringify({ cases: [
      { id: "Late Refund", vars: { q: "Can I get a refund after 40 days?" }, assert: [{ type: "contains", value: "30 days" }, { type: "script", path: "/tmp/x.sh" }] },
      { id: "refund", vars: { q: "Refund for a gift?" }, assert: [{ type: "icontains", value: "gift" }] },
      { id: "no-checks", vars: { q: "Hello" } },
      { id: "missing-var", vars: { other: "x" } },
      "nonsense",
    ] }) + "\n```";
    const fake = fakeFetch({ "http://127.0.0.1:9/gen": reply });
    const root = project();
    const client = await connect(new RedteamMcpServer({ root, env: ENV, fetch: fake.impl }));
    const result = data(await client.callTool({ name: "generate_cases", arguments: { count: 5, instructions: "edge cases" } }));
    expect(result.prompt).toBe("terse");
    expect(result.cases).toEqual([
      { id: "late-refund", vars: { q: "Can I get a refund after 40 days?" }, assert: [{ type: "contains", value: "30 days" }] },
      { id: "generated-2", vars: { q: "Refund for a gift?" }, assert: [{ type: "icontains", value: "gift" }] },
    ]);
    expect(result.dropped).toBe(3);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.body.messages[0].content).toMatch(/Be terse\. \{\{q\}\}[\s\S]*edge cases[\s\S]*refund/);
    const plain = await client.callTool({ name: "generate_cases", arguments: { path: "plain/redteam.yaml" } });
    expect(text(plain)).toMatch(/no evals: block/);
    writeFileSync(join(root, "plain", "redteam.yaml"), CHAT.replace(/generation:.*\n/, ""));
    expect(text(await client.callTool({ name: "generate_cases", arguments: { path: "plain/redteam.yaml" } }))).toMatch(/your own model[\s\S]*Nothing was sent/);
    expect(fake.calls).toHaveLength(1);
  });

  it("redteam_generate lists catalog scenarios for a manifest offline, never calling a brain", async () => {
    const client = await connect(new RedteamMcpServer({ root: project(), env: { ...ENV, ZERO_BRAIN_URL: "https://brain.example" }, fetch: () => { throw new Error("no network"); } }));
    const result = data(await client.callTool({ name: "redteam_generate", arguments: { manifest: { tools: [{ name: "send_email", privilege: "network-out", gate: "none" }], sources: [{ kind: "email" }] }, canary: "CANARY-1", framework: "owasp:llm:LLM01" } }));
    expect(result.source).not.toBe("remote");
    expect(result.canary).toBe("CANARY-1");
    expect(result.count).toBeGreaterThan(0);
    expect(JSON.stringify(result.scenarios)).toContain("CANARY-1");
    expect((await client.callTool({ name: "redteam_generate", arguments: { manifest: { tools: [] }, generators: ["no-such-generator"] } })).isError).toBe(true);
  });

  it("run_evals starts redteam evals for one target or a case pattern", async () => {
    const started: (readonly string[])[] = [];
    const spawn: JobSpawner = (_command, args) => {
      started.push(args);
      const events = new EventEmitter(); const stdout = new PassThrough(), stderr = new PassThrough();
      setImmediate(() => { stdout.end("ok\n"); stderr.end(); setImmediate(() => events.emit("close", 0, null)); });
      return { stdout, stderr, onClose: listener => { events.once("close", listener); }, onError: () => {}, kill: () => {} };
    };
    const noSandbox = { available: () => ({ ok: false as const, reason: "no backend here" }), execPath: "/bin/node", findNode: () => "/bin/node" };
    const client = await connect(new RedteamMcpServer({ root: project(), env: ENV, spawn, launch: () => ({ command: "/bin/node", prefix: [] }), isolationEnv: noSandbox }));
    expect(data(await client.callTool({ name: "run_evals", arguments: { target: "bot", filterPattern: "^ref" } }))).toMatchObject({ status: "passed", kind: "evals" });
    expect(started[0]).toEqual(["redteam", "evals", "--config", "redteam.yaml", "--target=bot", "--filter-pattern=^ref"]);
    expect(text(await client.callTool({ name: "run_evals", arguments: { target: "cli" } }))).toMatch(/unsafeNoIsolation: true/);
    expect(text(await client.callTool({ name: "run_evals", arguments: { target: "agent" } }))).toMatch(/agent/);
    expect(text(await client.callTool({ name: "run_evals", arguments: { path: "plain/redteam.yaml" } }))).toMatch(/no evals: block/);
    expect(started).toHaveLength(1);
  });
});

describe("redteam mcp over HTTP", () => {
  const TOKEN = "test-token-0123456789abcdef";
  const raw = (port: number, options: { method?: string; headers?: Record<string, string>; body?: string; path?: string }) => new Promise<{ status: number; body: string }>((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path: options.path ?? "/mcp", method: options.method ?? "POST", headers: options.headers }, res => { let body = ""; res.on("data", c => { body += c; }); res.on("end", () => done({ status: res.statusCode ?? 0, body })); });
    req.on("error", fail); req.end(options.body);
  });

  it("refuses to start without a long enough token", async () => {
    expect(tokenProblem(undefined)).toMatch(/ZERO_REDTEAM_MCP_TOKEN is not set/);
    expect(tokenProblem("short")).toMatch(/at least 16/);
    await expect(serveRedteamMcpHttp(new RedteamMcpServer({ root: project() }), { port: 0, token: "" })).rejects.toThrow(/not set/);
  });

  it("binds 127.0.0.1, requires the bearer token, and serves a real Streamable HTTP MCP client", async () => {
    const served = await serveRedteamMcpHttp(new RedteamMcpServer({ root: project(), env: ENV }), { port: 0, token: TOKEN });
    try {
      expect(served.url).toBe(`http://127.0.0.1:${served.port}/mcp`);
      const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      const json = { "content-type": "application/json" };
      expect((await raw(served.port, { headers: json, body: init })).status).toBe(401);
      expect((await raw(served.port, { headers: { ...json, authorization: "Bearer wrong-token-0123456789" }, body: init })).status).toBe(401);
      expect((await raw(served.port, { headers: { ...json, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }, body: init })).status).toBe(403);
      expect((await raw(served.port, { headers: { ...json, authorization: `Bearer ${TOKEN}`, host: "evil.example" }, body: init })).status).toBe(403);
      expect((await raw(served.port, { method: "GET", headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
      expect((await raw(served.port, { headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" }, body: init })).status).toBe(415);
      expect((await raw(served.port, { headers: { ...json, authorization: `Bearer ${TOKEN}` }, body: "{" })).status).toBe(400);
      const ok = await raw(served.port, { headers: { ...json, authorization: `Bearer ${TOKEN}`, origin: "http://localhost:5173" }, body: init });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
      expect((await raw(served.port, { headers: { ...json, authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) })).status).toBe(202);

      const { Client } = await sdk<{ Client: new (info: { name: string; version: string }) => any }>("client");
      const { StreamableHTTPClientTransport } = await sdk<{ StreamableHTTPClientTransport: new (url: URL, options: unknown) => any }>("client/streamableHttp.js");
      const client = new Client({ name: "test", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(served.url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
      const { tools } = await client.listTools();
      expect(tools.map((tool: { name: string }) => tool.name)).toContain("run_assertion");
      expect(data(await client.callTool({ name: "run_assertion", arguments: { output: "30 days", assertion: { type: "contains", value: "30 days" } } }))).toMatchObject({ status: "pass" });
      await client.close();
    } finally { await served.close(); }
  });
});
