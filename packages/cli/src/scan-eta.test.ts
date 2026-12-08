import { describe, expect, it } from "vitest";
import { batchConcurrency, DEFAULT_MAX_BATCH_CONCURRENCY } from "./scan-batches.js";
import { BATCH_SECONDS_HIGH, BATCH_SECONDS_LOW, concurrencyText, durationText, estimateWallTime, fasterHint } from "./scan-eta.js";

describe("batchConcurrency", () => {
  it("uses a typed --concurrency exactly, even 1 for a large scan", () => {
    expect(batchConcurrency("1", 61, {})).toEqual({ value: 1, source: "flag" });
    expect(batchConcurrency("6", 2, {})).toEqual({ value: 6, source: "flag" });
  });
  it("runs up to 10 batches one at a time and more than 10 four at a time", () => {
    expect(batchConcurrency(undefined, 10, {})).toEqual({ value: 1, source: "auto" });
    expect(batchConcurrency(undefined, 11, {})).toEqual({ value: 4, source: "auto" });
    expect(batchConcurrency(undefined, 61, {})).toEqual({ value: 4, source: "auto" });
  });
  it("never passes the limit ZERO_SCAN_MAX_CONCURRENCY sets", () => {
    expect(batchConcurrency(undefined, 61, { ZERO_SCAN_MAX_CONCURRENCY: "2" })).toEqual({ value: 2, source: "auto" });
    expect(batchConcurrency(undefined, 61, { ZERO_SCAN_MAX_CONCURRENCY: "nope" }).value).toBeLessThanOrEqual(DEFAULT_MAX_BATCH_CONCURRENCY);
  });
});

describe("estimateWallTime", () => {
  it("counts waves of batches that run at the same time", () => {
    expect(estimateWallTime(61, 1)).toEqual({ lowSeconds: 61 * BATCH_SECONDS_LOW, highSeconds: 61 * BATCH_SECONDS_HIGH, batches: 61, concurrency: 1 });
    expect(estimateWallTime(61, 4)).toMatchObject({ lowSeconds: 16 * BATCH_SECONDS_LOW, highSeconds: 16 * BATCH_SECONDS_HIGH, concurrency: 4 });
  });
  it("never runs more at a time than there are batches", () => expect(estimateWallTime(2, 8)).toMatchObject({ concurrency: 2, lowSeconds: BATCH_SECONDS_LOW }));
  it("covers the measured WebGoat run (81 min for 61 batches at 1)", () => {
    const { lowSeconds, highSeconds } = estimateWallTime(61, 1);
    expect(lowSeconds).toBeLessThan(81 * 60);
    expect(highSeconds).toBeGreaterThan(81 * 60);
  });
});

describe("durationText", () => {
  it("reads as seconds, minutes or hours", () => {
    expect(durationText(45)).toBe("45 s");
    expect(durationText(720)).toBe("12 min");
    expect(durationText(7320)).toBe("2 h 2 min");
    expect(durationText(7200)).toBe("2 h");
  });
});

describe("fasterHint and concurrencyText", () => {
  it("suggests --concurrency 4 only for a large scan that runs slower than that", () => {
    expect(fasterHint(estimateWallTime(61, 1), 4)).toBe("pass --concurrency 4 to finish faster (about 12 min to 32 min)");
    expect(fasterHint(estimateWallTime(61, 4), 4)).toBeUndefined();
    expect(fasterHint(estimateWallTime(3, 1), 4)).toBeUndefined();
  });
  it("says how many run at a time, why, and the range", () => {
    expect(concurrencyText({ value: 4, source: "auto" }, 61)).toBe("4 batches at a time (more than 10 batches; --concurrency sets it); expected wall time about 12 min to 32 min (a rough range, not a promise)");
    expect(concurrencyText({ value: 1, source: "auto" }, 3)).toBe("1 batch at a time (--concurrency sets it); expected wall time about 2 min to 6 min (a rough range, not a promise)");
    expect(concurrencyText({ value: 1, source: "flag" }, 61)).toMatch(/^1 batch at a time \(--concurrency\); expected wall time about 46 min to 2 h 2 min .*; pass --concurrency 4 to finish faster/);
  });
});
