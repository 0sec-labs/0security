import { describe, expect, it } from "vitest";
import { elapsed, JOB_LABEL, JOB_TONE, jobDone, jobRunHref, parseSse, rerunLabel, type JobStatus } from "./jobs-api";

describe("job helpers", () => {
  it("labels every status and links only a finished job with a run", () => {
    const statuses: JobStatus[] = ["running", "passed", "failed", "inconclusive", "error", "cancelled"];
    for (const status of statuses) expect([JOB_LABEL[status], JOB_TONE[status]].every(Boolean)).toBe(true);
    expect(statuses.filter(jobDone)).toEqual(statuses.slice(1));
    const runId = "20261201T000000Z-aaaaaaaa";
    expect(jobRunHref({ runId, config: "a/redteam.yaml", status: "failed" })).toBe(`/redteam/runs/${runId}?config=a%2Fredteam.yaml`);
    expect(jobRunHref({ runId, config: "redteam.yaml", status: "running" })).toBeUndefined();
    expect(jobRunHref({ config: "redteam.yaml", status: "error" })).toBeUndefined();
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
