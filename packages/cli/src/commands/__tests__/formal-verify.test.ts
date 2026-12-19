import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { SolverRegistry, type SolverBackend } from "@0/engine";
import { registerFormalVerifyCommand, runFormalVerifyCommand } from "../formal-verify.js";

function fakeZ3(): SolverBackend {
  return {
    id: "z3",
    probe: async () => ({ id: "z3", available: true, detail: "fake" }),
    check: async () => ({
      status: "sat",
      backend: "z3",
      durationMs: 1,
      witness: { backend: "z3", assignments: { role: "member", caller_tenant: 1, resource_tenant: 2, scope: "*" } },
    }),
  };
}

describe("0 verify CLI", () => {
  it("registers a top-level verify command distinct from findings verify", () => {
    const program = new Command();
    registerFormalVerifyCommand(program);
    const cmd = program.commands.find((c) => c.name() === "verify");
    expect(cmd).toBeDefined();
    expect(cmd!.description()).toMatch(/refutation-first/i);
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

  afterEach(() => {
    process.exitCode = 0;
  });

  it("refuses a target folder without --demo: nothing is checked, exit 2", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const result = await runFormalVerifyCommand("/tmp", {}, { out: (t) => out.push(t), err: (t) => err.push(t) });
    expect(result).toBeUndefined();
    expect(out).toEqual([]);
    expect(err.join("\n")).toMatch(/cannot model your code/);
    expect(err.join("\n")).toMatch(/--demo/);
    expect(process.exitCode).toBe(2);
  });

  it("--demo is labelled as a demo, emits no findings and exits 0 even with replayed counterexamples", async () => {
    const out: string[] = [];
    const registry = new SolverRegistry({ z3: fakeZ3() });
    await runFormalVerifyCommand(undefined, { demo: true, cases: "tenant-idor", backend: "z3", json: true }, {
      out: (t) => out.push(t),
      err: () => {},
      registry,
    });
    const parsed = JSON.parse(out[0]!);
    expect(parsed.demo).toBe(true);
    expect(parsed.note).toMatch(/not your code/);
    expect(parsed.summary.confirmed).toBe(1);
    expect(parsed.emittedFindings).toEqual([]);
    expect(JSON.stringify(parsed)).not.toMatch(/"status":\s*"verified"|real target/);
    expect(process.exitCode).toBe(0);
  });

  it("--demo text output says it is a demo", async () => {
    const out: string[] = [];
    const registry = new SolverRegistry({ z3: fakeZ3() });
    await runFormalVerifyCommand(undefined, { demo: true, cases: "tenant-idor", backend: "z3" }, {
      out: (t) => out.push(t),
      err: () => {},
      registry,
    });
    expect(out[0]).toMatch(/^Demo: .*not your code/);
    expect(out.join("\n")).not.toMatch(/verified|real target/i);
    expect(process.exitCode).toBe(0);
  });
});
