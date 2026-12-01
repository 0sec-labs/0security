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
    expect(requests).toContain("POST /api/console/sessions/t1/cancel");
  });

  it("is not interrupted when the flag stays down", async () => {
    const client = { request: vi.fn(async () => ({ snapshot: { session: { status: "closed" } } })) };
    const result = await waitForThread(client as never, { sleep: async () => {} }, "t1", Infinity, true, () => false);
    expect(result.interrupted).toBeUndefined();
  });
});
