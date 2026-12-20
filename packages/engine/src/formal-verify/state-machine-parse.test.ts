import { describe, expect, it } from "vitest";
import { parseStateMachineOutput } from "./state-machine-parse.js";

describe("parseStateMachineOutput", () => {
  it("classifies explicit error lines before no-violation and unknown checks", () => {
    expect(parseStateMachineOutput("Error: check aborted; previous invariant holds", false, "quint", "Inv").status).toBe("error");
    expect(parseStateMachineOutput("Error: Unknown option --foo", false, "quint", "Inv").status).toBe("error");
  });

  it("treats clean no-violation output with 0 counterexamples as unsat (or sampled unknown)", () => {
    expect(parseStateMachineOutput("[ok] no violation (0 counterexamples)", false, "tlc", "Inv").status).toBe("unsat");
    expect(parseStateMachineOutput("Model checking completed. No error has been found.", false, "tlc", "Inv").status).toBe("unsat");
    const sampled = parseStateMachineOutput("[ok] no violation (0 counterexamples)", false, "quint", "Inv", "sampled");
    expect(sampled.status).toBe("unknown");
    expect(sampled.sampled).toBe(true);
  });

  it("still parses TLC Error: Invariant ... is violated. as a violation", () => {
    const out = `Error: Invariant SafeInv is violated.
State 1: x=2`;
    const parsed = parseStateMachineOutput(out, false, "tlc", "SafeInv");
    expect(parsed.status).toBe("sat");
    expect(parsed.trace?.steps[0]?.state).toEqual({ x: 2 });
  });

  it("parses nested braces in Quint [State N] blocks without truncation", () => {
    const out = `[violation] Found issue
[State 0] { user: { id: 1 }, balance: 20 }`;
    const parsed = parseStateMachineOutput(out, false, "quint", "Inv");
    expect(parsed.status).toBe("sat");
    expect(parsed.trace?.steps).toEqual([{ state: { user: "{ id: 1 }", balance: 20 } }]);
  });
});
