import { describe, expect, it } from "vitest";
import { productionView } from "./redteam-store.js";

const first = "1".repeat(32), second = "2".repeat(32), span = "a".repeat(16);
const window = { id: "a".repeat(64), traceIds: [second, first], status: "fail", passed: 1 };
const read = (windows: unknown) => productionView({
  source: "production-traces",
  production: {
    sessions: { project: "api_key=sk-abcdefghijkl", revision: "v2", windows, pendingTraces: 1e10, excludedTraces: -1 },
    traces: [{ traceId: first, componentSpanId: span }, { traceId: second, componentSpanId: "user@example.org" }],
  },
})!;

describe("production session view", () => {
  it("retains ordered IDs and masks credentials while bounding counts and span IDs", () => {
    const view = read([{ ...window, extra: "sk-abcdefghijkl" }]);
    expect(view.sessions).toEqual({ project: "api_key=***", revision: "v2", pendingTraces: 1_000_000, excludedTraces: 0, windows: [window] });
    expect(view.traces[0]?.componentSpanId).toBe(span);
    expect(view.traces[1]?.componentSpanId).toBeUndefined();
  });
  it("omits inconsistent, duplicated, oversized or foreign windows without losing the trace list", () => {
    for (const patch of [{ id: "invalid" }, { traceIds: [first, first] }, { traceIds: [second, "3".repeat(32)] }, { passed: 2 }, { traceIds: new Array(1001).fill(first) }]) {
      const view = read([{ ...window, ...patch }]);
      expect(view.sessions).toBeUndefined();
      expect(view.traces).toHaveLength(2);
    }
  });
});
