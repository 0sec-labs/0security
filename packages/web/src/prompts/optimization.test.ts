import { expect, test } from "vitest";
import { optimizationRun, compareVariants, versionOf, type VariantCell } from "./optimization";

const cell = (prompt: string, target: string, status: VariantCell["status"]): VariantCell => ({ prompt, case: "refund", target, status });
test("compares only the same case on the same target, independent of ordering", () => {
  const result = compareVariants([
    cell("a", "one", "pass"), cell("b", "two", "pass"), cell("a", "two", "fail"), cell("b", "one", "fail"),
    cell("b", "three", "pass"), cell("a", "four", "inconclusive"), cell("b", "four", "pass"),
    cell("unused", "five", "pass"),
  ], "a", "b");
  expect(result).toMatchObject({ regressions: 1, improvements: 1, excluded: 2, beforePass: 1, afterPass: 1 });
  expect(result.rows[0]?.before.target).toBe("one");
  expect(result.rows[0]?.after.target).toBe("one");
});
test("duplicates cannot inflate scores or overwrite an earlier result", () => {
  expect(compareVariants([cell("a", "one", "pass"), cell("a", "one", "fail"), cell("b", "one", "pass")], "a", "b"))
    .toMatchObject({ rows: [], excluded: 1 });
});
test("only consistent registry references resolve to a promotion destination", () => {
  const a = { ...cell("a", "one", "pass"), promptRef: "support:live", promptVersion: "a".repeat(64) };
  expect(versionOf([a], "a")).toEqual({ name: "support", version: "a".repeat(64) });
  expect(versionOf([a, { ...a, promptVersion: "b".repeat(64) }], "a")).toBeUndefined();
  expect(versionOf([{ ...a, promptRef: "../bad" }], "a")).toBeUndefined();
});
test("reads ordinary runs, rejects malformed status and template data", () => {
  const cells = [cell("a", "one", "pass")];
  expect(optimizationRun({ cells })).toEqual({ cells, suggestedPrompts: [] });
  expect(() => optimizationRun({ cells: [{ ...cells[0], status: "skip" }] })).toThrow();
  expect(() => optimizationRun({ cells, suggestedPrompts: [{ from: "a", id: "v", template: {} }] })).toThrow();
});
