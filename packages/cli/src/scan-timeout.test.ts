import { describe, expect, it } from "vitest";
import { DEFAULT_TIMEOUT_SECONDS, TYPICAL_BATCH_SECONDS, scanTimeout } from "./scan-timeout.js";

describe("scanTimeout", () => {
  it("honours an explicit --timeout exactly, however many batches there are", () => {
    expect(scanTimeout({ timeout: "1800", batches: 58, concurrency: 1 })).toEqual({ seconds: 1800, explicit: true });
    expect(scanTimeout({ timeout: "10", batches: 500, concurrency: 1 })).toEqual({ seconds: 10, explicit: true });
  });
  it("keeps one hour for a small scan", () => expect(scanTimeout({ batches: 6, concurrency: 1 })).toEqual({ seconds: DEFAULT_TIMEOUT_SECONDS, explicit: false }));
  it("grows with the work: the 58 batches of the WebGoat run get more than the 1800 s that cut it off", () => {
    const limit = scanTimeout({ batches: 58, concurrency: 1 });
    expect(limit).toEqual({ seconds: 58 * TYPICAL_BATCH_SECONDS, explicit: false });
    expect(limit.seconds).toBeGreaterThan(3600);
  });
  it("divides the work by the batches that run at once", () => expect(scanTimeout({ batches: 58, concurrency: 4 }).seconds).toBe(DEFAULT_TIMEOUT_SECONDS));
});
