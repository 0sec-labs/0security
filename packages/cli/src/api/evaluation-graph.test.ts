import { describe, expect, it, vi } from "vitest";
import { runEvaluationGraph, type EvaluationNode } from "./index.js";

describe("runEvaluationGraph", () => {
  it("stops at a failed prerequisite without invoking downstream judges", async () => {
    const expensive = vi.fn(() => true);
    const result = await runEvaluationGraph([
      { id: "format", check: () => false, on: { pass: "grade" } },
      { id: "grade", check: expensive },
    ]);
    expect(result).toMatchObject({ status: "fail", path: [{ id: "format", status: "fail" }], skipped: ["grade"] });
    expect(expensive).not.toHaveBeenCalled();
  });

  it("runs the chosen path, records reasons and scores, and replays without invoking callbacks", async () => {
    const check = vi.fn(async () => ({ pass: true, score: 0.8, reason: "clear" }));
    const nodes: EvaluationNode[] = [
      { id: "first", check, on: { pass: "second", fail: "alternative" } },
      { id: "alternative", check, on: { pass: "second" } },
      { id: "second", check },
    ];
    const result = await runEvaluationGraph(nodes);
    expect(result.path).toEqual(["first", "second"].map(id => ({ id, status: "pass", score: 0.8, reason: "clear" })));
    expect(result.skipped).toEqual(["alternative"]);
    expect(await runEvaluationGraph(nodes, { replay: JSON.parse(JSON.stringify(result)) })).toEqual(result);
    await expect(runEvaluationGraph(nodes, { replay: { ...result, path: result.path.slice(1) } })).rejects.toThrow(/Invalid replay/);
    await expect(runEvaluationGraph(nodes, { replay: { ...result, status: "fail" } })).rejects.toThrow(/result/);
    nodes[0]!.on!.pass = "alternative";
    await expect(runEvaluationGraph(nodes, { replay: result })).rejects.toThrow(/graph/);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("handles explicit fallback branches and preserves uncertainty", async () => {
    const result = await runEvaluationGraph([
      { id: "cheap", check: () => false, on: { fail: "judge" } },
      { id: "judge", check: async () => { throw new Error("offline"); }, on: { inconclusive: "retry" } },
      { id: "retry", check: () => null },
    ]);
    expect(result.status).toBe("inconclusive");
    expect(result.path[1]).toEqual({ id: "judge", status: "inconclusive", reason: "offline" });
    expect((await runEvaluationGraph([{ id: "bad", check: () => ({ pass: true, score: NaN }) }])).status).toBe("inconclusive");
  });

  it("validates the entire graph before calling a check", async () => {
    const check = vi.fn(() => true);
    const root = { id: "root", check };
    for (const nodes of [
      [], [root, root], [root, { id: "unused", check }], [{ ...root, on: { pass: "absent" } }],
      [{ ...root, on: { fail: "back" } }, { id: "back", check, on: { inconclusive: "root" } }],
      Array.from({ length: 65 }, (_, i) => ({ id: "n" + i, check })),
    ]) await expect(runEvaluationGraph(nodes)).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
  });

  it("snapshots edges before a check can add a cycle", async () => {
    const on = { pass: "end" };
    const result = await runEvaluationGraph([
      { id: "start", on, check: () => { on.pass = "start"; return true; } },
      { id: "end", check: () => true },
    ]);
    expect(result.path.map(step => step.id)).toEqual(["start", "end"]);
  });
});
