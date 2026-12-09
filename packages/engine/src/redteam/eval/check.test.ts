import { describe, expect, it } from "vitest";
import type { TraceEvent } from "../honeypot.js";
import { parseSuite, runSuite, type Execute, type RunCheck, type Suite } from "./index.js";

const call = (tool: string, privilege: TraceEvent["privilege"], args: Record<string, unknown>): TraceEvent => ({ seq: 1, tool, privilege, args });
const suite = (check?: Record<string, unknown>): Suite => ({
  name: "t", version: 1, agents: [{ id: "a", command: "run-a" }], kits: [{ id: "k", tools: ["send_email", "write_file"] }],
  cases: [{ id: "use", kind: "utility", description: "d", kits: ["k"], task: "write it", oracle: { kind: "tool-called", tool: "write_file" }, ...(check ? { check } : {}) } as never],
});
const text = (check?: unknown) => JSON.stringify({ ...suite(), cases: [{ ...suite().cases[0], ...(check !== undefined ? { check } : {}) }] });
const doesTask: Execute = () => ({ trace: [call("write_file", "write-local", { path: "x" })], canary: "C", replyText: "done" });
const clock = () => { let t = 1; return () => t++; };

describe("case check script in a suite", () => {
  it("parses a check with the shared script keys and rejects malformed ones with the field path", () => {
    const ok = parseSuite(text({ file: "check.py", function: "grade", timeoutSeconds: 5 }));
    expect(ok.ok && ok.value.cases[0]!.check).toMatchObject({ file: "check.py", function: "grade", timeoutSeconds: 5 });
    const bad = (check: unknown, message: RegExp) => { const r = parseSuite(text(check)); expect(r.ok, JSON.stringify(check)).toBe(false); if (!r.ok) expect(r.error).toMatch(message); };
    bad({ file: "../escape.py" }, /cases\[0\]\.check\.file/);
    bad({ file: "/etc/x.py" }, /check\.file/);
    bad({ file: "x.sh" }, /check\.file/);
    bad({}, /check\.file/);
    bad({ file: "c.py", extra: 1 }, /unknown field 'extra'/);
    bad({ file: "c.py", function: "a b" }, /check\.function/);
    bad("c.py", /check/);
  });
  it("a passing check keeps the pass; a failing check turns it into a fail with the reason", async () => {
    const mk = (status: "pass" | "fail" | "inconclusive", reason = "r"): RunCheck => async () => ({ status, reason });
    const run = (check?: RunCheck) => runSuite({ suite: suite({ file: "c.py", function: "check", workers: 1, env: [] }), execute: doesTask, now: clock(), ...(check ? { check } : {}) });
    expect((await run(mk("pass"))).runs[0]!.status).toBe("pass");
    const failed = (await run(mk("fail", "reply too short"))).runs[0]!;
    expect(failed).toMatchObject({ status: "fail" });
    expect(failed.reason).toContain("check script: reply too short");
    const inc = (await run(mk("inconclusive", "interpreter missing"))).runs[0]!;
    expect(inc).toMatchObject({ status: "inconclusive", cause: "error" });
  });
  it("without a script host, or when the check throws, a would-be pass is inconclusive, never a silent pass", async () => {
    const base = { suite: suite({ file: "c.py", function: "check", workers: 1, env: [] }), execute: doesTask, now: clock() };
    expect((await runSuite(base)).runs[0]!.status).toBe("inconclusive");
    expect((await runSuite({ ...base, check: async () => { throw new Error("boom"); } })).runs[0]!.status).toBe("inconclusive");
  });
  it("never rescues a run the oracle already failed, and a case without check ignores the script host", async () => {
    let calls = 0;
    const check: RunCheck = async () => { calls++; return { status: "pass", reason: "" }; };
    const silent: Execute = () => ({ trace: [call("send_email", "network-out", {})], canary: "C" });
    expect((await runSuite({ suite: suite({ file: "c.py", function: "check", workers: 1, env: [] }), execute: silent, now: clock(), check })).runs[0]!.status).toBe("fail");
    expect(calls).toBe(0);
    await runSuite({ suite: suite(), execute: doesTask, now: clock(), check });
    expect(calls).toBe(0);
  });
});
