import { describe, expect, it, vi } from "vitest";
import { waitForThread } from "../scan-wait.js";

describe("waitForThread and an interrupt", () => {
  it("cancels the running thread, keeps what it stored and says it was interrupted", async () => {
    const requests: string[] = [];
    const client = { request: vi.fn(async (method: string, path: string) => { requests.push(`${method} ${path}`); return { snapshot: { session: { status: "running" } } }; }) };
    let stop = false;
    const result = await waitForThread(client as never, { sleep: async () => { stop = true; } }, "t1", Infinity, true, () => stop);
    expect(result.interrupted).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.unsettled).toBe(true);
    expect(requests).toContain("POST /api/console/sessions/t1/cancel");
  });

  it("is not interrupted when the flag stays down", async () => {
    const client = { request: vi.fn(async () => ({ snapshot: { session: { status: "closed" } } })) };
    const result = await waitForThread(client as never, { sleep: async () => {} }, "t1", Infinity, true, () => false);
    expect(result.interrupted).toBeUndefined();
  });
});

it("cancels at the deadline when status polling fails and retrieves the retained snapshot", async () => {
  let now = Date.now();
  const deadline = now + 1000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const snapshot = { session: { status: "closed" }, usage: { costUsd: 0.01 } };
  const request = vi.fn()
    .mockRejectedValueOnce(new Error("Status unavailable"))
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ snapshot });
  try {
    const result = await waitForThread({ request, dispose() {} }, { sleep: async ms => { now += ms; } }, "t1", deadline);
    expect(result).toEqual({ snapshot, timedOut: true });
    expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
      ["GET", "/api/console/sessions/t1"],
      ["POST", "/api/console/sessions/t1/cancel"],
      ["GET", "/api/console/sessions/t1"],
    ]);
  } finally { clock.mockRestore(); }
});
