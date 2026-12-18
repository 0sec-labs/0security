import { describe, expect, it } from "vitest";
import { routeForPath } from "@/pages/lazy-pages";
import { failingTraces, isProductionRun, passRateChange, productionRuns, serviceRates } from "./production";
import type { Cell, RunMeta, RunView } from "./types";

const run = (id: string, patch: Partial<RunMeta> = {}): RunMeta => ({
  id, kind: "eval", createdAt: "2026-12-01T10:00:00.000Z", configFile: "redteam.yaml", configHash: "abc", targets: ["support-bot"],
  total: 4, fail: 1, pass: 3, inconclusive: 0, rate: 0.25, tags: { source: "production-traces", mode: "receive" }, ...patch,
});
const cell = (caseId: string, status: Cell["status"], target = "support-bot"): Cell => ({ promptId: "trace", caseId, target, status, reply: `reply ${caseId}`, assertions: [{ kind: "contains", pass: status === "pass" ? true : status === "fail" ? false : null, reason: `why ${caseId}` }, { kind: "max-length", pass: true, reason: "ok" }] });

describe("production trace runs", () => {
  it("picks the eval runs tagged source=production-traces, newest first", () => {
    const runs = [run("a", { createdAt: "2026-12-01T10:00:00Z" }), run("b", { tags: {} }), run("c", { kind: "attack" }), run("d", { createdAt: "2026-12-03T10:00:00Z" })];
    expect(productionRuns(runs).map(r => r.id)).toEqual(["d", "a"]);
    expect(isProductionRun(run("x", { tags: { source: "other" } }))).toBe(false);
  });

  it("reports the pass rate change of the newest run against the one before", () => {
    expect(passRateChange([run("new", { rate: 0.4 }), run("old", { rate: 0.1 })])).toEqual({ latest: 0.6, previous: 0.9, change: -30 });
    expect(passRateChange([run("only")]).change).toBeNull();
    expect(passRateChange([run("new", { rate: null }), run("old")]).change).toBeNull();
  });

  it("lists failing traces first, then inconclusive ones, with their failing checks and trace rows", () => {
    const view: Pick<RunView, "matrix" | "production"> = {
      matrix: { prompts: ["trace"], cases: ["t1", "t2", "t3"], targets: ["support-bot", "billing"], cells: [cell("t1", "inconclusive"), cell("t2", "pass"), cell("t3", "fail", "billing")] },
      production: { mode: "receive", from: "http://127.0.0.1:4318/v1/traces", stats: { seen: 4, selected: 3, noOutput: 1, filtered: 0, sampledOut: 0, overCap: 0 }, sampleRate: 1, maxTraces: 50, judgeCalls: 0, maxJudgeCalls: 200, judgeRefused: 0,
        traces: [{ traceId: "t3", service: "billing", name: "agent run", spanCount: 2, errorCount: 1, toolCalls: ["lookup"], hasSpans: true }] },
    };
    const failing = failingTraces(view);
    expect(failing.map(f => `${f.traceId}:${f.status}`)).toEqual(["t3:fail", "t1:inconclusive"]);
    expect(failing[0]!.checks).toEqual([{ kind: "contains", pass: false, reason: "why t3" }]);
    expect(failing[0]!.trace?.name).toBe("agent run");
    expect(failing[1]!.trace).toBeUndefined();
    expect(serviceRates(view)).toEqual([{ service: "billing", pass: 0, fail: 1, inconclusive: 0, rate: 0 }, { service: "support-bot", pass: 1, fail: 0, inconclusive: 1, rate: 1 }]);
  });

  it("is a console route", () => {
    expect(routeForPath("/redteam/traces")).toBe("redteamTraces");
  });
});
