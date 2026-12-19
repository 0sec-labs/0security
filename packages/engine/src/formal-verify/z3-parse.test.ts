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
});
