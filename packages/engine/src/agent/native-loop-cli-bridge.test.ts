import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeAgentLoop } from "./native-loop.js";
import { AuditWorkerTree } from "./worker-tree.js";
import { findingsToolDefinitions } from "./tools/findings.js";
import { systemToolDefinitions } from "./tools/system.js";
import type { ToolDefinition } from "./types.js";
import { eventBus } from "../events/bus.js";
import type { NativeMessage, NativeRuntime, NativeRuntimeResult } from "../runtime/types.js";
import type { Finding } from "../shared/index.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); eventBus.clear(); vi.unstubAllEnvs(); });

const finding = {
  title: "SQL injection in login", severity: "high", category: "sql-injection", description: "The query concatenates the username.",
  evidence_request: "POST /login user=' OR 1=1--", evidence_response: "200 with admin session", evidence_analysis: "db.query(`... ${user}`)",
};
const text = (value: string): NativeRuntimeResult => ({ content: [{ type: "text", text: value }], stopReason: "end_turn", durationMs: 1 });
const use = (name: string, input: Record<string, unknown>, id = `t-${name}`): NativeRuntimeResult => ({ content: [{ type: "tool_use", id, name, input }], stopReason: "tool_use", durationMs: 1 });

/** What `0 finding add --json -` does on the wire, as a shell command. */
const bridgeAdd = (body: Record<string, unknown>): string =>
  `curl -s -X POST -H "Authorization: Bearer $ZERO_AGENT_TOKEN" --data-binary @- "$ZERO_ENGINE_URL/v1/finding.add" <<'JSON'\n${JSON.stringify(body)}\nJSON`;

/** The bridge's JSON answer inside a bash tool result (the loop stores the bash output as a JSON string). */
const answer = (result: string): any => {
  const output = JSON.parse(result) as string;
  return JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1));
};

function scripted(script: NativeRuntimeResult[], toolResults: string[]): NativeRuntime {
  return {
    type: "api", isAvailable: async () => true,
    executeNative: async (_system: string, messages: NativeMessage[]) => {
      const last = messages.at(-1);
      if (last && Array.isArray(last.content)) for (const block of last.content) if (block.type === "tool_result") toolResults.push(String(block.content));
      const next = script.shift();
      if (!next) throw new Error("script exhausted");
      return next;
    },
  };
}

async function run(script: NativeRuntimeResult[], scanId: string, scope?: { tools: ToolDefinition[]; workerTree: AuditWorkerTree }) {
  const folder = mkdtempSync(join(tmpdir(), "0-bridge-loop-")); dirs.push(folder);
  const saved: Finding[] = [];
  const ingested: unknown[] = [];
  const unsubscribe = eventBus.subscribe({ emit: (type, payload) => { if (type === "finding_ingested") ingested.push(payload); } });
  const toolResults: string[] = [];
  const state = await runNativeAgentLoop({
    config: { role: "audit", systemPrompt: "Audit.", tools: [], maxTurns: 6, target: "", scanId, scopePath: folder, workspaceRoot: folder, approvals: "auto", ...scope },
    runtime: scripted(script, toolResults), db: null,
    onFindingSaved: (f) => { saved.push(f); },
  });
  unsubscribe();
  return { state, saved, ingested, toolResults };
}

describe("scan loop: bash `0 finding add` saves like the finding tool", () => {
  it("fires the same loop hooks for a bridge save as for a tool save", async () => {
    const viaTool = await run([use("finding", finding), text("done")], "loop-tool");
    const viaBridge = await run([use("bash", { command: bridgeAdd(finding) }), text("done")], "loop-bridge");

    expect(viaTool.saved).toHaveLength(1);
    expect(viaBridge.saved).toHaveLength(1);
    const strip = (f: Finding) => ({ ...f, id: "x", timestamp: 0 });
    expect(strip(viaBridge.saved[0]!)).toEqual(strip(viaTool.saved[0]!));
    expect(viaBridge.state.findings ?? viaBridge.saved).toHaveLength(1);
    expect(viaBridge.ingested).toHaveLength(1);
    expect({ ...(viaBridge.ingested[0] as object), finding_id: "x" }).toEqual({ ...(viaTool.ingested[0] as object), finding_id: "x" });
    expect(answer(viaBridge.toolResults[0]!)).toMatchObject({ ok: true, output: { message: "Finding saved" } });
    expect(viaTool.ingested).toHaveLength(1);
  });

  it("dedupes a repeated bridge save and rejects a status the model may not set", async () => {
    const update = (id: string, status: string): string =>
      `curl -s -X POST -H "Authorization: Bearer $ZERO_AGENT_TOKEN" -d '${JSON.stringify({ id, status })}' "$ZERO_ENGINE_URL/v1/finding.update"`;
    const { saved, toolResults } = await run([
      use("bash", { command: bridgeAdd(finding) }),
      use("bash", { command: bridgeAdd(finding) }, "t-bash-repeat"),
      use("bash", { command: update("whatever", "verified") }, "t-bash-update"),
      text("done"),
    ], "loop-dedupe");
    expect(saved).toHaveLength(1);
    const answers = toolResults.map(answer);
    expect(answers[0]).toMatchObject({ ok: true, output: { message: "Finding saved" } });
    expect(JSON.stringify(answers[1])).not.toContain("Finding saved");
    expect(answers[2]).toMatchObject({ ok: false, error: expect.stringContaining("discovered, confirmed, false-positive") });
  });

  it.each([false, true])("binds bridge saves to the defensive child tool list (finding available=%s)", async findingAllowed => {
    const scanId = "bridge-defensive-child-scope";
    const workerTree = new AuditWorkerTree(scanId);
    try {
      const { saved, toolResults } = await run([
        use("bash", { command: bridgeAdd({
          title: "Fixture retention discrepancy", severity: "medium", category: "security-misconfiguration",
          description: "The fixture retention setting exceeds the configured limit.",
          evidence_request: "Read the fixture setting", evidence_response: "365 days",
        }) }),
        text("done"),
      ], scanId, { workerTree, tools: [
        systemToolDefinitions.bash!,
        ...(findingAllowed ? [findingsToolDefinitions.finding!] : []),
      ] });
      expect(saved.map(item => item.title)).toEqual(findingAllowed ? ["Fixture retention discrepancy"] : []);
      expect(answer(toolResults[0]!)).toMatchObject(findingAllowed
        ? { ok: true, output: { message: "Finding saved" } }
        : { ok: false, error: "finding commands are not available to this agent." });
    } finally {
      await workerTree.close();
    }
  });

  it("stops accepting calls once the loop has finished", async () => {
    const { state, toolResults } = await run([use("bash", { command: 'echo "$ZERO_ENGINE_URL"' }), text("done")], "loop-leak");
    expect(state.done).toBe(true);
    const endpoint = /http:\/\/127\.0\.0\.1:\d+/.exec(toolResults.join(""))?.[0];
    expect(endpoint).toBeDefined();
    await expect(fetch(`${endpoint}/v1/finding.add`, { method: "POST", body: "{}" })).rejects.toThrow();
  });
});
