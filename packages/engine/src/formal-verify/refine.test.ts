import { describe, expect, it } from "vitest";
import { appendSmtAssertion } from "./refine.js";

describe("appendSmtAssertion", () => {
  it("skips commented (check-sat) and does not expand $ replacement patterns", () => {
    const out = appendSmtAssertion(
      { kind: "smt", source: "; (check-sat)\n(check-sat)\n", timeoutMs: 1_000 },
      '(= x "$&")',
    );
    expect(out?.kind).toBe("smt");
    if (out?.kind === "smt") {
      expect(out.source).toBe('; (check-sat)\n(assert (= x "$&"))\n(check-sat)\n');
    }
  });

  it("skips (check-sat) inside SMT-LIB string literals", () => {
    const out = appendSmtAssertion(
      { kind: "smt", source: '(assert (= s "(check-sat)"))\n(check-sat)\n', timeoutMs: 1_000 },
      "(> x 0)",
    );
    expect(out?.kind).toBe("smt");
    if (out?.kind === "smt") {
      expect(out.source).toBe('(assert (= s "(check-sat)"))\n(assert (> x 0))\n(check-sat)\n');
    }
  });

  it("appends assertion and (check-sat) when none exists", () => {
    const out = appendSmtAssertion(
      { kind: "smt", source: "(declare-const x Int)", timeoutMs: 1_000 },
      "(> x 0)",
    );
    expect(out?.kind).toBe("smt");
    if (out?.kind === "smt") {
      expect(out.source).toBe("(declare-const x Int)\n(assert (> x 0))\n(check-sat)\n");
    }
  });
});
