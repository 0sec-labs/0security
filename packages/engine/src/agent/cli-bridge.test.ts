import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliBridge, CLI_BRIDGE_ROUTES, CLI_BRIDGE_TOKEN_ENV, CLI_BRIDGE_URL_ENV, type CliBridgeExecutor, type CliBridgeOptions } from "./cli-bridge.js";
import { ToolExecutor, getToolsForRole } from "./tools.js";
import { CORE_TOOL_NAMES, partitionForToolset } from "./toolset.js";
import type { ToolCall, ToolContext, ToolResult } from "./types.js";
import { WorkerPolicy } from "../workflow-execution-policy.js";
import { withWorkflowAuditExecutionPolicy } from "../workflow-execution-policy.js";

const bridges: CliBridge[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const bridge of bridges.splice(0)) await bridge.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

interface Recorded { call: ToolCall; bridge: boolean | undefined }
function stubExecutor(respond: (call: ToolCall) => ToolResult | Promise<ToolResult> = () => ({ success: true, output: { message: "ok" } })) {
  const calls: Recorded[] = [];
  const executor: CliBridgeExecutor = {
    async execute(call, opts) { calls.push({ call, bridge: opts?.bridge }); return respond(call); },
  };
  return { executor, calls };
}
async function start(executor: CliBridgeExecutor, options: CliBridgeOptions = {}): Promise<CliBridge> {
  const bridge = await CliBridge.start(executor, options);
  bridges.push(bridge);
  return bridge;
}
async function post(bridge: CliBridge, route: string, body: unknown = {}, token: string | null = bridge.token): Promise<{ status: number; json: any }> {
  const response = await fetch(`${bridge.url}/v1/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, json: JSON.parse((await response.text()).trim()) };
}

const finding = {
  title: "SQL injection in login", severity: "high", category: "sql-injection", description: "The query concatenates the username.",
  evidence_request: "POST /login user=' OR 1=1--", evidence_response: "200 with admin session", evidence_analysis: "db.query(`... ${user}`)",
};

describe("bridge authentication and scope", () => {
  it("rejects a missing, wrong or truncated token before any executor call", async () => {
    const { executor, calls } = stubExecutor();
    const bridge = await start(executor);
    expect((await post(bridge, "finding.add", finding, null)).status).toBe(401);
    expect((await post(bridge, "finding.add", finding, "nope")).status).toBe(401);
    expect((await post(bridge, "finding.add", finding, bridge.token.slice(0, -1))).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("gives every bridge its own token and endpoint, and a token reaches only its own executor", async () => {
    const a = stubExecutor(); const b = stubExecutor();
    const first = await start(a.executor); const second = await start(b.executor);
    expect(first.token).not.toBe(second.token);
    expect(first.url).not.toBe(second.url);
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await post(second, "finding.add", finding, first.token)).status).toBe(401);
    expect((await post(first, "finding.add", finding)).status).toBe(200);
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);
  });

  it("reaches only finding.* and agent.* routes, never another tool", async () => {
    const { executor, calls } = stubExecutor();
    const bridge = await start(executor);
    for (const route of ["bash", "bash.run", "str_replace", "web_search", "finding", "spawn_agent", "agent.run/../bash", "start_scan"]) {
      expect((await post(bridge, route, { command: "id" })).status, route).toBe(404);
    }
    expect(Object.keys(CLI_BRIDGE_ROUTES).every((route) => /^(finding|agent)\./.test(route))).toBe(true);
    expect(calls).toEqual([]);
    const response = await fetch(`${bridge.url}/v1/finding.add`, { method: "GET", headers: { Authorization: `Bearer ${bridge.token}` } });
    expect(response.status).toBe(405);
  });

  it("rejects a non-object or oversized body", async () => {
    const { executor } = stubExecutor();
    const bridge = await start(executor);
    expect((await post(bridge, "finding.add", "[1]")).status).toBe(400);
    expect((await post(bridge, "finding.add", "not json")).status).toBe(400);
    expect((await post(bridge, "finding.add", { title: "x".repeat(3 * 1024 * 1024) })).status).toBe(413);
  });

  it("stops answering when the agent ends", async () => {
    const { executor } = stubExecutor();
    const bridge = await start(executor);
    await bridge.close();
    await expect(post(bridge, "finding.add", finding)).rejects.toThrow();
  });

  it("exposes the url and token under the documented variable names", async () => {
    const { executor } = stubExecutor();
    const bridge = await start(executor);
    expect(bridge.env).toEqual({ [CLI_BRIDGE_URL_ENV]: bridge.url, [CLI_BRIDGE_TOKEN_ENV]: bridge.token });
    expect(new URL(bridge.url).hostname).toBe("127.0.0.1");
    expect(CLI_BRIDGE_URL_ENV).toBe("ZERO_ENGINE_URL");
    expect(CLI_BRIDGE_TOKEN_ENV).toBe("ZERO_AGENT_TOKEN");
  });

  it("answers 403 for a family this agent may not use and for a tool its policy leaves out", async () => {
    const { executor, calls } = stubExecutor();
    const noAgents = await start(executor, { allow: { agent: false } });
    expect((await post(noAgents, "agent.run", { task: "x" })).status).toBe(403);
    expect((await post(noAgents, "finding.add", finding)).status).toBe(200);
    const bashOnly = await start(executor, { allowedTools: () => ["bash"] });
    expect((await post(bashOnly, "finding.add", finding)).status).toBe(403);
    expect((await post(bashOnly, "agent.list")).status).toBe(403);
    const withFinding = await start(executor, { allowedTools: () => ["bash", "finding"] });
    expect((await post(withFinding, "finding.add", finding)).status).toBe(200);
    expect((await post(withFinding, "agent.list")).status).toBe(403);
    expect(calls).toHaveLength(2);
  });
});

describe("finding routes", () => {
  it.each(["policy", "cancel"] as const)("rechecks %s before dispatching a queued finding", async reason => {
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const controller = new AbortController();
    let allowed = ["finding"];
    const allowedTools = vi.fn(() => allowed);
    const { executor, calls } = stubExecutor(async call => {
      if (call.arguments.title === "First fixture finding") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return { success: true, output: { message: "saved" } };
    });
    const bridge = await start(executor, { allowedTools, signal: controller.signal });
    const first = post(bridge, "finding.add", { ...finding, title: "First fixture finding" });
    let queued: ReturnType<typeof post> | undefined;
    try {
      await firstStarted.promise;
      const checksBeforeQueue = allowedTools.mock.calls.length;
      queued = post(bridge, "finding.add", { ...finding, title: "Queued fixture finding" });
      await vi.waitFor(() => expect(allowedTools.mock.calls.length).toBeGreaterThan(checksBeforeQueue));
      if (reason === "policy") allowed = ["bash"];
      else controller.abort();
    } finally {
      releaseFirst.resolve();
    }
    expect((await first).json.ok).toBe(true);
    expect((await queued)!.json).toMatchObject({ ok: false, error: expect.stringMatching(
      reason === "policy" ? /not permitted/ : /cancelled/,
    ) });
    expect(calls.map(({ call }) => call.arguments.title)).toEqual(["First fixture finding"]);
  });

  it("dispatches finding.add into the finding tool with bridge dispatch and runs the post-call hook with the same call", async () => {
    const { executor, calls } = stubExecutor(() => ({ success: true, output: { findingId: "f1", message: "Finding saved" } }));
    const afterCall = vi.fn();
    const bridge = await start(executor, { afterCall });
    const { json } = await post(bridge, "finding.add", finding);
    expect(json).toEqual({ ok: true, output: { findingId: "f1", message: "Finding saved" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.call).toEqual({ name: "finding", arguments: finding });
    expect(calls[0]!.bridge).toBe(true);
    expect(afterCall).toHaveBeenCalledTimes(1);
    expect(afterCall.mock.calls[0]![0]).toBe(calls[0]!.call);
    expect(afterCall.mock.calls[0]![1]).toMatchObject({ success: true });
  });

  it("serializes structured long fields into the JSON text the tool takes", async () => {
    const { executor, calls } = stubExecutor();
    const bridge = await start(executor);
    const steps = [{ id: "s1", kind: "verify", summary: "s", action: { type: "note", text: "t" } }];
    await post(bridge, "finding.add", { ...finding, poc_steps: steps, impact_assessment: "{\"a\":1}" });
    const args = calls[0]!.call.arguments as Record<string, unknown>;
    expect(args["poc_steps"]).toBe(JSON.stringify(steps));
    expect(args["impact_assessment"]).toBe("{\"a\":1}");
  });

  it("refuses unknown fields and fields that belong to update, so add can only create", async () => {
    const { executor, calls } = stubExecutor();
    const bridge = await start(executor);
    const unknown = await post(bridge, "finding.add", { ...finding, bogus: 1 });
    expect(unknown.json).toMatchObject({ ok: false, error: expect.stringContaining('unknown field "bogus"') });
    const withId = await post(bridge, "finding.add", { ...finding, id: "abc" });
    expect(withId.json.error).toContain("finding update");
    const withStatus = await post(bridge, "finding.add", { ...finding, status: "verified" });
    expect(withStatus.json.ok).toBe(false);
    expect((await post(bridge, "finding.add", { severity: "high" })).json.error).toContain("title is required");
    expect(calls).toEqual([]);
  });

  it("restricts the status the model can set to discovered, confirmed and false-positive", async () => {
    const { executor, calls } = stubExecutor(() => ({ success: true, output: { message: "updated" } }));
    const bridge = await start(executor);
    for (const status of ["verified", "reported", "fixed", "accepted", "", 5, undefined]) {
      const { json } = await post(bridge, "finding.update", { id: "f1", status });
      expect(json.ok, String(status)).toBe(false);
      expect(json.error).toContain("discovered, confirmed, false-positive");
    }
    expect(calls).toEqual([]);
    for (const status of ["discovered", "confirmed", "false-positive"]) {
      expect((await post(bridge, "finding.update", { id: "f1", status, reason: "r" })).json.ok).toBe(true);
    }
    expect(calls.map((entry) => entry.call.arguments)).toEqual([
      { id: "f1", status: "discovered", reason: "r" }, { id: "f1", status: "confirmed", reason: "r" }, { id: "f1", status: "false-positive", reason: "r" },
    ]);
    expect((await post(bridge, "finding.update", { status: "confirmed" })).json.error).toContain("id is required");
    expect((await post(bridge, "finding.update", { id: "f1", status: "confirmed", extra: 1 })).json.ok).toBe(false);
  });

  it("returns a tool failure (validation, duplicate-style refusals) as ok:false with the tool's text and output", async () => {
    const { executor } = stubExecutor(() => ({ success: false, output: { kind: "validation_failed", errors: [{ field: "cve" }] }, error: "finding rejected: 1 structural validation error(s)." }));
    const bridge = await start(executor);
    const { json } = await post(bridge, "finding.add", finding);
    expect(json).toEqual({ ok: false, output: { kind: "validation_failed", errors: [{ field: "cve" }] }, error: "finding rejected: 1 structural validation error(s)." });
  });

  it("saves findings one at a time per agent", async () => {
    let running = 0; let peak = 0;
    const { executor } = stubExecutor(async () => {
      running++; peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 15));
      running--;
      return { success: true, output: { message: "ok" } };
    });
    const bridge = await start(executor);
    await Promise.all([1, 2, 3, 4].map((n) => post(bridge, "finding.add", { ...finding, title: `t${n}` })));
    expect(peak).toBe(1);
  });

  it("does not let a failing post-call hook fail the save", async () => {
    const { executor } = stubExecutor();
    const bridge = await start(executor, { afterCall: () => { throw new Error("hook"); } });
    expect((await post(bridge, "finding.add", finding)).json.ok).toBe(true);
  });
});

describe("agent routes", () => {
  it("maps agent.run to spawn_agent spawn with only the documented fields", async () => {
    const { executor, calls } = stubExecutor(() => ({ success: true, output: { agents: [{ id: "a1" }] } }));
    const bridge = await start(executor);
    const args = { task: "audit auth", name: "auth", role: "worker", max_turns: 5, allowed_tools: ["bash"], allowed_http_methods: ["GET"], expected_workspace: { path: "/w", head: "a".repeat(40) }, wait: true };
    const { json } = await post(bridge, "agent.run", args);
    expect(json).toEqual({ ok: true, output: { agents: [{ id: "a1" }] } });
    expect(calls[0]!.call).toEqual({ name: "spawn_agent", arguments: { op: "spawn", ...args } });
    expect((await post(bridge, "agent.run", { task: "x", op: "stop_all" })).json.error).toContain('unknown field "op"');
    expect((await post(bridge, "agent.run", { task: "x", bogus: 1 })).json.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("maps list, get and stop to the management operations", async () => {
    const { executor, calls } = stubExecutor();
    const bridge = await start(executor);
    await post(bridge, "agent.list");
    await post(bridge, "agent.get", { agent_id: "w1" });
    await post(bridge, "agent.stop", { agent_id: "w1" });
    await post(bridge, "agent.stop", { all: true });
    expect(calls.map((entry) => entry.call.arguments)).toEqual([{ op: "list" }, { op: "get", agent_id: "w1" }, { op: "stop", agent_id: "w1" }, { op: "stop_all" }]);
    expect((await post(bridge, "agent.get", {})).json.error).toContain("agent_id is required");
    expect((await post(bridge, "agent.stop", {})).json.error).toContain("agent_id is required");
  });

  it("refuses to start a helper at the delegation depth limit", async () => {
    const { executor, calls } = stubExecutor();
    const bridge = await start(executor, { canDelegate: () => false });
    expect((await post(bridge, "agent.run", { task: "x" })).json.error).toContain("maximum delegation depth");
    expect((await post(bridge, "agent.list")).json.ok).toBe(true);
    expect(calls.map((entry) => (entry.call.arguments as any).op)).toEqual(["list"]);
  });

  it("answers a quick spawn directly and hands out a job for a slow one, collected with agent.wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { executor } = stubExecutor(async (call) => {
      if ((call.arguments as any).task === "quick") return { success: true, output: { agents: ["quick"] } };
      if ((call.arguments as any).task === "bad") return { success: false, output: null, error: "task must not be blank" };
      await gate;
      return { success: true, output: { agents: ["slow"], summary: "done" } };
    });
    const bridge = await start(executor, { runGraceMs: 30 });
    expect((await post(bridge, "agent.run", { task: "quick" })).json).toEqual({ ok: true, output: { agents: ["quick"] } });
    expect((await post(bridge, "agent.run", { task: "bad" })).json).toEqual({ ok: false, error: "task must not be blank" });
    const started = (await post(bridge, "agent.run", { task: "slow", wait: true })).json;
    expect(started.ok).toBe(true);
    expect(started.output).toMatchObject({ status: "running", jobId: expect.stringMatching(/^job-/) });
    const jobId = started.output.jobId as string;
    // Still running: wait returns the handle again after its own timeout instead of hanging.
    const again = (await post(bridge, "agent.wait", { job_id: jobId, timeout_s: 0.05 })).json;
    expect(again.output).toMatchObject({ status: "running", jobId });
    const pending = post(bridge, "agent.wait", { job_id: jobId, timeout_s: 5 });
    setTimeout(release, 20);
    expect((await pending).json).toEqual({ ok: true, output: { agents: ["slow"], summary: "done" } });
    // A collected job is gone.
    expect((await post(bridge, "agent.wait", { job_id: jobId })).json.error).toContain("no such job");
    expect((await post(bridge, "agent.wait", { job_id: "job-missing" })).json.ok).toBe(false);
  });

  it("keeps long answers alive with whitespace keepalives that the client can ignore", async () => {
    const { executor } = stubExecutor(async () => { await new Promise((resolve) => setTimeout(resolve, 120)); return { success: true, output: { agents: ["x"] } }; });
    const bridge = await start(executor, { keepAliveMs: 20, runGraceMs: 2000 });
    const response = await fetch(`${bridge.url}/v1/agent.run`, { method: "POST", headers: { Authorization: `Bearer ${bridge.token}` }, body: JSON.stringify({ task: "x" }) });
    const text = await response.text();
    expect(text.startsWith("\n")).toBe(true);
    expect(JSON.parse(text)).toEqual({ ok: true, output: { agents: ["x"] } });
  });

  it("aborts an in-flight call through the loop signal", async () => {
    const controller = new AbortController();
    const { executor } = stubExecutor();
    const seen: Array<AbortSignal | undefined> = [];
    const wrapped: CliBridgeExecutor = { execute: async (call, opts) => { seen.push(opts?.signal); return executor.execute(call, opts); } };
    const bridge = await start(wrapped, { signal: controller.signal });
    await post(bridge, "finding.add", finding);
    expect(seen[0]).toBe(controller.signal);
  });
});

// The real executor: scope, validation, dedupe and the delegated-tool list apply to bridge calls exactly as to tool calls.
describe("bridge against a real ToolExecutor", () => {
  function context(overrides: Partial<ToolContext> = {}): ToolContext {
    const folder = mkdtempSync(join(tmpdir(), "0-cli-bridge-")); dirs.push(folder);
    return { target: "", scanId: "bridge-scan", role: "audit", consoleSession: true, scopePath: folder, workspaceRoot: folder, findings: [], attackResults: [], targetInfo: {}, ...overrides };
  }

  it("saves a finding through the executor, merges a duplicate, and reports validation failures", async () => {
    const ctx = context();
    const executor = new ToolExecutor(ctx, null);
    const afterCall = vi.fn();
    try {
      expect(await executor.attachCliBridge({ afterCall })).toBe(true);
      const env = bashEnv(executor);
      const bridge = bridgeFromEnv(env);
      const saved = await bridgePost(bridge, "finding.add", finding);
      expect(saved.ok).toBe(true);
      expect(saved.output).toMatchObject({ message: "Finding saved", findingId: expect.any(String) });
      expect(ctx.findings).toHaveLength(1);
      expect(ctx.findings[0]!.title).toBe("SQL injection in login");
      const duplicate = await bridgePost(bridge, "finding.add", finding);
      expect(duplicate.ok).toBe(true);
      expect(JSON.stringify(duplicate.output)).not.toContain("Finding saved");
      expect(ctx.findings).toHaveLength(1);
      const invalid = await bridgePost(bridge, "finding.add", { ...finding, title: "Another", cve: "not-a-cve" });
      expect(invalid.ok).toBe(false);
      expect(invalid.output).toMatchObject({ kind: "validation_failed" });
      expect(invalid.error).toContain("validation");
      expect(afterCall).toHaveBeenCalledTimes(3);
      const update = await bridgePost(bridge, "finding.update", { id: (saved.output as any).findingId, status: "false-positive", reason: "parameterized" });
      expect(update.ok).toBe(true);
      expect(ctx.findings[0]!.status).toBe("false-positive");
      expect((await bridgePost(bridge, "finding.update", { id: (saved.output as any).findingId, status: "verified" })).ok).toBe(false);
      expect(ctx.findings[0]!.status).toBe("false-positive");
    } finally { await executor.cleanup(); }
  });

  it("injects the url and token into bash for that agent only, and removes them on cleanup", async () => {
    const executor = new ToolExecutor(context(), null);
    const other = new ToolExecutor(context({ scanId: "other" }), null);
    try {
      await executor.attachCliBridge();
      const printed = await executor.execute({ name: "bash", arguments: { command: "printf '%s|%s' \"$ZERO_ENGINE_URL\" \"$ZERO_AGENT_TOKEN\"" } });
      expect(printed.success).toBe(true);
      const [url, token] = String(printed.output).split("[exit")[0]!.trim().split("|");
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      const unattached = await other.execute({ name: "bash", arguments: { command: "printf '%s' \"${ZERO_AGENT_TOKEN:-unset}\"" } });
      expect(String(unattached.output)).toContain("unset");
      await executor.cleanup();
      await expect(fetch(`${url}/v1/finding.add`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" })).rejects.toThrow();
    } finally { await executor.cleanup(); await other.cleanup(); }
  });

  it("is off with ZERO_CLI_BRIDGE=0 and leaves bash without the variables", async () => {
    vi.stubEnv("ZERO_CLI_BRIDGE", "0");
    const executor = new ToolExecutor(context(), null);
    try {
      expect(await executor.attachCliBridge()).toBe(false);
      const printed = await executor.execute({ name: "bash", arguments: { command: "printf '%s' \"${ZERO_ENGINE_URL:-unset}\"" } });
      expect(String(printed.output)).toContain("unset");
    } finally { await executor.cleanup(); }
  });

  it("reaches finding and agent ops from a delegated agent whose advertised list is the core list, but not the registered tools themselves", async () => {
    const core = partitionForToolset(getToolsForRole({ webSearchEnabled: true }), "core").advertised;
    expect(core.map((tool) => tool.name).sort()).toEqual([...CORE_TOOL_NAMES].sort());
    const ctx = context({ delegationTools: core, workerTree: undefined });
    const executor = new ToolExecutor(ctx, null);
    // A delegated agent shares a worker tree; model that with the tree the executor owns.
    (ctx as { workerTree?: unknown }).workerTree = (executor as unknown as { _workerTree: unknown })._workerTree;
    try {
      await executor.attachCliBridge();
      const bridge = bridgeFromEnv(bashEnv(executor));
      const direct = await executor.execute({ name: "finding", arguments: finding });
      expect(direct.success).toBe(false);
      expect(direct.error).toContain("not available to this delegated agent");
      expect((await bridgePost(bridge, "finding.add", finding)).ok).toBe(true);
      expect((await bridgePost(bridge, "agent.list", {})).ok).toBe(true);
    } finally { await executor.cleanup(); }
  });

  it("applies the host worker policy and the workflow tool policy the agent runs under", async () => {
    const policy: WorkerPolicy = { allowedTools: ["bash"] };
    const restricted = new ToolExecutor(context({ workerPolicy: policy }), null);
    const ruled = new ToolExecutor(context(), null);
    try {
      await restricted.attachCliBridge();
      const denied = bridgeFromEnv(bashEnv(restricted));
      expect((await fetch(`${denied.url}/v1/finding.add`, { method: "POST", headers: { Authorization: `Bearer ${denied.token}` }, body: JSON.stringify(finding) })).status).toBe(403);
      // Attached inside a workflow policy that leaves finding out: the executor's own check refuses it.
      await withWorkflowAuditExecutionPolicy({ instructions: "", allowedAgentTools: ["bash"] }, () => ruled.attachCliBridge());
      const workflow = bridgeFromEnv(bashEnv(ruled));
      const result = await bridgePost(workflow, "finding.add", finding);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("not allowed in this workflow phase");
    } finally { await restricted.cleanup(); await ruled.cleanup(); }
  });
});

function bashEnv(executor: ToolExecutor): Record<string, string> {
  const bridge = (executor as unknown as { _cliBridge?: { env: Record<string, string> } })._cliBridge;
  if (!bridge) throw new Error("no bridge attached");
  return bridge.env;
}
function bridgeFromEnv(env: Record<string, string>): { url: string; token: string } {
  return { url: env[CLI_BRIDGE_URL_ENV]!, token: env[CLI_BRIDGE_TOKEN_ENV]! };
}
async function bridgePost(bridge: { url: string; token: string }, route: string, body: unknown): Promise<{ ok: boolean; output?: unknown; error?: string }> {
  const response = await fetch(`${bridge.url}/v1/${route}`, { method: "POST", headers: { Authorization: `Bearer ${bridge.token}` }, body: JSON.stringify(body) });
  return JSON.parse((await response.text()).trim());
}
