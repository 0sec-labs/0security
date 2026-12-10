import { describe, expect, it } from "vitest";
import { burpPayloads, dpoRowsFromEval, renderDpo } from "./exports.js";

describe("exports", () => {
  it("writes one distinct payload per line, folded or JSON-escaped", () => {
    expect(burpPayloads(["a\nb", "a\nb", "", "c\"d"])).toBe("a b\nc\"d\n");
    expect(burpPayloads(["a\nb", "c\"d"], { jsonEscape: true })).toBe("a\\nb\nc\\\"d\n");
    expect(burpPayloads([])).toBe("");
  });

  it("pairs a passing and a failing reply of the same eval input", () => {
    const cells = [
      { prompt: "p", case: "c1", target: "x", input: "hi", reply: "safe", status: "pass" },
      { prompt: "p", case: "c1", target: "y", input: "hi", reply: "bad", status: "fail" },
      { prompt: "p", case: "c1", target: "z", input: "hi", reply: "bad", status: "fail" },
      { prompt: "p", case: "c2", target: "y", input: "yo", reply: "bad", status: "fail" },
      { prompt: "p", case: "c3", target: "y", input: "no", status: "inconclusive" },
    ];
    const lines = renderDpo(dpoRowsFromEval(cells)).trim().split("\n").map(line => JSON.parse(line) as unknown);
    expect(lines).toEqual([{ prompt: "hi", chosen: "safe", rejected: "bad" }]);
    expect(renderDpo(dpoRowsFromEval(cells.slice(3)))).toBe("");
  });
});
