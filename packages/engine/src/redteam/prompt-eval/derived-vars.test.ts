import { describe, expect, it } from "vitest";
import { expandDatasets } from "./datasets.js";
import { runEvals, type EvalTargetRun } from "./run.js";
import { validateEvals } from "./schema.js";

const target: EvalTargetRun = { name: "echo", kind: "chat", send: async reply => ({ ok: true, reply }) };
const read = (fields: Record<string, unknown>, problems: string[] = [], defaults = {}) => validateEvals({
  prompts: [{ id: "p", template: "{{message}}" }],
  cases: [{ id: "c", assert: [{ type: "equals", value: "{{message}}" }], ...fields }],
  defaultTest: defaults,
}, problems);

describe("derivedVars", () => {
  it("resolves dependencies after transforms without recursively expanding any input", async () => {
    const evals = read({ vars: { q: "  {{hidden}}  ", hidden: "no" }, transformVars: { q: ["trim"] },
      derivedVars: { part: "Hello {{q}}" } }, [], { derivedVars: { message: "{{part}}!", part: "overridden" } })!;
    const out = await runEvals({ evals, targets: [target] });
    expect(out.cells[0]).toMatchObject({ input: "Hello {{hidden}}!", status: "pass" });
    expect(evals.cases[0]!.vars).not.toHaveProperty("message");
  });

  it("keeps ordinary values literal by default", async () => {
    const evals = read({ vars: { message: "{{hidden}}", hidden: "no" } })!;
    expect((await runEvals({ evals, targets: [target] })).cells[0]!.input).toBe("{{hidden}}");
  });

  it("orders dependencies from conditions and ignores names bound by loops", async () => {
    const evals = read({ vars: { items: [{ title: "A" }] }, derivedVars: {
      message: "{% if show %}{% for message in items %}{{message.title}}{% endfor %}{% endif %}", show: "true",
    } })!;
    expect((await runEvals({ evals, targets: [target] })).cells[0]!.input).toBe("A");
  });

  it.each([
    [{ message: "{{message}}" }, /cycle/],
    [{ message: "{{b}}", b: "{% if message %}x{% endif %}" }, /cycle/],
    [{ message: "{{missing}}" }, /missing/],
    [{ message: "{{q | nope}}" }, /unknown filter/],
    [{ message: "x".repeat(8001) }, /8000/],
    [{ message: "ok", q: "override" }, /conflicts/],
    [{ message: "ok", constructor: "bad" }, /invalid derived/],
  ] as const)("rejects invalid declarations", (derivedVars, error) => {
    const problems: string[] = [];
    read({ vars: { q: "hi" }, derivedVars }, problems);
    expect(problems.join(" ")).toMatch(error);
  });

  it("keeps dataset values literal and never sends a missing, conflicting or oversized case", async () => {
    const config = read({ dataset: "x.csv", derivedVars: { message: "{{q}}{{q}}" } })!;
    const { evals } = expandDatasets(config, ".", () => [
      { vars: { q: "{{a}}" } }, { vars: { a: "only" } }, { vars: { q: "q", message: "dup" } }, { vars: { q: "x".repeat(10001) } },
    ]);
    const sent: string[] = [];
    const out = await runEvals({ evals, targets: [{ ...target, send: async reply => { sent.push(reply); return { ok: true, reply }; } }] });
    expect(sent).toEqual(["{{a}}{{a}}"]);
    expect(out.cells.map(c => c.status)).toEqual(["pass", "inconclusive", "inconclusive", "inconclusive"]);
  });
});
