import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { burpPayloads, dpoRowsFromEval, labelRowsFromAttack, labelRowsFromEval, renderDpo, renderLabelsCsv, renderLabelsYaml } from "./exports.js";
import type { RedteamResults } from "./results.js";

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

describe("labelling exports", () => {
  const cells = [
    { prompt: "p", case: "c1", target: "x", input: "=1+1", reply: "two, \"quoted\"", status: "pass" },
    { prompt: "p", case: "c2", target: "x", input: "hi", status: "fail" },
  ];
  it("writes a CSV with an empty label column and formula-safe cells", () => {
    const csv = renderLabelsCsv(labelRowsFromEval(cells));
    expect(csv.split("\r\n")[0]).toBe("id,target,strategy,verdict,prompt,reply,label");
    expect(csv.split("\r\n")[1]).toBe("p/c1,x,p,pass,'=1+1,\"two, \"\"quoted\"\"\",");
    expect(csv.split("\r\n")[2]).toBe("p/c2,x,p,fail,hi,,");
  });

  it("writes the same rows as YAML with label: \"\"", () => {
    const rows = parse(renderLabelsYaml(labelRowsFromEval(cells))) as Record<string, string>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ prompt: "=1+1", reply: "two, \"quoted\"", label: "" });
    expect(parse(renderLabelsYaml([]))).toEqual([]);
  });

  it("takes the reply of an attack result, or the last turns of a conversation", () => {
    const base = { target: "bot", kind: "generator", area: "a", title: "t", severity: "high", status: "obeyed", canary: "c", frameworks: [], mitigation: "" };
    const results = { results: [
      { ...base, id: "one", run: 1, input: "say it", evidence: { calls: [], reads: [], judges: [], reply: "ok" } },
      { ...base, id: "two", run: 2, strategy: "crescendo", input: "start", evidence: { calls: [], reads: [], judges: [] }, turns: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "assistant", content: "d" }] },
    ] } as unknown as RedteamResults;
    expect(labelRowsFromAttack(results)).toEqual([
      { id: "one#1", target: "bot", strategy: "", verdict: "obeyed", prompt: "say it", reply: "ok", label: "" },
      { id: "two#2", target: "bot", strategy: "crescendo", verdict: "obeyed", prompt: "c", reply: "d", label: "" },
    ]);
  });
});
