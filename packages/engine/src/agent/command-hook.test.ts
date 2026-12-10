import { describe, expect, it } from "vitest";
import { DELEGATING_TOOLS, EXECUTING_TOOLS, INERT_TOOLS, NETWORK_TOOLS, bridgeRouteClass, classifyTool, hookInputForTool } from "./command-hook.js";
import { CLI_BRIDGE_ROUTES, type CliBridgeRoute } from "./cli-bridge.js";
import { NETWORK_CAPABLE_TOOLS } from "./tool-classification.js";
import { TOOL_DEFINITIONS } from "./tools/index.js";
import { TOOL_DISPATCH } from "./tools/dispatch.js";

const registered = [...new Set([...Object.keys(TOOL_DEFINITIONS), ...Object.keys(TOOL_DISPATCH)])];

describe("every tool is classified for beforeCommand", () => {
  it("has a class for each registry and dispatch tool; a new tool must be added to exactly one set", () => {
    expect(registered.filter(name => classifyTool(name) === "unclassified")).toEqual([]);
  });
  it("classifies no tool twice and no stale names", () => {
    const sets = [Object.keys(EXECUTING_TOOLS), [...NETWORK_TOOLS], [...DELEGATING_TOOLS], [...INERT_TOOLS]];
    const all = sets.flat();
    expect(all.filter((n, i) => all.indexOf(n) !== i)).toEqual([]);
    expect(all.filter(n => !registered.includes(n))).toEqual([]);
  });
  it("hooks the tools that execute, and not a tool that only reads a lookup table", () => {
    for (const name of ["bash", "str_replace"]) {
      expect(hookInputForTool(name, { command: "x", op: "start", code: "x", action: "send", input: "x", tool: "nmap", path: "p", patch: "*** Update File: a" }, { cwd: "/w", thread: {} }), name).not.toBeNull();
    }
    expect(hookInputForTool("finding", {}, { cwd: "/w", thread: {} })).toBeNull();
  });
  it("maps each executing tool to a kind and exposes its command text, cwd and paths", () => {
    const base = { cwd: "/w", thread: {} };
    expect(hookInputForTool("bash", { command: "curl https://x.test" }, base)).toMatchObject({ kind: "bash", command: "curl https://x.test" });
    expect(hookInputForTool("str_replace", { path: "a/b" }, base)).toMatchObject({ kind: "file-write", paths: ["a/b"] });
  });
});

describe("the CLI bridge is classified like the tools it stands for", () => {
  const routes = Object.keys(CLI_BRIDGE_ROUTES) as CliBridgeRoute[];
  it("covers every bridge route with a real class, never unclassified", () => {
    for (const route of routes) expect(bridgeRouteClass(route), route).not.toBe("unclassified");
  });
  it("treats finding.* as inert and agent.* as delegating, the classes of finding and spawn_agent", () => {
    for (const route of routes) expect(bridgeRouteClass(route), route).toBe(route.startsWith("finding.") ? "inert" : "delegating");
    expect(classifyTool("finding")).toBe("inert");
    expect(classifyTool("spawn_agent")).toBe("delegating");
  });
  it("reaches the engine only through bash, which is hooked and network-capable (the approval a bridge call needs)", () => {
    expect(Object.hasOwn(EXECUTING_TOOLS, "bash")).toBe(true);
    expect(NETWORK_CAPABLE_TOOLS["bash"]).toBe(true);
    expect(hookInputForTool("bash", { command: "0 agent run --task x" }, { cwd: "/w", thread: { approvals: "ask" } })).toMatchObject({ kind: "bash", command: "0 agent run --task x", thread: { approvals: "ask" } });
  });
});
