import { describe, expect, it } from "vitest";
import { DEFAULT_TIMEOUT_SECONDS, TYPICAL_BATCH_SECONDS, scanTimeout } from "./scan-timeout.js";

describe("scanTimeout", () => {
  it("honours an explicit --timeout exactly, however many batches there are", () => {
    expect(scanTimeout({ timeout: "1800", batches: 58 })).toEqual({ seconds: 1800, explicit: true });
    expect(scanTimeout({ timeout: "10", batches: 500 })).toEqual({ seconds: 10, explicit: true });
  });
  it("keeps one hour for a small scan", () => expect(scanTimeout({ batches: 6 })).toEqual({ seconds: DEFAULT_TIMEOUT_SECONDS, explicit: false }));
  it("grows with the work: the 58 batches of the WebGoat run get what batches at concurrency 1 need (about 100 s each measured), not the 3600 s that cut it off at 34", () => {
    const limit = scanTimeout({ batches: 58 });
    expect(limit).toEqual({ seconds: 58 * TYPICAL_BATCH_SECONDS, explicit: false });
    expect(limit.seconds).toBeGreaterThan(58 * 102);
  });
  it("does not shrink the limit for a higher --concurrency, because the scan slows itself down when the network drops", () => {
    expect(scanTimeout({ batches: 58, concurrency: 4 } as Parameters<typeof scanTimeout>[0]).seconds).toBe(58 * TYPICAL_BATCH_SECONDS);
  });
});
