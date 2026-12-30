import { describe, expect, it } from "vitest";
import { elapsed, JOB_LABEL, JOB_TONE, jobDone, jobRunHref, parseSse, rerunBlocked, rerunKind, rerunLabel, type JobStatus } from "./jobs-api";

describe("job helpers", () => {
  it("labels every status and links only a finished job with a run", () => {
    const statuses: JobStatus[] = ["running", "passed", "failed", "inconclusive", "error", "cancelled"];
    for (const status of statuses) expect([JOB_LABEL[status], JOB_TONE[status]].every(Boolean)).toBe(true);
    expect(statuses.filter(jobDone)).toEqual(statuses.slice(1));
    const runId = "20261201T000000Z-aaaaaaaa";
    expect(jobRunHref({ runId, kind: "evals", config: "a/redteam.yaml", status: "failed" })).toBe(`/evals/runs/${runId}?config=a%2Fredteam.yaml`);
    expect(jobRunHref({ runId, kind: "run", config: "a/redteam.yaml", status: "failed" })).toBe(`/redteam/runs/${runId}?workspace=security&config=a%2Fredteam.yaml`);
    expect(jobRunHref({ runId, kind: "evals", config: "redteam.yaml", status: "running" })).toBeUndefined();
    expect(jobRunHref({ config: "redteam.yaml", kind: "evals", status: "error" })).toBeUndefined();
  });

  it("formats elapsed time", () => {
    const start = "2026-12-01T00:00:00.000Z";
    expect(elapsed(start, "2026-12-01T00:00:12.400Z", 0)).toBe("12s");
    expect(elapsed(start, undefined, Date.parse(start) + 185_000)).toBe("3m 05s");
    expect(elapsed(start, "2026-12-01T01:02:00.000Z", 0)).toBe("1h 02m");
  });

  it("parses event frames, drops heartbeats and keeps the unfinished rest", () => {
    const { frames, rest } = parseSse(': ping\n\nevent: output\ndata: {"lines":["a"]}\n\nevent: end\ndata: {"st');
    expect(frames).toEqual([{ event: "output", data: '{"lines":["a"]}' }]);
    expect(rest).toBe('event: end\ndata: {"st');
  });

  it("labels re-runs of failed tests and resumed runs", () => {
    expect(rerunLabel({})).toBeUndefined();
    expect(rerunLabel({ onlyFailed: "previous" })).toBe("only failed of previous");
    expect(rerunLabel({ onlyFailed: "20261201T000000Z-aaaaaaaa" })).toBe("only failed of 20261201T000000Z-aaaaaaaa");
    expect(rerunLabel({ resume: "20261201T000000Z-aaaaaaaa" })).toBe("resume 20261201T000000Z-aaaaaaaa");
  });
});

describe("re-run of a saved run", () => {
  it("re-scores production trace runs and re-runs evals and attacks", () => {
    expect(rerunKind({ kind: "eval", tags: { source: "production-traces" } })).toBe("traces");
    expect(rerunKind({ kind: "eval" })).toBe("evals");
    expect(rerunKind({ kind: "attack", tags: { source: "production-traces" } })).toBe("run");
  });

  it("blocks a re-score without tracing.pull and says why", () => {
    const config = { path: "/p/redteam.yaml", exists: true, kind: "run" as const };
    expect(rerunBlocked("traces", config)).toMatch(/tracing\.pull/);
    expect(rerunBlocked("traces", { ...config, pull: true })).toBeUndefined();
    expect(rerunBlocked("evals", config)).toBeUndefined();
    expect(rerunBlocked("evals", { ...config, exists: false })).toMatch(/not in the project/);
  });
});
