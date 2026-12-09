import { describe, it, expect } from "vitest";
import { TOOL_DISPATCH } from "./dispatch.js";
import { TOOL_DEFINITIONS } from "./index.js";
import { ToolExecutor } from "../tools.js";
import type { ToolContext } from "../types.js";
import { CORE_TOOL_NAMES } from "../toolset.js";

describe("TOOL_DISPATCH (0#614)", () => {
  it("covers exactly the registry — no orphan routes, no unrouted tools", () => {
    expect(Object.keys(TOOL_DISPATCH).sort()).toEqual(Object.keys(TOOL_DEFINITIONS).sort());
  });

  it("maps every tool to a real ToolExecutor handler method (rename guard)", () => {
    const ctx: ToolContext = {
      target: "https://example.com",
      scanId: "dispatch-test",
      findings: [],
      attackResults: [],
      targetInfo: {},
    };
    const executor = new ToolExecutor(ctx, null);
    for (const [tool, method] of Object.entries(TOOL_DISPATCH)) {
      expect(
        typeof (executor as unknown as Record<string, unknown>)[method],
        `tool "${tool}" routes to missing method "${method}"`,
      ).toBe("function");
    }
  });

  it("keeps finding and spawn_agent registered and dispatchable although the core list no longer advertises them", async () => {
    expect(CORE_TOOL_NAMES).not.toContain("finding");
    expect(CORE_TOOL_NAMES).not.toContain("spawn_agent");
    expect(TOOL_DISPATCH["finding"]).toBe("findingTool");
    expect(TOOL_DISPATCH["spawn_agent"]).toBe("spawnAgent");
    const executor = new ToolExecutor({ target: "https://example.com", scanId: "dispatch-test", findings: [], attackResults: [], targetInfo: {} }, null);
    const result = await executor.execute({ name: "finding", arguments: {} });
    expect(result.error).toContain("to save a new finding provide at least title");
    const listed = await executor.execute({ name: "spawn_agent", arguments: { op: "list" } });
    expect(listed.success).toBe(true);
    await executor.cleanup();
  });

  it("returns the original 'Unknown tool' result for an unmapped name", async () => {
    const ctx: ToolContext = {
      target: "https://example.com",
      scanId: "dispatch-test",
      findings: [],
      attackResults: [],
      targetInfo: {},
    };
    const executor = new ToolExecutor(ctx, null);
    const result = await executor.execute({ name: "does_not_exist", arguments: {} });
    expect(result).toEqual({
      success: false,
      output: null,
      error: "Unknown tool: does_not_exist",
    });
  });
});
