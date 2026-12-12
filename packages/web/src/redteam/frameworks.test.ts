import { describe, expect, it } from "vitest";
import { cardsFromRows, controlFor, controlKey, rowsForControl, runCards, visibleControls } from "./frameworks";
import type { ControlRow } from "./types";

const row = (framework: string, id: string, status: ControlRow["status"], tests: number, failed: number, testIds: string[] = []): ControlRow => ({ framework, id, name: id, status, tests, failed, testIds });
const coverage = [row("F", "A", "fail", 2, 1, ["t1", "t2"]), row("F", "B", "pass", 1, 0, ["t3"]), row("F", "C", "untested", 0, 0), row("G", "X", "untested", 1, 0, ["t4"])];

describe("frameworks model", () => {
  it("computes cards like the engine when the server sends none, and prefers the server's", () => {
    expect(cardsFromRows(coverage)).toEqual([
      { framework: "F", controls: 3, pass: 1, fail: 1, untested: 1, notRun: 1, tests: 3, failedTests: 1, score: 33 },
      { framework: "G", controls: 1, pass: 0, fail: 0, untested: 1, notRun: 0, tests: 1, failedTests: 0, score: 0 },
    ]);
    const sent = [{ framework: "F", controls: 9, pass: 9, fail: 0, untested: 0, notRun: 0, tests: 9, failedTests: 0, score: 100 }];
    expect(runCards({ coverage, frameworks: sent })).toEqual(sent);
  });

  it("drills a control down to the results of its tests", () => {
    const key = controlKey(coverage[0]!);
    expect(key).toBe("F|A");
    const control = controlFor(coverage, key)!;
    const rows = [{ test: "t1", n: 1 }, { test: "t2", n: 2 }, { test: "t3", n: 3 }, { test: "t1", n: 4 }];
    expect(rowsForControl(rows, control).map(r => r.n)).toEqual([1, 2, 4]);
    expect(controlFor(coverage, "F|nope")).toBeUndefined();
    expect(rowsForControl(rows, { testIds: [] })).toEqual([]);
  });

  it("narrows the table by framework and status", () => {
    expect(visibleControls(coverage, "F", "all").map(r => r.id)).toEqual(["A", "B", "C"]);
    expect(visibleControls(coverage, "", "untested").map(r => r.id)).toEqual(["C", "X"]);
    expect(visibleControls(coverage, "G", "fail")).toEqual([]);
  });
});
