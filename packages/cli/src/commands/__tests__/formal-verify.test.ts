import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerFormalVerifyCommand, runFormalVerifyCommand } from "../formal-verify.js";

describe("0 verify CLI", () => {
  it("registers a top-level verify command distinct from findings verify", () => {
    const program = new Command();
    registerFormalVerifyCommand(program);
    const cmd = program.commands.find((c) => c.name() === "verify");
    expect(cmd).toBeDefined();
    expect(cmd!.description()).toMatch(/refutation-first/i);
    expect(cmd!.description()).toMatch(/findings verify/i);
  });

  it("--check-solvers returns structured solver probes", async () => {
    const lines: string[] = [];
    const result = await runFormalVerifyCommand(undefined, { checkSolvers: true, json: true }, {
      out: (t) => lines.push(t),
      err: () => {},
    });
    expect(result).toBeDefined();
    expect(lines[0]).toBeDefined();
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.solvers.some((s: { id: string }) => s.id === "z3")).toBe(true);
  });
});
