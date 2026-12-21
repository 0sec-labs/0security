import { describe, expect, it } from "vitest";
import { parseModelAssignments, parseSmtAtom, parseZ3Output } from "./z3-parse.js";

describe("parseSmtAtom", () => {
  it("parses bools, ints, strings, hex", () => {
    expect(parseSmtAtom("true")).toBe(true);
    expect(parseSmtAtom("false")).toBe(false);
    expect(parseSmtAtom("42")).toBe(42);
    expect(parseSmtAtom("(- 3)")).toBe(-3);
    expect(parseSmtAtom('"hello"')).toBe("hello");
    expect(parseSmtAtom("#x10")).toBe(16);
  });
});

describe("parseZ3Output", () => {
  it("parses sat with model", () => {
    const out = `sat
(
  (define-fun role () Role member)
  (define-fun caller_tenant () Int 1)
  (define-fun resource_tenant () Int 2)
  (define-fun scope () String "*")
  (define-fun allow () Bool true)
)`;
    const parsed = parseZ3Output(out, false);
    expect(parsed.status).toBe("sat");
    expect(parsed.witness?.assignments.caller_tenant).toBe(1);
    expect(parsed.witness?.assignments.allow).toBe(true);
  });

  it("parses unsat", () => {
    expect(parseZ3Output("unsat\n", false).status).toBe("unsat");
  });

  it("parses unknown and timeout", () => {
    expect(parseZ3Output("unknown\n", false).status).toBe("unknown");
    expect(parseZ3Output("", true).status).toBe("timeout");
  });

  it("handles malformed output without throwing", () => {
    const parsed = parseZ3Output("garbage soup", false);
    expect(parsed.status).toBe("error");
  });

  it("parses get-value pairs", () => {
    const assignments = parseModelAssignments(`((price 100) (qty 2) (total 0))`);
    expect(assignments.price).toBe(100);
    expect(assignments.total).toBe(0);
  });

  it("returns error when Z3 (error ...) mentions sat or unsat", () => {
    const satErr = parseZ3Output('(error "line 4: cannot get-value when result is not sat")', false);
    expect(satErr.status).toBe("error");
    const unsatErr = parseZ3Output('(error "expected unsat")', false);
    expect(unsatErr.status).toBe("error");
  });

  it("keeps the verdict when an (error ...) line follows it", () => {
    // What z3 prints for the (get-model) the runner appends after an unsat check.
    const unsat = parseZ3Output('unsat\n(error "line 9 column 10: model is not available")', false);
    expect(unsat.status).toBe("unsat");
    const sat = parseZ3Output('sat\n(error "failed to produce model")', false);
    expect(sat.status).toBe("sat");
  });

  it("preserves semicolons, parentheses, and escaped quotes inside string literals", () => {
    const model = `
      ; real comment
      (define-fun path () String "/admin;x")
      (define-fun expr () String "/admin)x")
      (define-fun quote () String "a""b;c)d")
    `;
    const assignments = parseModelAssignments(model);
    expect(assignments.path).toBe("/admin;x");
    expect(assignments.expr).toBe("/admin)x");
    expect(assignments.quote).toBe('a"b;c)d');
  });
});
