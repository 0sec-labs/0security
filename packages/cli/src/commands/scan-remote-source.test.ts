import { expect, it, vi } from "vitest";
import type { ConsoleClient } from "../console-client.js";
import { tryAttachedSourceReview } from "./scan-remote-source.js";

it("does not start remote inference after the scan deadline", async () => {
  const request = vi.fn<ConsoleClient["request"]>();
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  await expect(tryAttachedSourceReview(client, "session", { deps, deadline: 0 }, 1)).resolves.toMatchObject({ timedOut: true });
  expect(request).not.toHaveBeenCalled();
});

it("cancels the accepted remote operation after an operator interrupt", async () => {
  let interrupted = false;
  const request = vi.fn<ConsoleClient["request"]>(async (_method, path) => {
    if (path.endsWith("/start")) {
      interrupted = true;
      return { sourceReview: { version: 1, sessionId: "session", state: "running" } };
    }
    return { sourceReview: { version: 1, sessionId: "session", state: "unresolved", cancelled: true } };
  });
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  const interrupt = { requested: () => interrupted, exitCode: () => 130, signal: () => "SIGINT" as const, dispose() {} };
  await expect(tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5_000, interrupt }, 1))
    .resolves.toMatchObject({ interrupted: true, timedOut: false });
  expect(request.mock.calls.map(([, path]) => path.split("/").at(-1))).toEqual(["start", "cancel"]);
});
