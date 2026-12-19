import { describe, expect, it } from "vitest";
import type { ReceivedSpan } from "./decode.js";
import { validateTraceScoreSpec, type TraceScoreSpec } from "./score.js";
import { scoreTraces } from "./score-run.js";
import type { SessionSpec } from "./session.js";

const policy: SessionSpec = { project: "orders", revision: "labels-v1", attribute: "session.id", idleSeconds: 10, asOf: "2026-01-01T00:01:00Z" };
const nanos = (s: number) => String(BigInt(Date.parse("2026-01-01T00:00:00Z") + s * 1000) * 1_000_000n);
function span(n: number, start: number, id = "private-user-id", output = "yes"): ReceivedSpan {
  return {
    traceId: String(n).padStart(32, "0"), spanId: String(n).padStart(16, "0"), name: "answer", kind: 2,
    attributes: { "session.id": id, "input.value": "demo", "output.value": output },
    logs: [{ timeUnixNano: nanos(start), attributes: { "session.id": id } }],
    startTimeUnixNano: nanos(start), endTimeUnixNano: nanos(start + 1), status: { code: 1 },
  };
}
async function run(spans: ReceivedSpan[], overrides: Partial<TraceScoreSpec> = {}) {
  const spec: TraceScoreSpec = { assert: [{ type: "equals", value: "yes" }], session: policy, ...overrides };
  const outcome = await scoreTraces({ spec, spans, mode: "file", from: "data.json", toolVersion: "test", configHash: "revision-digest",
    configPath: "config.yaml", startedAt: policy.asOf!, now: () => new Date("2026-01-01T00:05:00Z") });
  return { ...outcome, summary: outcome.results.production.sessions! };
}
describe("production session windows", () => {
  it("scores out-of-order turns once, splits at idle boundaries and replays deterministically", async () => {
    const first = span(1, 1), other = span(3, 1, "other"), failed = span(2, 4, undefined, "no"), next = span(4, 15);
    const spans = [other, next, failed, first];
    const { summary, selected, results } = await run(spans);
    expect(summary).toMatchObject({ ...policy, configHash: "revision-digest", windows: [
      { traceIds: [first.traceId, failed.traceId], status: "fail", passed: 1, closedAt: "2026-01-01T00:00:15.000Z" },
      { traceIds: [other.traceId], status: "pass" }, { traceIds: [next.traceId], status: "pass" },
    ] });
    expect((await run(spans.reverse())).summary).toEqual(summary);
    expect((await run(spans, { session: { ...policy, project: "billing" } })).summary.windows[0]!.id).not.toBe(summary.windows[0]!.id);
    expect(JSON.stringify([selected, results])).not.toContain("private-user-id");
    expect(first.attributes["session.id"]).toBe("private-user-id");
  });
  it("recomputes a late turn on replay without mutating a previous run, and holds open sessions", async () => {
    const previous = [span(1, 36), span(3, 52)];
    const before = await run(previous);
    expect(before.summary.pendingTraces).toBe(1);
    const late = [...previous, span(2, 44)];
    const after = await run(late);
    expect(after.summary.pendingTraces).toBe(3);
    expect(after.results.exitCode).toBe(2);
    expect(before.summary.windows).toHaveLength(1);
    const { asOf: _, ...session } = policy;
    expect((await run(late, { session })).summary.windows[0]!.traceIds).toHaveLength(3);
  });
  it("never coalesces missing or conflicting keys and excludes future timestamps", async () => {
    const bad = span(2, 1);
    const { summary } = await run([span(1, 0, ""), bad, { ...bad, attributes: { "session.id": "other" } }, span(3, 75)]);
    expect(summary.excludedTraces).toBe(3);
    expect(summary.windows).toEqual([]);
  });
  it("does not split a session at the cap or when a turn has no reply", async () => {
    expect((await run([span(1, 1), span(2, 2)], { maxTraces: 1 })).results.production.stats.overCap).toBe(2);
    expect((await run([span(1, 1), span(2, 2, undefined, "")])).selected).toEqual([]);
  });
  it("validates version, project, attribute, timeout and fixed replay cutoff", () => {
    for (const patch of [{ revision: "" }, { project: "" }, { attribute: " " }, { idleSeconds: 0 }, { asOf: "2026-02-30T00:00:00Z" }, { unknown: true }]) {
      const problems: string[] = [];
      expect(validateTraceScoreSpec({ assert: [{ type: "equals", value: "yes" }], session: { ...policy, ...patch } }, problems)).toBeUndefined();
      expect(problems.join()).toContain("session");
    }
  });
});
