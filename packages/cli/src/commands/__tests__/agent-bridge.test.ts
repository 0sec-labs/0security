import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { CliBridge } from "@0/engine/dist/agent/cli-bridge.js";
import {
  BRIDGE_TOKEN_ENV, BRIDGE_URL_ENV, callBridge, parseExpectedWorkspace, registerAgentBridgeCommand, registerFindingBridgeCommand,
  runAgentGet, runAgentList, runAgentRun, runAgentStop, runAgentWait, runFindingAdd, runFindingUpdate, type BridgeDeps,
} from "../agent-bridge.js";
import { eagerProgram, helpSnapshot } from "./help-snapshot.test.js";

const bridges: CliBridge[] = [];
let exitCode: typeof process.exitCode;
beforeEach(() => { exitCode = process.exitCode; process.exitCode = undefined; });
afterEach(async () => { for (const bridge of bridges.splice(0)) await bridge.close(); process.exitCode = exitCode; });

interface ToolCall { name: string; arguments?: Record<string, unknown> }
interface ToolResult { success: boolean; output: unknown; error?: string }
interface Seen { call: ToolCall }
async function startBridge(respond: (call: ToolCall) => ToolResult | Promise<ToolResult> = () => ({ success: true, output: { message: "ok" } }), options: Record<string, unknown> = {}) {
  const seen: Seen[] = [];
  const bridge = await CliBridge.start({ execute: async (call: ToolCall) => { seen.push({ call }); return respond(call); } }, options);
  bridges.push(bridge);
  return { bridge, seen };
}
function harness(env: Record<string, string> | undefined, extra: Partial<BridgeDeps> = {}) {
  const out: string[] = []; const err: string[] = [];
  const deps: BridgeDeps = { out: (t) => out.push(t), err: (t) => err.push(t), env: env ?? {}, ...extra };
  return { out, err, deps };
}
const envOf = (bridge: CliBridge): Record<string, string> => ({ [BRIDGE_URL_ENV]: bridge.url, [BRIDGE_TOKEN_ENV]: bridge.token });

const validFinding = {
  title: "SQL injection", severity: "high", category: "sql-injection", evidence_request: "req", evidence_response: "res",
};

describe("bridge client", () => {
  it("refuses to run outside an agent shell, and never sends the token to a non-loopback address", async () => {
    const { deps, err } = harness({});
    await runFindingAdd({ title: "x" }, deps);
    expect(err.join("\n")).toContain("only works inside an agent's shell");
    expect(process.exitCode).toBe(2);
    const fetchSpy = vi.fn();
    await expect(callBridge("finding.add", {}, { out() {}, err() {}, env: { [BRIDGE_URL_ENV]: "http://evil.example:80", [BRIDGE_TOKEN_ENV]: "t" }, fetch: fetchSpy as unknown as typeof fetch })).rejects.toThrow(/local engine/);
    await expect(callBridge("finding.add", {}, { out() {}, err() {}, env: { [BRIDGE_URL_ENV]: "https://127.0.0.1:1", [BRIDGE_TOKEN_ENV]: "t" }, fetch: fetchSpy as unknown as typeof fetch })).rejects.toThrow(/local engine/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("explains an unreachable bridge", async () => {
    const { bridge } = await startBridge();
    const env = envOf(bridge);
    await bridge.close();
    const { deps, err } = harness(env);
    await runAgentList(deps);
    expect(err.join("\n")).toContain("not reachable");
    expect(process.exitCode).toBe(1);
  });
});

describe("0 finding add", () => {
  it("sends the flags as the tool's fields and prints {findingId, message}", async () => {
    const { bridge, seen } = await startBridge(() => ({ success: true, output: { findingId: "f-1", message: "Finding saved" } }));
    const { deps, out, err } = harness(envOf(bridge));
    await runFindingAdd({
      title: "SQL injection", severity: "high", category: "sql-injection", evidenceRequest: "req", evidenceResponse: "res",
      sourcePath: "src/db.ts", sourceStartLine: "12", confidence: "0.8", templateId: "t-1",
    }, deps);
    expect(JSON.parse(out.join(""))).toEqual({ findingId: "f-1", message: "Finding saved" });
    expect(err).toEqual([]);
    expect(seen[0]!.call).toEqual({ name: "finding", arguments: {
      title: "SQL injection", severity: "high", category: "sql-injection", evidence_request: "req", evidence_response: "res",
      source_path: "src/db.ts", source_start_line: 12, confidence: 0.8, template_id: "t-1",
    } });
  });

  it("reads long fields from stdin as JSON without shell quoting, and lets flags override it", async () => {
    const { bridge, seen } = await startBridge();
    const steps = [{ id: "s1", kind: "verify", summary: "it's \"quoted\" $(not run)", action: { type: "note", text: "x" } }];
    const stdin = JSON.stringify({ ...validFinding, poc_steps: steps, "impact-assessment": { rationale: "r" }, title: "from stdin" });
    const { deps } = harness(envOf(bridge), { readStdin: async () => stdin });
    await runFindingAdd({ json: "-", title: "from flag" }, deps);
    const args = seen[0]!.call.arguments as Record<string, unknown>;
    expect(args["title"]).toBe("from flag");
    expect(args["poc_steps"]).toBe(JSON.stringify(steps));
    expect(args["impact_assessment"]).toBe(JSON.stringify({ rationale: "r" }));
    expect(args["evidence_request"]).toBe("req");
  });

  it("reads --file, and rejects bad JSON or both sources", async () => {
    const { bridge, seen } = await startBridge();
    const files: Record<string, string> = { "/f.json": JSON.stringify(validFinding), "/bad.json": "{nope" };
    const { deps, err } = harness(envOf(bridge), { readFile: (path) => files[path]! });
    await runFindingAdd({ file: "/f.json" }, deps);
    expect(seen).toHaveLength(1);
    await runFindingAdd({ file: "/bad.json" }, deps);
    expect(err.at(-1)).toContain("valid JSON object");
    await runFindingAdd({ file: "/f.json", json: "{}" }, deps);
    expect(err.at(-1)).toContain("not both");
    expect(seen).toHaveLength(1);
  });

  it("prints a validation failure's text on stderr and exits 1, and a duplicate message on stdout", async () => {
    const responses: ToolResult[] = [
      { success: false, output: { kind: "validation_failed", errors: [] }, error: "finding rejected: 1 structural validation error(s). Fix the offending field(s) and re-submit:\n- cve: bad" },
      { success: true, output: { findingId: "f-1", message: "Duplicate of an existing finding; merged" } },
    ];
    const { bridge } = await startBridge(() => responses.shift()!);
    const first = harness(envOf(bridge));
    await runFindingAdd({ ...validFinding, cve: "x" } as never, first.deps);
    expect(first.err.join("\n")).toContain("finding rejected: 1 structural validation error(s)");
    expect(first.out).toEqual([]);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    const second = harness(envOf(bridge));
    await runFindingAdd({ title: "dup" }, second.deps);
    expect(JSON.parse(second.out.join(""))).toEqual({ findingId: "f-1", message: "Duplicate of an existing finding; merged" });
    expect(process.exitCode).toBeUndefined();
  });
});

describe("0 finding update", () => {
  it("only offers the statuses a model may set, before and after the engine", async () => {
    const { bridge, seen } = await startBridge(() => ({ success: true, output: { message: "Finding f-1 updated to confirmed" } }));
    const { deps, out, err } = harness(envOf(bridge));
    for (const status of ["verified", "reported", "fixed", "accepted"]) {
      await runFindingUpdate("f-1", { status }, deps);
      expect(err.at(-1), status).toContain("discovered, confirmed, false-positive");
    }
    await runFindingUpdate("f-1", { status: "false-positive" }, deps);
    expect(err.at(-1)).toContain("--reason");
    expect(seen).toEqual([]);
    await runFindingUpdate("f-1", { status: "confirmed" }, deps);
    expect(seen[0]!.call).toEqual({ name: "finding", arguments: { id: "f-1", status: "confirmed" } });
    expect(JSON.parse(out.join(""))).toEqual({ message: "Finding f-1 updated to confirmed" });
    // The engine refuses the same statuses even if a client skips its check.
    const direct = await callBridge("finding.update", { id: "f-1", status: "verified" }, deps);
    expect(direct.ok).toBe(false);
    expect(seen).toHaveLength(1);
  });
});

describe("0 agent", () => {
  it("maps run flags one to one onto spawn_agent arguments", async () => {
    const { bridge, seen } = await startBridge(() => ({ success: true, output: { agents: [{ id: "a1" }] } }));
    const { deps, out } = harness(envOf(bridge));
    await runAgentRun({
      task: "audit auth", name: "auth", role: "worker", model: "m", maxTurns: "7", allowedTools: "bash, web_search", allowedHttpMethods: "get,head",
      expectedWorkspace: `/work#${"a".repeat(40)}#https://git.test/r.git`, context: "background", wait: true,
    }, deps);
    expect(seen[0]!.call).toEqual({ name: "spawn_agent", arguments: {
      op: "spawn", task: "audit auth", name: "auth", role: "worker", model: "m", max_turns: 7, allowed_tools: ["bash", "web_search"],
      allowed_http_methods: ["GET", "HEAD"], expected_workspace: { path: "/work", head: "a".repeat(40), origin: "https://git.test/r.git" }, context: "background", wait: true,
    } });
    expect(JSON.parse(out.join(""))).toEqual({ agents: [{ id: "a1" }] });
  });

  it("takes a tasks batch on stdin, requires a task, and sends a follow-up with agent-id", async () => {
    const { bridge, seen } = await startBridge();
    const { deps, err } = harness(envOf(bridge), { readStdin: async () => JSON.stringify({ tasks: [{ task: "a" }, { task: "b", name: "b" }], context: "shared" }) });
    await runAgentRun({ json: "-" }, deps);
    expect(seen[0]!.call.arguments).toEqual({ op: "spawn", tasks: [{ task: "a" }, { task: "b", name: "b" }], context: "shared" });
    await runAgentRun({}, deps);
    expect(err.at(-1)).toContain("--task");
    await runAgentRun({ agentId: "w1", task: "also check x" }, deps);
    expect(seen[1]!.call.arguments).toEqual({ op: "spawn", agent_id: "w1", task: "also check x" });
  });

  it("returns a job handle for a long spawn and collects it with wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { bridge } = await startBridge(async () => { await gate; return { success: true, output: { agents: ["done"] } }; }, { runGraceMs: 20 });
    const run = harness(envOf(bridge));
    await runAgentRun({ task: "long", wait: true }, run.deps);
    const handle = JSON.parse(run.out.join(""));
    expect(handle).toMatchObject({ status: "running", jobId: expect.stringMatching(/^job-/) });
    expect(handle.message).toContain(`0 agent wait ${handle.jobId}`);
    const waiting = harness(envOf(bridge));
    await runAgentWait(handle.jobId, { timeout: "0.05" }, waiting.deps);
    expect(JSON.parse(waiting.out.join(""))).toMatchObject({ status: "running", jobId: handle.jobId });
    setTimeout(release, 10);
    const collect = harness(envOf(bridge));
    await runAgentWait(handle.jobId, { timeout: "5" }, collect.deps);
    expect(JSON.parse(collect.out.join(""))).toEqual({ agents: ["done"] });
  });

  it("lists, gets and stops", async () => {
    const { bridge, seen } = await startBridge();
    const { deps, err } = harness(envOf(bridge));
    await runAgentList(deps);
    await runAgentGet("w1", deps);
    await runAgentStop("w1", {}, deps);
    await runAgentStop(undefined, { all: true }, deps);
    expect(seen.map((entry) => entry.call.arguments)).toEqual([{ op: "list" }, { op: "get", agent_id: "w1" }, { op: "stop", agent_id: "w1" }, { op: "stop_all" }]);
    await runAgentStop(undefined, {}, deps);
    expect(err.at(-1)).toContain("Name the agent");
  });

  it("parses --expected-workspace as a path#head or JSON", () => {
    const head = "b".repeat(40);
    expect(parseExpectedWorkspace(`/w#${head}`)).toEqual({ path: "/w", head });
    expect(parseExpectedWorkspace(JSON.stringify({ path: "/w", head }))).toEqual({ path: "/w", head });
    expect(() => parseExpectedWorkspace("/w")).toThrow(/path>#<head/);
    expect(() => parseExpectedWorkspace("{bad")).toThrow(/object with path and head/);
  });
});

describe("command registration", () => {
  it("parses real argv into the client calls", async () => {
    const { bridge, seen } = await startBridge(() => ({ success: true, output: { findingId: "f-9", message: "Finding saved" } }));
    const { deps, out } = harness(envOf(bridge));
    const program = new Command().exitOverride();
    registerFindingBridgeCommand(program, deps);
    registerAgentBridgeCommand(program, deps);
    await program.parseAsync(["node", "0", "finding", "add", "--title", "T", "--severity", "low", "--category", "xss", "--evidence-request", "r", "--evidence-response", "s", "--source-start-line", "3"]);
    expect(seen[0]!.call.arguments).toEqual({ title: "T", severity: "low", category: "xss", evidence_request: "r", evidence_response: "s", source_start_line: 3 });
    await program.parseAsync(["node", "0", "finding", "update", "f-9", "--status", "confirmed"]);
    expect(seen[1]!.call.arguments).toEqual({ id: "f-9", status: "confirmed" });
    await program.parseAsync(["node", "0", "agent", "run", "--task", "go", "--max-turns", "3", "--allowed-tools", "bash"]);
    expect(seen[2]!.call.arguments).toEqual({ op: "spawn", task: "go", max_turns: 3, allowed_tools: ["bash"] });
    await program.parseAsync(["node", "0", "agent", "stop", "--all"]);
    expect(seen[3]!.call.arguments).toEqual({ op: "stop_all" });
    expect(out.length).toBe(4);
  });

  it("hides finding and agent from the root help and keeps the plural findings group visible", () => {
    const snapshot = helpSnapshot(eagerProgram());
    expect(snapshot).toContain("### 0security finding (hidden)");
    expect(snapshot).toContain("### 0security agent (hidden)");
    const root = snapshot.slice(0, snapshot.indexOf("### 0security automation"));
    expect(root).not.toMatch(/^ {2}(finding|agent)\b/m);
    expect(root).toMatch(/^ {2}findings\b/m);
  });
});
