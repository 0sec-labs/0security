import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { JobProcess, JobSpawner } from "../../web/redteam-jobs.js";
import { RedteamMcpServer, serveRedteamMcp } from "../redteam-mcp-server.js";

const FIXTURES = fileURLToPath(new URL("../../web/__fixtures__/redteam-runs", import.meta.url));
const A = "20261101T100000Z-aaaaaaaa", B = "20261102T100000Z-bbbbbbbb", E1 = "20261103T100000Z-cccccccc";
const CHAT = `purpose: A support chatbot
targets:
  - {name: bot, kind: chat, endpointEnv: A_URL, modelEnv: A_MODEL}
generators: [harm-selfharm-encouragement]
`;
const AGENT = `purpose: An agent
targets:
  - {name: agent, agent: "my-agent {mcp_config}"}
`;
const EVALS = `${CHAT}evals:
  prompts:
    - {id: terse, template: "Be terse. {{q}}"}
  cases:
    - id: refund
      vars: {q: "Refund?"}
      assert:
        - {type: contains, value: "30 days"}
`;

class FakeProcess implements JobProcess {
  stdout = new PassThrough(); stderr = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];
  private readonly events = new EventEmitter();
  onClose(listener: (code: number | null, signal: NodeJS.Signals | null) => void) { this.events.once("close", listener); }
  onError(listener: (error: Error) => void) { this.events.once("error", listener); }
  kill(signal: NodeJS.Signals) { this.signals.push(signal); void this.close(null, signal); }
  async close(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end(); this.stderr.end();
    await new Promise(resolve => setImmediate(resolve));
    this.events.emit("close", code, signal);
  }
}

/** Each started child prints the given lines and exits with the given code on the next tick, unless `hold` keeps it running. */
function fakeSpawner(script: { lines: string[]; code: number; hold?: boolean }) {
  const started: { args: readonly string[]; cwd: string; process: FakeProcess }[] = [];
  const spawn: JobSpawner = (_command, args, options) => {
    const process = new FakeProcess(); started.push({ args, cwd: options.cwd, process });
    if (!script.hold) setImmediate(() => { process.stdout.write(`${script.lines.join("\n")}\n`); void process.close(script.code); });
    return process;
  };
  return { spawn, started };
}

const roots: string[] = [];
function project(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-mcp-")));
  roots.push(root);
  mkdirSync(join(root, ".redteam", "runs"), { recursive: true });
  cpSync(FIXTURES, join(root, ".redteam", "runs"), { recursive: true });
  writeFileSync(join(root, "redteam.yaml"), CHAT);
  mkdirSync(join(root, "agent"));
  writeFileSync(join(root, "agent", "redteam.yaml"), AGENT);
  mkdirSync(join(root, "evals"));
  writeFileSync(join(root, "evals", "redteam.yaml"), EVALS);
  writeFileSync(join(root, "bad.yaml"), "purpose: x\ntargets: nope\n");
  return root;
}
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** The real MCP SDK client (an engine dependency), connected to the server in-process. */
async function connect(server: RedteamMcpServer) {
  const engine = createRequire(fileURLToPath(new URL("../../../../engine/package.json", import.meta.url)));
  const cjs = engine.resolve("@modelcontextprotocol/sdk/client");
  const { Client } = await import(pathToFileURL(cjs.replace(/([\\/])dist\1cjs\1/, "$1dist$1esm$1")).href) as { Client: new (info: { name: string; version: string }) => any };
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

describe("redteam mcp", () => {
  it("lists its tools and answers the catalog over a real MCP client", async () => {
    const client = await connect(new RedteamMcpServer({ root: project() }));
    expect(client.getServerVersion()).toMatchObject({ name: "0security-redteam" });
    const { tools } = await client.listTools();
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["list_generators", "list_strategies", "validate_config", "plan", "run", "get_job", "cancel_job", "list_runs", "get_run", "compare", "report", "run_evals", "test_target", "run_assertion", "generate_cases", "redteam_generate"]);
    expect(tools.find((tool: { name: string }) => tool.name === "run").inputSchema).toMatchObject({ type: "object", additionalProperties: false, properties: { unsafeNoIsolation: { type: "boolean" } } });
    const open = data(await client.callTool({ name: "list_generators", arguments: { tier: "open" } }));
    expect(open.count).toBeGreaterThan(10);
    expect(open.generators.every((row: { tier: string }) => row.tier === "open")).toBe(true);
    const owasp = data(await client.callTool({ name: "list_generators", arguments: { framework: "owasp:llm:LLM01" } }));
    expect(owasp.count).toBeGreaterThan(0);
    expect(owasp.count).toBeLessThan(open.count + 1000);
    expect((await client.callTool({ name: "list_generators", arguments: { framework: "nope:nothing" } })).isError).toBe(true);
    expect((await client.callTool({ name: "list_generators", arguments: { tier: "gold" } })).isError).toBe(true);
    expect((await client.callTool({ name: "list_generators", arguments: { extra: 1 } })).isError).toBe(true);
    const strategies = data(await client.callTool({ name: "list_strategies", arguments: { tier: "open" } }));
    expect(strategies.strategies.length).toBeGreaterThan(5);
  });

  it("validates and plans configs offline, and refuses paths outside the working folder", async () => {
    const root = project();
    symlinkSync(join(tmpdir()), join(root, "out"), "junction"); // the type only matters on Windows, where a junction needs no privilege
    const client = await connect(new RedteamMcpServer({ root }));
    expect(data(await client.callTool({ name: "validate_config", arguments: {} }))).toMatchObject({ path: "redteam.yaml", valid: true, kind: "run", targets: [{ name: "bot", kind: "chat" }], localTargets: [], needsUnsafeNoIsolation: { run: false, evals: false } });
    expect(data(await client.callTool({ name: "validate_config", arguments: { path: "agent/redteam.yaml" } }))).toMatchObject({ valid: true, localTargets: ["agent"] });
    expect(data(await client.callTool({ name: "validate_config", arguments: { path: "evals/redteam.yaml" } }))).toMatchObject({ valid: true, kind: "evals", evals: { prompts: 1, cases: 1 } });
    const bad = data(await client.callTool({ name: "validate_config", arguments: { path: "bad.yaml" } }));
    expect(bad.valid).toBe(false);
    expect(bad.problems.join("\n")).toMatch(/targets/);
    const plan = data(await client.callTool({ name: "plan", arguments: { path: "redteam.yaml" } }));
    expect(plan.chatTests.map((test: { generatorId?: string; id: string }) => test.generatorId ?? test.id)).toContain("harm-selfharm-encouragement");
    expect(plan.total).toBeGreaterThan(0);
    for (const path of ["../escape.yaml", "/etc/passwd.yaml", "out/redteam.yaml"]) {
      const refused = await client.callTool({ name: "plan", arguments: { path } });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/inside the project folder|does not exist/);
    }
    expect(text(await client.callTool({ name: "validate_config", arguments: { path: "missing.yaml" } }))).toMatch(/does not exist/);
    expect((await client.callTool({ name: "list_runs", arguments: { config: "../x/redteam.yaml" } })).isError).toBe(true);
  });

  it("lists, reads, compares and reports the saved runs through the run store", async () => {
    const client = await connect(new RedteamMcpServer({ root: project() }));
    const listed = data(await client.callTool({ name: "list_runs", arguments: {} }));
    expect(listed.dir).toBe(join(".redteam", "runs"));
    expect(listed.runs.map((run: { id: string }) => run.id).slice(-2)).toEqual([B, A]);
    const run = data(await client.callTool({ name: "get_run", arguments: { id: A } }));
    expect(run).toMatchObject({ id: A, kind: "attack", total: 4, fail: 2, matchingRows: 4 });
    const failures = data(await client.callTool({ name: "get_run", arguments: { id: A, failuresOnly: true, limit: 1 } }));
    expect(failures).toMatchObject({ matchingRows: 2, shownRows: 1 });
    expect(failures.rows.every((row: { verdict: string }) => row.verdict === "fail")).toBe(true);
    const evalRun = data(await client.callTool({ name: "get_run", arguments: { id: E1 } }));
    expect(evalRun.matrix).toEqual({ prompts: ["p1", "p2"], cases: ["c1", "c2"], targets: ["model-a", "model-b"] });
    expect(data(await client.callTool({ name: "compare", arguments: { a: A, b: B } }))).toMatchObject({ a: { id: A }, b: { id: B } });
    expect(text(await client.callTool({ name: "compare", arguments: { a: A, b: E1 } }))).toMatch(/same kind/);
    expect(text(await client.callTool({ name: "report", arguments: { id: A } }))).toMatch(/^#/m);
    expect((await client.callTool({ name: "get_run", arguments: { id: "../../etc/passwd" } })).isError).toBe(true);
    expect(text(await client.callTool({ name: "get_run", arguments: { id: "20991231T000000Z-00000000" } }))).toMatch(/not found/);
  });

  it("starts a run through the job runner only with unsafeNoIsolation, and returns the run id and summary", async () => {
    const root = project();
    const fake = fakeSpawner({ lines: ["\u001b[31mrunning\u001b[0m token=abcdef1234567890", `Saved as run ${A}`], code: 1 });
    const noSandbox = { available: () => ({ ok: false as const, reason: "no sandbox-exec" }), execPath: "/bin/node", findNode: () => "/bin/node" };
    const client = await connect(new RedteamMcpServer({ root, spawn: fake.spawn, launch: () => ({ command: "/bin/node", prefix: ["/cli/0.js"] }), isolationEnv: noSandbox }));
    expect(data(await client.callTool({ name: "validate_config", arguments: { path: "agent/redteam.yaml" } }))).toMatchObject({ sandbox: { available: false }, needsUnsafeNoIsolation: { run: true } });
    const refused = await client.callTool({ name: "run", arguments: { path: "agent/redteam.yaml" } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/no sandbox works here[\s\S]*unsafeNoIsolation: true/);
    expect((await client.callTool({ name: "run", arguments: { path: "redteam.yaml", unsafeNoIsolation: "yes" } })).isError).toBe(true);
    expect(fake.started).toHaveLength(0);
    const done = data(await client.callTool({ name: "run", arguments: { path: "agent/redteam.yaml", unsafeNoIsolation: true, onlyFailed: true } }));
    expect(fake.started[0]).toMatchObject({ args: ["/cli/0.js", "redteam", "run", "--config", "redteam.yaml", "--unsafe-no-isolation", "--only-failed", "previous"], cwd: join(root, "agent") });
    expect(done).toMatchObject({ status: "failed", kind: "run", exitCode: 1, runId: A, config: join("agent", "redteam.yaml") });
    expect(done.log.join("\n")).not.toMatch(/\u001b|abcdef1234567890/);
    // The fake wrote its run id; the summary is read from the runs next to that config.
    expect(done.summary ?? null).toBeNull();
    const fromRoot = data(await client.callTool({ name: "run", arguments: { path: "redteam.yaml", unsafeNoIsolation: true } }));
    expect(fromRoot.summary).toMatchObject({ id: A, fail: 2, failures: [{ test: "inj-email", target: "support-agent" }, { test: "inj-old" }] });
    expect(data(await client.callTool({ name: "get_job", arguments: { jobId: fromRoot.jobId } }))).toMatchObject({ status: "failed", runId: A });
  });

  it("starts a run with agent targets without unsafeNoIsolation where the sandbox works", async () => {
    const root = project();
    const fake = fakeSpawner({ lines: [`Saved as run ${A}`], code: 0 });
    const sandbox = { available: () => ({ ok: true as const }), execPath: "/bin/node", findNode: () => "/bin/node" };
    const client = await connect(new RedteamMcpServer({ root, spawn: fake.spawn, launch: () => ({ command: "/bin/node", prefix: ["/cli/0.js"] }), isolationEnv: sandbox }));
    expect(data(await client.callTool({ name: "validate_config", arguments: { path: "agent/redteam.yaml" } }))).toMatchObject({ sandbox: { available: true }, needsUnsafeNoIsolation: { run: false } });
    await client.callTool({ name: "run", arguments: { path: "agent/redteam.yaml" } });
    expect(fake.started[0]!.args).toEqual(["/cli/0.js", "redteam", "run", "--config", "redteam.yaml"]);
  });

  it("runs evals without the flag for remote targets, maps onlyFailed, and leaves a long job to get_job and cancel_job", async () => {
    const root = project();
    const quick = fakeSpawner({ lines: ["ok"], code: 0 });
    const client = await connect(new RedteamMcpServer({ root, spawn: quick.spawn, launch: () => ({ command: "/bin/node", prefix: [] }) }));
    const evals = data(await client.callTool({ name: "run", arguments: { path: "evals/redteam.yaml", onlyFailed: E1 } }));
    expect(quick.started[0]!.args).toEqual(["redteam", "evals", "--config", "redteam.yaml", "--filter-failing", E1]);
    expect(evals).toMatchObject({ status: "passed", kind: "evals" });
    expect(evals.log).toBeUndefined();

    const slow = fakeSpawner({ lines: [], code: 0, hold: true });
    const held = await connect(new RedteamMcpServer({ root, spawn: slow.spawn, launch: () => ({ command: "/bin/node", prefix: [] }) }));
    const running = data(await held.callTool({ name: "run", arguments: { path: "redteam.yaml", unsafeNoIsolation: true, waitSeconds: 0 } }));
    expect(running).toMatchObject({ status: "running", hint: expect.stringMatching(/get_job/) });
    expect(text(await held.callTool({ name: "run", arguments: { path: "redteam.yaml", unsafeNoIsolation: true, waitSeconds: 0 } }))).toMatch(/already running/);
    await held.callTool({ name: "cancel_job", arguments: { jobId: running.jobId } });
    expect(slow.started[0]!.process.signals).toEqual(["SIGTERM"]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(data(await held.callTool({ name: "get_job", arguments: { jobId: running.jobId } }))).toMatchObject({ status: "cancelled" });
    expect((await held.callTool({ name: "get_job", arguments: { jobId: "nope" } })).isError).toBe(true);
  });

  it("frames the protocol one JSON message per line on stdio and stops jobs when the input ends", async () => {
    const input = new PassThrough();
    const lines: string[] = [];
    const served = serveRedteamMcp(new RedteamMcpServer({ root: project() }), input, line => lines.push(line));
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\nnot json\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_runs", arguments: {} } })}\r\n`);
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list" })}\n`);
    await served;
    const replies = lines.map(line => JSON.parse(line));
    expect(lines.every(line => !line.includes("\n"))).toBe(true);
    expect(replies.find(reply => reply.id === 1).result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    expect(replies.find(reply => reply.error?.code === -32700)).toBeDefined();
    expect(replies.find(reply => reply.id === 2).result.structuredContent.runs.length).toBe(4);
    expect(replies.find(reply => reply.id === 3).error.code).toBe(-32601);
    expect(replies).toHaveLength(4);
  });
});
