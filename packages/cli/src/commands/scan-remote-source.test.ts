import { expect, it, vi } from "vitest";
import type { ConsoleClient } from "../console-client.js";
import { sourceReviewPathsDigest } from "../source-review-selection.js";
import { tryAttachedSourceReview } from "./scan-remote-source.js";

it("does not start remote inference after the scan deadline", async () => {
  const request = vi.fn<ConsoleClient["request"]>();
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  await expect(tryAttachedSourceReview(client, "session", { deps, deadline: 0 }, 1)).resolves.toMatchObject({ timedOut: true, costUsd: 0 });
  expect(request).not.toHaveBeenCalled();
});

it("reports zero spend when cancellation arrives during capability admission", async () => {
  const controller = new AbortController();
  const request = vi.fn<ConsoleClient["request"]>();
  const client: ConsoleClient = { request, supportsCapability: async () => {
    controller.abort();
    return true;
  }, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 },
    1, { signal: controller.signal });
  expect(result).toMatchObject({ interrupted: true, costUsd: 0, done: { usage: { costUsd: 0 } } });
  expect(request).not.toHaveBeenCalled();
});

it("accounts for a budget-blocked remote review without falling back", async () => {
  const error = "The pinned source review does not fit its model budget.";
  const request = vi.fn<ConsoleClient["request"]>(async () => ({
    sourceReview: { version: 1, sessionId: "session", state: "blocked", error },
  }));
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  const fallback = vi.fn();
  await expect(tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1,
    { onDefinitiveIneligible: fallback })).resolves.toMatchObject({
    costUsd: 0, done: { failed: true, error, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } },
  });
  expect(request).toHaveBeenCalledOnce();
  expect(fallback).not.toHaveBeenCalled();
  expect(deps.loadReport).not.toHaveBeenCalled();
});

it.each([false, true])("negotiates the prior-finding contract before sending hints (supported=%s)", async supported => {
  const request = vi.fn<ConsoleClient["request"]>(async () => ({ sourceReview: { version: 1, sessionId: "session", state: "ineligible" } }));
  const client: ConsoleClient = { request, supportsCapability: async capability => capability === "source-review-v1" || supported, dispose() {} };
  const deps = { now: () => new Date(), sleep: vi.fn(), loadReport: vi.fn() };
  const known = { tool: "fixture", ruleId: "retention", title: "Existing retention concern", category: "other",
    path: "review.ts", startLine: 1, description: "private report text" };
  const declined = vi.fn();
  await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5_000 }, 1,
    { known: [known], onDefinitiveIneligible: declined });
  if (!supported) {
    expect(declined).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  } else {
    const { description: _omitted, ...hint } = known;
    expect(request.mock.calls[0]?.[2]).toEqual({ version: 1, timeoutMs: expect.any(Number), known: [hint] });
  }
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

it("aborts an in-flight remote start at the deadline and cancels only the original session", async () => {
  // Node's timeout may fire just before the wall clock ticks over. Advance both together.
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  vi.useFakeTimers();
  const request = vi.fn<ConsoleClient["request"]>(async (_method, path, _body, signal) => {
    if (path.endsWith("/start")) {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (path.endsWith("/cancel")) {
      return { sourceReview: { version: 1, sessionId: "session", state: "unresolved", cancelled: true } };
    }
    throw new Error("Unexpected request");
  });
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  try {
    const result = tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 50 }, 1);
    await vi.advanceTimersByTimeAsync(49);
    expect(request.mock.calls[0]?.[3]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ timedOut: true, interrupted: false });
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
  expect(request.mock.calls.map(([, path]) => path)).toEqual([
    "/api/console/sessions/session/source-review/start", "/api/console/sessions/session/source-review/cancel",
  ]);
  expect(request.mock.calls[0]?.[3]?.aborted).toBe(true);
  expect(request.mock.calls[1]?.[3]?.aborted).toBe(false);
});

it("reports a rejected provider identity without converting unknown usage to zero", async () => {
  const request = vi.fn<ConsoleClient["request"]>(async () => ({ sourceReview: {
    version: 1, sessionId: "session", state: "unresolved", authenticationRejected: true,
  } }));
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn() };
  const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1);
  expect(result?.costUsd).toBeUndefined();
  expect(result?.done.error).toContain("rejected authentication");
  expect(request).toHaveBeenCalledOnce();
  expect(deps.loadReport).not.toHaveBeenCalled();
});

it.each([true, false])("reads the original saved receipt when the live session disappears (matching=%s)", async matching => {
  const head = "a".repeat(40);
  const selection = { head, paths: ["retention.ts"] };
  const reportId = "0548c530-383d-4c4d-9875-000000000001";
  const request = vi.fn<ConsoleClient["request"]>(async (method, path) => {
    const identity = { version: 1, sessionId: "session" };
    if (path.endsWith("/start")) return { sourceReview: { ...identity, state: "running" } };
    if (method === "POST") return { sourceReview: { ...identity, state: "ineligible" } };
    return { sourceReview: { ...identity, state: "complete", head, files: 1, opened: 1, reportId,
      pathsDigest: sourceReviewPathsDigest(matching ? selection.paths : ["other.ts"]),
      usage: { costUsd: 0.01, inputTokens: 12, outputTokens: 3 },
    } };
  });
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn().mockResolvedValue({
    scanStatus: "complete", sourceReview: { runner: "pi", head, files: 1, reviewed: 1 },
  }) };
  const declined = vi.fn();
  const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1,
    { selection, onDefinitiveIneligible: declined });
  expect(result?.done.failed).toBe(!matching);
  expect(result?.costUsd).toBe(matching ? 0.01 : undefined);
  expect(declined).not.toHaveBeenCalled();
  expect(deps.loadReport).toHaveBeenCalledTimes(matching ? 1 : 0);
  expect(request.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ["POST", "/api/console/sessions/session/source-review/start"],
    ["POST", "/api/console/sessions/session/source-review/status"],
    ["GET", "/api/console/saved/session/source-review/status"],
  ]);
});

it.each([true, false])("checks the expected engine-owned revision before loading the receipt (matching=%s)", async matching => {
  const head = "a".repeat(40), base = "b".repeat(40);
  const expectedRevision = { head, base };
  const request = vi.fn<ConsoleClient["request"]>(async () => ({
    sourceReview: { version: 1, sessionId: "session", state: "complete", head, base: matching ? base : head,
      files: 1, opened: 1, reportId: "0548c530-383d-4c4d-9875-000000000001",
      usage: { costUsd: 0.01, inputTokens: 12, outputTokens: 3 } },
  }));
  const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
  const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn().mockResolvedValue({
    scanStatus: "complete", sourceReview: { runner: "pi", head, base, files: 1, reviewed: 1 },
  }) };
  const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1,
    { remoteWorkspace: { diff: { ref: "HEAD^", pr: true }, expectedRevision } });
  expect(request.mock.calls[0]?.[2]).toMatchObject({ remoteWorkspace: true, remoteExpectedRevision: expectedRevision });
  expect(result?.done.failed).toBe(!matching);
  expect(result?.costUsd).toBe(matching ? 0.01 : undefined);
  expect(deps.loadReport).toHaveBeenCalledTimes(matching ? 1 : 0);
});

it.each(["matching", "wrong base", "missing paths", "wrong paths"] as const)(
  "settles plain diff receipts only when the revision and path selection match (%s)", async mode => {
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const selection = { head, base, paths: ["retention.ts"], committedDiff: true as const };
    const request = vi.fn<ConsoleClient["request"]>(async () => ({ sourceReview: {
      version: 1, state: "complete", sessionId: "session", head, base: mode === "wrong base" ? head : base, files: 1,
      ...(mode === "missing paths" ? {} : { pathsDigest: sourceReviewPathsDigest(mode === "wrong paths" ? ["other.ts"] : selection.paths) }),
      opened: 1, reportId: "0548c530-383d-4c4d-9875-000000000001",
      usage: { costUsd: 0.01, inputTokens: 12, outputTokens: 3 },
    } }));
    const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
    const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport: vi.fn().mockResolvedValue({
      scanStatus: "complete", sourceReview: { runner: "pi", head, base, files: 1, reviewed: 1 },
    }) };
    const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1, { selection });
    expect(result?.done.failed).toBe(mode !== "matching");
    expect(result?.costUsd).toBe(mode === "matching" ? 0.01 : undefined);
    expect(deps.loadReport).toHaveBeenCalledTimes(mode === "matching" ? 1 : 0);
    expect(request).toHaveBeenCalledOnce();
  },
);

it.each(["complete", "missing revision", "fractional coverage", "contradictory completion"] as const)(
  "validates attached coverage before accepting a stored report (%s)", async mode => {
    const head = mode === "missing revision" ? undefined : "a".repeat(40);
    const reportId = "0548c530-383d-4c4d-9875-000000000001";
    const request = vi.fn<ConsoleClient["request"]>(async () => ({ sourceReview: {
      version: 1, state: "complete", sessionId: "session", head, files: 1, reportId,
      usage: { costUsd: 0.01, inputTokens: 12, outputTokens: 3 },
    } }));
    const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
    const loadReport = vi.fn().mockResolvedValue({
      scanStatus: mode === "fractional coverage" ? "partial" : "complete",
      sourceReview: { runner: "pi", head, files: 1,
        reviewed: mode === "fractional coverage" ? 0.5 : mode === "contradictory completion" ? 0 : 1 },
    });
    const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport };
    const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1);
    expect(result?.done.failed).toBe(mode !== "complete");
    expect(result?.stored.sourceReview?.head).toBe(mode === "complete" ? head : undefined);
    expect(result?.costUsd).toBe(0.01);
    expect(request).toHaveBeenCalledOnce();
  },
);

it.each(["verified", "wrong paths", "missing tokens", "unresolved", "missing report"])(
  "only exposes retryable failure for a verified attached receipt (%s)", async mode => {
    const selection = { head: "a".repeat(40), paths: ["retention.ts"] };
    const failure = { cause: "provider_server", transient: true, message: "Service unavailable." };
    const request = vi.fn<ConsoleClient["request"]>(async () => ({ sourceReview: {
      version: 1, sessionId: "session", state: mode === "unresolved" ? "unresolved" : "complete", head: selection.head, files: 1,
      pathsDigest: sourceReviewPathsDigest(mode === "wrong paths" ? ["other.ts"] : selection.paths),
      opened: 0, reportId: "0548c530-383d-4c4d-9875-000000000001", failure,
      usage: { costUsd: 0.01, inputTokens: 12, ...(mode !== "missing tokens" ? { outputTokens: 0 } : {}) },
    } }));
    const client: ConsoleClient = { request, supportsCapability: async () => true, dispose() {} };
    const loadReport = vi.fn().mockResolvedValue(mode === "missing report" ? undefined : {
      scanStatus: "failed", sourceReview: { runner: "pi", head: selection.head, files: 1, reviewed: 0 },
    });
    const deps = { now: () => new Date(0), sleep: vi.fn(), loadReport };
    const result = await tryAttachedSourceReview(client, "session", { deps, deadline: Date.now() + 5000 }, 1, { selection });
    expect(result?.failure).toEqual(mode === "verified" ? failure : undefined);
    if (mode === "unresolved") expect(result?.done.error).toContain("Its reservation remains held. No replacement request was sent.");
    if (mode === "unresolved" || mode === "wrong paths") {
      expect(result?.costUsd).toBeUndefined();
      expect(loadReport).not.toHaveBeenCalled();
    } else {
      expect(loadReport).toHaveBeenCalledExactlyOnceWith(client, "0548c530-383d-4c4d-9875-000000000001", expect.any(AbortSignal));
    }
    expect(request).toHaveBeenCalledOnce();
  });
