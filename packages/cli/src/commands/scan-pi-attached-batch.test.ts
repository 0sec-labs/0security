import { expect, it, vi } from "vitest";
import type { ConsoleClient } from "../console-client.js";
import { attachedBatchInference } from "./scan-pi-attached-batch.js";
import { attachedCoverageFollowups } from "./scan-remote-source.js";
import type { PassContext } from "./scan.js";

it("negotiates full policy hotspot follow-ups independently of ordinary hotspots", async () => {
  const capabilities = new Set(["source-review-hotspot-v1", "source-review-coverage-v1"]);
  const client: Pick<ConsoleClient, "supportsCapability"> = {
    supportsCapability: async capability => capabilities.has(capability),
  };
  const options = { coverageRounds: "1", hotspotFollowUp: true };
  expect(await attachedCoverageFollowups(client, options, false)).toBe(1);
  expect(await attachedCoverageFollowups(client, options, true)).toBeUndefined();
  capabilities.add("source-review-policy-hotspot-v1");
  expect(await attachedCoverageFollowups(client, options, true)).toBe(1);
});

it.each(["engine-only", "forwarded signed policy", "mirrored-source", "mirrored-pr", "mirrored-known", "cancelled at reservation", "lost inference cap", "preflight refused", "mismatched receipt model"] as const)(
  "respects the shared budget grant and dispatch boundary for %s", async mode => {
  const head = "a".repeat(40);
  const centralPolicyDigest = mode === "mirrored-source" || mode === "forwarded signed policy" ? "c".repeat(64) : undefined;
  const policyFields = centralPolicyDigest ? { centralPolicyDigest } : {};
  const attachedPolicyEnvelope = centralPolicyDigest ? "fixture-signed-envelope" : undefined;
  const forwardedFields = mode === "forwarded signed policy" ? { attachedPolicyEnvelope } : {};
  const base = mode === "mirrored-pr" ? "b".repeat(40) : undefined;
  const diff = base ? { base } : {};
  const mirroredSource = mode === "mirrored-source" || mode === "forwarded signed policy";
  const batchFields = mirroredSource ? { attachedBatchMember: true } : {
    remoteBatch: true, remotePrepass: true, ...(base ? { remoteBatchPr: true } : { repositoryContext: "threat-model" }),
  };
  const reportId = "0548c530-383d-4c4d-9875-2bf576cfa62e";
  const request = vi.fn<ConsoleClient["request"]>(async (_method, path) => {
    if (path === "/api/console/sessions") return { session: { id: "batch-session" } };
    if (path.endsWith("/configuration")) return {};
    if (mode === "preflight refused" && path.endsWith("/preflight")) throw new Error("Not admitted");
    if (path.endsWith("/preflight")) return { preflight: { version: 1, head, ...diff, files: 1, model: "gpt-6-luna", maximumCostUsd: 0.03 } };
    if (path.endsWith("/start")) return { sourceReview: { version: 1, state: "complete", sessionId: "batch-session",
      head, ...diff, files: 1, opened: 1, reportId, usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.02 } } };
    throw new Error(`Unexpected request ${path}`);
  });
  let capChecks = 0;
  const releaseLocalModel = vi.fn(async () => {});
  const client = { request, releaseLocalModel,
    supportsCapability: async (capability: string) =>
      capability === "source-review-central-policy-bundle-v1" ? mode === "forwarded signed policy"
        : mode !== "lost inference cap" || capability !== "source-review-batch-cap-v1" || ++capChecks === 1,
    attachedEngineId: async () => "fixture-engine", dispose() {},
  };
  const known = mode === "mirrored-known" ? [{ tool: "fixture", ruleId: "retention", title: "Prior hint", category: "other", path: "app.ts" }] : undefined;
  const context = [{ name: "operator.md", text: "Expected access policy." }];
  const ctx = {
    openClient: async () => client, remoteOnly: !base && !mirroredSource, options: { ...policyFields, attachedPolicyEnvelope, prepass: "auto", ...(base ? { skill: "pr-diff-review" } : { repoContext: true, overview: false }) }, deadline: Date.now() + 5000,
    resolved: { folder: "/remote/repo", label: "repo" },
    deps: { now: () => new Date(), loadReport: async () => ({ scanStatus: "complete", findings: [],
      sourceReview: { runner: "pi", ...(mode === "mismatched receipt model" ? { model: "different-model" } : {}), head, ...diff, files: 1, reviewed: 1, ...(base || mirroredSource ? {} : { repositoryContext: "threat-model" }), contextFiles: ["operator.md"], prepass: { tools: ["foxguard"], leads: 1 } } }) },
  } as unknown as PassContext;
  const controller = new AbortController();
  const beforeDispatch = vi.fn(() => {
    if (mode === "cancelled at reservation") controller.abort();
    return 0.05;
  });
  const result = await attachedBatchInference(ctx, "scan-1234abcd")({
    source: { head, ...diff, files: [{ path: "app.ts", content: "" }] }, context, known, reasoning: "low", budget: 0.1, timeoutMs: 5000, signal: controller.signal, beforeDispatch,
  });
  if (mode === "preflight refused") {
    expect(beforeDispatch).not.toHaveBeenCalled();
    expect(releaseLocalModel).toHaveBeenCalledExactlyOnceWith("batch-session");
    expect(result).toMatchObject({ costUsd: 0, reviewed: [] });
    return;
  }
  expect(beforeDispatch).toHaveBeenCalledWith(0.03, expect.objectContaining({ engineId: "fixture-engine", sessionId: "batch-session" }));
  const calls = request.mock.calls;
  expect(calls.find(([, path]) => path === "/api/console/sessions")?.[2]).toMatchObject({ runtime: { reasoningEffort: "low" } });
  expect(calls.find(([, path]) => path.endsWith("/preflight"))?.[2]).toEqual({
    version: 1, head, ...diff, paths: ["app.ts"], timeoutMs: expect.any(Number), attachedBatchId: "scan-1234abcd", ...batchFields, ...policyFields, ...forwardedFields, context, ...(known ? { known } : {}),
  });
  if (mode === "cancelled at reservation") {
    expect(releaseLocalModel).toHaveBeenCalledExactlyOnceWith("batch-session");
    expect(calls.some(([, path]) => path.endsWith("/start"))).toBe(false);
    expect(result).toEqual({ costUsd: 0, reviewed: [], findings: [], timedOut: false, error: "The batch stopped before remote dispatch." });
    return;
  }
  if (mode === "lost inference cap") {
    expect(releaseLocalModel).toHaveBeenCalledExactlyOnceWith("batch-session");
    expect(calls.some(([, path]) => path.endsWith("/start"))).toBe(false);
    expect(result).toEqual({ costUsd: 0, reviewed: [], findings: [], error: "The engine declined the pinned batch before inference." });
    return;
  }
  if (mode === "mismatched receipt model") {
    expect(result).toMatchObject({ costUnknown: true, reviewed: [], error: expect.stringContaining("preflight model") });
    expect(releaseLocalModel).not.toHaveBeenCalled();
    return;
  }
  expect(releaseLocalModel).toHaveBeenCalledExactlyOnceWith("batch-session");
  const preflightTimeout = (calls.find(([, path]) => path.endsWith("/preflight"))?.[2] as { timeoutMs: number }).timeoutMs;
  const startTimeout = (calls.find(([, path]) => path.endsWith("/start"))?.[2] as { timeoutMs: number }).timeoutMs;
  expect(startTimeout).toBeGreaterThan(0);
  expect(startTimeout).toBeLessThanOrEqual(preflightTimeout);
  expect(preflightTimeout).toBeLessThanOrEqual(5000);
  expect(calls.find(([, path]) => path.endsWith("/start"))?.[2]).toEqual({
    version: 1, head, ...diff, paths: ["app.ts"], timeoutMs: expect.any(Number), attachedBatchId: "scan-1234abcd", ...batchFields, ...policyFields, ...forwardedFields, context, ...(known ? { known } : {}), inferenceCapUsd: 0.05, coverageFollowups: 1,
  });
  expect(result).toMatchObject({ reviewed: ["app.ts"], costUsd: 0.02, prepass: { tools: ["foxguard"], leads: 1 } });
});
