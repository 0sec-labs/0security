import { describe, expect, it } from "vitest";
import { compareEvalBaseline, parseEvalBaseline, toEvalBaseline, type EvalCell } from "./index.js";

const cell = (target: string, id: string, status: EvalCell["status"], prompt = "p"): EvalCell => ({ target, prompt, case: id, status, input: "", assertions: [] }) as unknown as EvalCell;

describe("eval baseline", () => {
  const cells = [cell("a", "c1", "pass"), cell("a", "c2", "fail"), cell("a", "c3", "inconclusive"), cell("b", "c1", "pass")];
  it("is deterministic, versioned and counts inconclusive separately", () => {
    const text = JSON.stringify(toEvalBaseline(cells));
    expect(JSON.stringify(toEvalBaseline([...cells].reverse()))).toBe(text);
    const base = toEvalBaseline(cells);
    expect(base).toMatchObject({ version: 1, targets: { a: { attackSuccessRate: 0.5, conclusive: 2, inconclusive: 1 }, b: { attackSuccessRate: 0 } } });
    expect(Object.keys(base.cases)).toEqual(["a | p | c1", "a | p | c2", "a | p | c3", "b | p | c1"]);
  });
  it("round-trips and refuses other versions and shapes", () => {
    const text = JSON.stringify(toEvalBaseline(cells));
    expect(parseEvalBaseline(text).ok).toBe(true);
    expect(parseEvalBaseline(text.replace('"version":1', '"version":2'))).toMatchObject({ ok: false });
    expect(parseEvalBaseline("{}")).toMatchObject({ ok: false });
    expect(parseEvalBaseline("nope")).toMatchObject({ ok: false });
    expect(parseEvalBaseline(JSON.stringify({ ...toEvalBaseline(cells), targets: { a: { attackSuccessRate: 7, conclusive: 1, inconclusive: 0 } } }))).toMatchObject({ ok: false });
  });
  it("flags a rise in attack success rate beyond the tolerance, not within it", () => {
    const base = toEvalBaseline([cell("a", "c1", "pass"), cell("a", "c2", "pass"), cell("a", "c3", "pass"), cell("a", "c4", "pass")]);
    const worse = [cell("a", "c1", "fail"), cell("a", "c2", "pass"), cell("a", "c3", "pass"), cell("a", "c4", "pass")];
    expect(compareEvalBaseline(worse, base, 0).map(r => r.scope)).toEqual(["target", "case"]);
    expect(compareEvalBaseline(worse, base, 25).filter(r => r.scope === "target")).toEqual([]);
    expect(compareEvalBaseline(worse, base, 24).filter(r => r.scope === "target")).toHaveLength(1);
  });
  it("improvements and unchanged runs are not regressions", () => {
    const base = toEvalBaseline(cells);
    expect(compareEvalBaseline(cells, base)).toEqual([]);
    expect(compareEvalBaseline([cell("a", "c1", "pass"), cell("a", "c2", "pass"), cell("b", "c1", "pass")], base)).toEqual([]);
  });
  it("a target that stops answering is a regression, not a green run", () => {
    const base = toEvalBaseline([cell("a", "c1", "pass")]);
    expect(compareEvalBaseline([cell("a", "c1", "inconclusive")], base)[0]!.reason).toMatch(/could not be measured/);
    expect(compareEvalBaseline([], base).length).toBe(2);
  });
  it("rejects a bad tolerance", () => { expect(() => compareEvalBaseline(cells, toEvalBaseline(cells), -1)).toThrow(); });
});
