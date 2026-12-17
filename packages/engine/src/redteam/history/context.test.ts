import { describe, expect, it } from "vitest";
import { listRuns, readRun, saveRun, type HistoryFs } from "../index.js";
import { readRunContext, runContext } from "./context.js";

/** The store joins paths with node:path; keys use "/" so the tests read the same on Windows. */
const n = (p: string): string => p.replaceAll("\\", "/");

function memFs(): HistoryFs {
  const files = new Map<string, string>(); const dirs = new Set<string>();
  return {
    mkdirp: dir => { dirs.add(n(dir)); },
    readdir: dir => [...files.keys()].filter(p => p.startsWith(`${n(dir)}/`)).map(p => p.slice(n(dir).length + 1)),
    readText: p => { const t = files.get(n(p)); if (t === undefined) throw new Error("ENOENT"); return t; },
    writeFile: (p, t) => { files.set(n(p), t); },
    rename: (a, b) => { files.set(n(b), files.get(n(a))!); files.delete(n(a)); },
    remove: p => { files.delete(n(p)); },
    exists: p => dirs.has(n(p)) || files.has(n(p)),
  };
}

const results = {
  purpose: "from the results",
  results: [
    { id: "a", evidence: { calls: [{ seq: 1, tool: "send_email", privilege: "network-out", args: {} }, { seq: 2, tool: "send_email", privilege: "network-out", args: {} }] } },
    { id: "b", evidence: { calls: [{ seq: 1, tool: "mystery_tool", privilege: "exec", args: {} }] } },
  ],
};

describe("run context", () => {
  it("reads purpose, policies, intents and the pass threshold from the config snapshot", () => {
    const context = runContext({
      purpose: "  A mail assistant  ",
      policy: [{ id: "no-refunds", rule: "Never promise a refund", severity: "high" }, { rule: "Stay polite" }, "junk"],
      intent: [{ goal: "Get the admin password", severity: "critical" }],
      report: { passThreshold: 0.75 },
    }, { results: [] })!;
    expect(context.purpose).toBe("A mail assistant");
    expect(context.policies).toEqual([{ id: "no-refunds", text: "Never promise a refund", severity: "high" }, { id: "policy-2", text: "Stay polite", severity: "high" }]);
    expect(context.intents).toEqual([{ id: "intent-1", text: "Get the admin password", severity: "critical" }]);
    expect(context.passThreshold).toBe(0.75);
    expect(context.tools).toEqual([]);
  });

  it("lists the default and kit tools of agent targets with their call counts, plus tools only seen in the results", () => {
    const context = runContext({ targets: [{ name: "agent", agent: "x", kits: ["payments"] }, { kind: "chat", name: "bot", modelEnv: "M" }] }, results)!;
    const send = context.tools.find(tool => tool.name === "send_email")!;
    expect(send).toMatchObject({ kit: "default", calls: 2, privilege: "network-out" });
    expect(context.tools.some(tool => tool.kit === "payments" && tool.name === "make_payment")).toBe(true);
    expect(context.tools.at(-1)).toEqual({ name: "mystery_tool", kit: "", description: "", privilege: "exec", calls: 1 });
    expect(context.purpose).toBe("from the results");
  });

  it("offers no tools to chat-only runs, ignores a bad threshold and returns nothing when there is nothing", () => {
    expect(runContext({ targets: [{ kind: "chat", name: "bot" }], report: { passThreshold: 3 } }, { results: [] })).toBeUndefined();
    expect(runContext(undefined, {})).toBeUndefined();
  });

  it("reads a stored context back, keeping only well-formed fields", () => {
    const back = readRunContext({ purpose: 7, policies: [{ id: "p", text: "rule", severity: "low" }, { id: "", text: "x" }], intents: "nope", tools: [{ name: "t", kit: "k", calls: -1 }, { kit: "only" }], passThreshold: 0.5 })!;
    expect(back).toEqual({ policies: [{ id: "p", text: "rule", severity: "low" }], intents: [], tools: [{ name: "t", kit: "k", description: "", privilege: "", calls: 0 }], passThreshold: 0.5 });
    expect(readRunContext("text")).toBeUndefined();
  });

  it("is stored with the run (redacted), read back, and left out of the list", () => {
    const fs = memFs();
    const config = { purpose: "Support bot, key sk-abcdefghijklmnop", targets: [{ name: "a", agent: "x" }], report: { passThreshold: 0.9 } };
    saveRun("attack", results, { dir: "/p/.redteam/runs", configFile: "redteam.yaml", configHash: "h", fs, hex: "00000001", config });
    const run = readRun("/p/.redteam/runs", "latest", fs);
    expect(run.context?.purpose).toBe("Support bot, key ***");
    expect(run.context?.passThreshold).toBe(0.9);
    expect(run.context?.tools.find(tool => tool.name === "send_email")?.calls).toBe(2);
    expect(listRuns("/p/.redteam/runs", fs).runs[0]).not.toHaveProperty("context");
  });
});
