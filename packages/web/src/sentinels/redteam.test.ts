import { describe, expect, it } from "vitest";
import { blankWatchDraft, describeFailOn, draftFromWatch, outcomeHref, outcomeSummary, watchRequestFromDraft, type RedteamWatch } from "./redteam";

describe("red team watch form", () => {
  it("builds a request: schedule, fail conditions, unsafe off by default, no alert", () => {
    const draft = { ...blankWatchDraft(), schedule: { ...blankWatchDraft().schedule, timezone: "UTC" } };
    const parsed = watchRequestFromDraft(draft);
    expect(parsed).toEqual({ ok: true, request: { config: "redteam.yaml", kind: "run", schedule: { frequency: "daily", time: "02:00", timezone: "UTC" }, failOn: { regressions: true, maxHitRate: null, minPass: null, maxPassDrop: null }, unsafeNoIsolation: false, alertUrl: null } });
  });

  it("takes a pass rate drop as the only condition, for a production traces watch", () => {
    const parsed = watchRequestFromDraft({ ...blankWatchDraft(), kind: "traces", regressions: false, maxPassDrop: "10" });
    expect(parsed).toMatchObject({ ok: true, request: { kind: "traces", failOn: { regressions: false, maxPassDrop: 10 } } });
    expect(watchRequestFromDraft({ ...blankWatchDraft(), maxPassDrop: "-1" })).toMatchObject({ ok: false, error: "Max pass drop must be 0 to 100." });
    expect(describeFailOn({ regressions: false, maxHitRate: null, minPass: null, maxPassDrop: 10 })).toBe("Pass drop > 10 pts");
  });

  it("refuses bad input and keeps a stored alert URL when editing", () => {
    const draft = blankWatchDraft();
    expect(watchRequestFromDraft({ ...draft, config: "a.json" })).toMatchObject({ ok: false });
    expect(watchRequestFromDraft({ ...draft, maxHitRate: "120" })).toMatchObject({ ok: false, error: "Max hit rate must be 0 to 100." });
    expect(watchRequestFromDraft({ ...draft, regressions: false })).toMatchObject({ ok: false, error: "Choose at least one fail condition." });
    expect(watchRequestFromDraft({ ...draft, alertUrl: "http://hooks.example.com/x" })).toMatchObject({ ok: false });
    expect(watchRequestFromDraft({ ...draft, alertUrl: "http://localhost:9/x" })).toMatchObject({ ok: true, request: { alertUrl: "http://localhost:9/x" } });
    const editing = watchRequestFromDraft({ ...draft, regressions: false, minPass: "80" }, true);
    expect(editing.ok && "alertUrl" in editing.request).toBe(false);
    expect(editing).toMatchObject({ ok: true, request: { failOn: { regressions: false, maxHitRate: null, minPass: 80 } } });
  });

  it("round-trips a stored watch and describes it", () => {
    const watch = { id: "rtw_1", config: "evals/a.yaml", kind: "evals", schedule: { frequency: "weekly", time: "03:00", weekday: 1, timezone: "UTC" }, failOn: { regressions: true, maxHitRate: 20, minPass: null }, unsafeNoIsolation: true } as unknown as RedteamWatch;
    const draft = draftFromWatch(watch);
    expect(draft).toMatchObject({ config: "evals/a.yaml", kind: "evals", maxHitRate: "20", minPass: "", unsafeNoIsolation: true, alertUrl: "" });
    expect(watchRequestFromDraft(draft, true)).toMatchObject({ ok: true, request: { schedule: { frequency: "weekly", weekday: 1, time: "03:00" } } });
    expect(describeFailOn(watch.failOn)).toBe("Regressions, hit rate > 20%");
  });

  it("summarises outcomes and links to the run report with its config", () => {
    expect(outcomeSummary({ at: "", trigger: "schedule", status: "regressed", passRate: 82, regressions: 3, byCategory: [{ category: "Injection", count: 2 }, { category: "PII", count: 1 }], reasons: ["3 new failures"], alert: "sent" })).toBe("pass 82% · 3 new · Injection 2, PII 1 · alert sent");
    expect(outcomeSummary({ at: "", trigger: "manual", status: "skipped", reasons: ["2 jobs are already running."] })).toBe("2 jobs are already running.");
    expect(outcomeHref({ at: "", trigger: "manual", status: "passed", runId: "20261209T020000Z-aaaaaaaa", reasons: [] }, "evals/a.yaml", "evals")).toBe("/evals/runs/20261209T020000Z-aaaaaaaa?config=evals%2Fa.yaml");
    expect(outcomeHref({ at: "", trigger: "manual", status: "passed", runId: "20261209T020000Z-aaaaaaaa", reasons: [] }, "a.yaml", "run")).toBe("/redteam/runs/20261209T020000Z-aaaaaaaa?workspace=security&config=a.yaml");
    expect(outcomeHref({ at: "", trigger: "manual", status: "error", reasons: [] }, "a.yaml")).toBeUndefined();
  });
});
