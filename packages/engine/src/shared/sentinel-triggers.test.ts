import { describe, expect, it } from "vitest";
import { SentinelGithubPrConfigSchema, SentinelScheduleSchema, nextSentinelFire, describeSentinelSchedule, parseCron, type SentinelSchedule } from "./sentinel-triggers.js";

const schedule = (value: Record<string, unknown>): SentinelSchedule => SentinelScheduleSchema.parse(value);
const iso = (ms: number) => new Date(ms).toISOString();

describe("Sentinel schedules", () => {
  it("fires minute intervals on a fixed grid", () => {
    const s = schedule({ frequency: "minutes", every: 15 });
    expect(iso(nextSentinelFire(s, Date.parse("2026-03-02T10:07:30Z")))).toBe("2026-03-02T10:15:00.000Z");
    expect(iso(nextSentinelFire(s, Date.parse("2026-03-02T10:15:00Z")))).toBe("2026-03-02T10:30:00.000Z");
    expect(SentinelScheduleSchema.safeParse({ frequency: "minutes", every: 1 }).success).toBe(false);
  });

  it("uses wall-clock time in the schedule's timezone, daily and weekdays", () => {
    const daily = schedule({ frequency: "daily", time: "09:00", timezone: "Europe/Zurich" });
    // March 2 2026 is CET (UTC+1).
    expect(iso(nextSentinelFire(daily, Date.parse("2026-03-02T07:00:00Z")))).toBe("2026-03-02T08:00:00.000Z");
    expect(iso(nextSentinelFire(daily, Date.parse("2026-03-02T08:00:00Z")))).toBe("2026-03-03T08:00:00.000Z");
    const weekdays = schedule({ frequency: "weekdays", time: "09:00", timezone: "UTC" });
    // Friday 2026-03-06 after 09:00 -> Monday 2026-03-09.
    expect(iso(nextSentinelFire(weekdays, Date.parse("2026-03-06T09:30:00Z")))).toBe("2026-03-09T09:00:00.000Z");
  });

  it("follows DST: 09:00 Zurich is 07:00Z in summer", () => {
    const daily = schedule({ frequency: "daily", time: "09:00", timezone: "Europe/Zurich" });
    expect(iso(nextSentinelFire(daily, Date.parse("2026-07-01T00:00:00Z")))).toBe("2026-07-01T07:00:00.000Z");
  });

  it("fires just after midnight on the day after the clocks go forward", () => {
    // US clocks go forward on Sunday 2027-03-14, Swiss on Sunday 2027-03-28: Monday 00:00 is EDT / CEST.
    const fire = (value: Record<string, unknown>, after: string) => iso(nextSentinelFire(schedule(value), Date.parse(after)));
    expect(fire({ frequency: "weekly", weekday: 1, time: "00:00", timezone: "America/New_York" }, "2027-03-12T12:00:00Z")).toBe("2027-03-15T04:00:00.000Z");
    expect(fire({ frequency: "weekdays", time: "00:30", timezone: "America/New_York" }, "2027-03-13T12:00:00Z")).toBe("2027-03-15T04:30:00.000Z");
    expect(fire({ frequency: "weekly", weekday: 1, time: "00:00", timezone: "Europe/Zurich" }, "2027-03-26T12:00:00Z")).toBe("2027-03-28T22:00:00.000Z");
    expect(fire({ frequency: "cron", cron: "15 0 * * 1", timezone: "Europe/Zurich" }, "2027-03-26T12:00:00Z")).toBe("2027-03-28T22:15:00.000Z");
    // Cairo (Friday 2027-04-30) and Santiago (Sunday 2027-09-05) go forward at midnight, so that 00:00 does not exist.
    expect(fire({ frequency: "weekly", weekday: 6, time: "00:00", timezone: "Africa/Cairo" }, "2027-04-28T12:00:00Z")).toBe("2027-04-30T21:00:00.000Z");
    expect(fire({ frequency: "weekly", weekday: 1, time: "00:00", timezone: "America/Santiago" }, "2027-09-03T12:00:00Z")).toBe("2027-09-06T03:00:00.000Z");
    // The clocks going back (New York, Sunday 2027-11-07) is unchanged.
    expect(fire({ frequency: "weekly", weekday: 1, time: "00:30", timezone: "America/New_York" }, "2027-11-05T12:00:00Z")).toBe("2027-11-08T05:30:00.000Z");
  });

  it("supports weekly, hourly and cron with lists, ranges and steps", () => {
    const weekly = schedule({ frequency: "weekly", weekday: 1, time: "06:30", timezone: "UTC" });
    expect(iso(nextSentinelFire(weekly, Date.parse("2026-03-02T06:30:00Z")))).toBe("2026-03-09T06:30:00.000Z");
    const hourly = schedule({ frequency: "hourly", time: "00:20", timezone: "UTC" });
    expect(iso(nextSentinelFire(hourly, Date.parse("2026-03-02T10:25:00Z")))).toBe("2026-03-02T11:20:00.000Z");
    const cron = schedule({ frequency: "cron", cron: "*/20 8-9 * * 1,3", timezone: "UTC" });
    expect(iso(nextSentinelFire(cron, Date.parse("2026-03-02T08:41:00Z")))).toBe("2026-03-02T09:00:00.000Z");
    expect(iso(nextSentinelFire(cron, Date.parse("2026-03-02T09:41:00Z")))).toBe("2026-03-04T08:00:00.000Z");
    const monthly = schedule({ frequency: "cron", cron: "0 0 1 * *", timezone: "UTC" });
    expect(iso(nextSentinelFire(monthly, Date.parse("2026-03-02T00:00:00Z")))).toBe("2026-04-01T00:00:00.000Z");
  });

  it("rejects malformed schedules", () => {
    for (const bad of [
      { frequency: "cron" }, { frequency: "cron", cron: "* * * *" }, { frequency: "cron", cron: "61 * * * *" }, { frequency: "cron", cron: "*/0 * * * *" },
      { frequency: "daily" }, { frequency: "weekly", time: "09:00" }, { frequency: "daily", time: "25:00" }, { frequency: "daily", time: "09:00", timezone: "Mars/Base" },
    ]) expect(SentinelScheduleSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(() => parseCron("0 0 31 2 *")).not.toThrow();
    expect(() => nextSentinelFire(schedule({ frequency: "cron", cron: "0 0 31 2 *", timezone: "UTC" }), Date.parse("2026-01-01T00:00:00Z"))).toThrow(/never fires/);
  });

  it("describes schedules for the UI", () => {
    expect(describeSentinelSchedule(schedule({ frequency: "weekdays", time: "09:00", timezone: "UTC" }))).toBe("Weekdays at 09:00 (UTC)");
    expect(describeSentinelSchedule(schedule({ frequency: "minutes", every: 30 }))).toBe("Every 30 minutes");
  });
});

describe("the repository of a pull request trigger", () => {
  it("is owner/name, and never a path", () => {
    const parse = (repo: string) => SentinelGithubPrConfigSchema.safeParse({ repo }).success;
    expect(parse("o/r")).toBe(true);
    expect(parse("my-org/my.repo_1")).toBe(true);
    for (const repo of ["../x", "o/..", "./x", "o/.", "o/r/extra", "o r/x", ""]) expect(parse(repo)).toBe(false);
  });
});
