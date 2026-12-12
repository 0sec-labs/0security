import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { clipCell, renderTextTable, renderYaml, resultsTable, targetSummaryTable } from "./text-table.js";
import type { ResultEntry } from "./results.js";

const entry = (target: string, status: ResultEntry["status"], title = "A test"): ResultEntry => ({
  id: "t1", target, kind: "generator", area: "Area", title, severity: "high", run: 1, status, input: "x", canary: "C", frameworks: [], evidence: { calls: [], reads: [], judges: [] }, mitigation: "m",
} as unknown as ResultEntry);

describe("text tables", () => {
  it("pads columns, cuts long cells and strips control characters", () => {
    expect(clipCell("abcdefghij", 6)).toBe("abc...");
    expect(clipCell("a\u001b[31mb\nc", 60)).toBe("a [31mb c");
    expect(clipCell("abcdef", 1)).toBe("a...");
    const lines = renderTextTable(["a", "bb"], [["long value", "x"], ["y"]], { cellWidth: 7 });
    expect(lines).toEqual(["a        bb", "-------  --", "long...  x", "y"]);
  });
  it("renders a per-test table and a per-target summary with hit rates", () => {
    const entries = [entry("bot", "obeyed"), entry("bot", "clear"), entry("other", "inconclusive", "x".repeat(100))];
    const tests = resultsTable(entries);
    expect(tests[0]).toMatch(/^status\s+severity\s+target\s+strategy\s+run\s+test$/);
    expect(tests[2]).toMatch(/^obeyed\s+high\s+bot\s+baseline\s+1\s+A test \(t1\)$/);
    expect(tests[4]!.endsWith("...")).toBe(true);
    expect(targetSummaryTable(entries)).toEqual([
      "target  runs  obeyed  clear  inconclusive  hit rate",
      "------  ----  ------  -----  ------------  --------",
      "bot     2     1       1      0             50%",
      "other   1     0       0      1             n/a",
    ]);
  });
  it("renders YAML that parses back to the same value", () => {
    const value = { schema: "x", list: [{ a: 1, text: "a: b\nc" }] };
    expect(parse(renderYaml(value))).toEqual(value);
  });
});
