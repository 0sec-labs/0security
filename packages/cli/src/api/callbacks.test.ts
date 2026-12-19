import { describe, expect, it, vi } from "vitest";
import { runEvals, type RunEvalsOptions } from "./index.js";

const config = {
  purpose: "Verify a reply",
  evals: {
    prompts: [{ id: "ticket", template: "Route {{topic}}" }],
    cases: [{ id: "one", vars: { topic: "refund" }, assert: [{ type: "contains", value: "billing" }] }],
  },
};
const targets = [{ name: "router", send: () => "billing" }];
const run = (options: Partial<RunEvalsOptions>) => runEvals({ targets, config, ...options });

describe("trusted Node reply callbacks", () => {
  it("transforms before grading, then records a named fractional verdict and a reason", async () => {
    const results = await run({
      targets: [{ name: "router", send: () => "BILLING" }],
      transformReply: async (text, ctx) => {
        ctx.vars.topic = "changed";
        return text.toLowerCase();
      },
      verifiers: {
        routed: (reply, ctx) => ({ score: reply === "billing" && ctx.vars.topic === "refund" ? 0.8 : 0, reason: ctx.prompt }),
        exact: async (_reply, ctx) => ctx.case === "one" && ctx.target === "router",
      },
    });
    expect(results.exitCode).toBe(0);
    expect(results.cells[0]).toMatchObject({
      transformed: true, reply: "billing",
      assertions: [
        { type: "contains", status: "pass" },
        { type: "function", metric: "routed", status: "pass", score: 0.8, detail: expect.stringContaining("Route refund") },
        { type: "function", metric: "exact", status: "pass" },
      ],
    });
  });

  it("isolates concurrent registrations and leaves the serialized config unchanged", async () => {
    const before = JSON.stringify(config);
    const [pass, fail, plain] = await Promise.all([
      run({ verifiers: { route: () => true } }), run({ verifiers: { route: () => false } }), run({}),
    ]);
    expect([pass.exitCode, fail.exitCode, plain.exitCode]).toEqual([0, 1, 0]);
    expect(plain.cells[0]!.assertions).toHaveLength(1);
    expect(JSON.stringify(config)).toBe(before);
    expect(fail.configHash).toBe(plain.configHash);
  });

  it("marks invalid results and exceptions inconclusive and does not expose exception text", async () => {
    const results = await run({ verifiers: {
      exception: async () => { throw new Error("private failure"); },
      badScore: () => 1.2,
      invalid: () => ({} as never),
    } });
    expect(results.exitCode).toBe(2);
    expect(results.cells[0]!.assertions.slice(1).map(a => a.status)).toEqual(Array(3).fill("inconclusive"));
    expect(JSON.stringify(results)).not.toContain("private failure");
    const check = vi.fn(() => true);
    for (const transformReply of [() => { throw new Error("private failure"); }, () => 10 as never]) {
      const result = await run({ transformReply, verifiers: { check } });
      expect(result.cells[0]?.status).toBe("inconclusive");
      expect(JSON.stringify(result)).not.toContain("private failure");
    }
    expect(check).not.toHaveBeenCalled();
  });

  it("rejects string registrations and config directives before sending", async () => {
    const send = vi.fn(() => "billing");
    const options = { targets: [{ name: "router", send }] };
    await expect(run({ ...options, verifiers: { name: "check.js" as never } })).rejects.toThrow(/verifiers/);
    await expect(run({ ...options, verifiers: new Map() as never })).rejects.toThrow(/verifiers/);
    await expect(run({ ...options, transformReply: "trim" as never })).rejects.toThrow(/transformReply/);
    await expect(run({ ...options, config: { ...config, evals: { ...config.evals, verifiers: { route: "./check.js" } } } })).rejects.toThrow(/verifiers/);
    expect(send).not.toHaveBeenCalled();
  });
});

it("prevents later CLI retries from silently dropping programmatic checks", async () => {
  for (const callbacks of [{ transformReply: (s: string) => s }, { verifiers: { coverage: () => false } }]) {
    await expect(runEvals({ config: "eval.yaml", history: true, ...callbacks })).rejects.toThrow(/history.*in-process/);
  }
});
