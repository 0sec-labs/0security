import { expect, it, vi } from "vitest";
import { proposeFixOnAttachedPi } from "../fix-remote-pi.js";

const head = "a".repeat(40);
const digest = "b".repeat(64);
const workspace = "/engine/source";
const input = {
  folder: "/local/source", finding: {
    id: "f1", fingerprint: "fixture", title: "Retention", description: "Use 14 days.",
    severity: "medium", category: "privacy", path: "settings.ts",
  },
  model: "gpt-6-luna", budget: 0.25, timeoutMs: 5000, git: vi.fn(),
};
const proposal = {
  failed: false, budgetExhausted: false, timedOut: false, costUsd: 0.001, tokens: 4,
  sourceHead: head, proposal: { payloadDigest: digest, output: "{}" },
};

it.each(["automatic", "cancelled", "manual", "mismatch", "unresolved", "wrong workspace", "wrong head", "wrong payload", "wrong central policy", "matched central policy"])("recovers an attached fix without replaying inference (%s)", async mode => {
  const cancellation = new AbortController();
  const centralPolicyDigest = mode.endsWith("central policy") ? "e".repeat(64) : undefined;
  const attachedPolicyEnvelope = mode === "matched central policy" ? "fixture-signed-envelope" : undefined;
  const wrongReceipt = mode === "wrong workspace" || mode === "wrong head" || mode === "wrong payload" || mode === "wrong central policy";
  const dispatched = mode === "automatic" || mode === "cancelled" || wrongReceipt || mode === "matched central policy";
  const request = vi.fn(async (method: string, path: string, _body?: unknown) => {
    if (method === "GET" && mode === "unresolved") return { state: "unresolved" };
    if (method === "GET") return { state: "complete", workspace: mode === "wrong workspace" ? "/engine/other" : workspace,
      findingId: mode === "mismatch" ? "f2" : "f1", head: mode === "wrong head" ? "c".repeat(40) : head,
      payloadDigest: mode === "wrong payload" ? "c".repeat(64) : digest,
      centralPolicyDigest: mode === "wrong central policy" ? "f".repeat(64) : centralPolicyDigest, proposal };
    if (path === "/api/console/sessions") return { session: { id: "receipt" } };
    if (path.endsWith("/fix-proposal")) {
      if (mode === "cancelled") cancellation.abort();
      throw new Error("Disconnected after completion");
    }
  });
  const dispose = vi.fn();
  const result = await proposeFixOnAttachedPi(async () => ({ request, dispose, supportsCapability: async () => true }),
    workspace, { ...input, centralPolicyDigest, attachedPolicyEnvelope }, head, digest, cancellation.signal, dispatched ? undefined : "receipt");
  if (mode === "mismatch") expect(result).toMatchObject({ failed: true, costUsd: 0 });
  else if (wrongReceipt) {
    expect(result).toMatchObject({ failed: true, costUnknown: true, error: expect.stringContaining("does not match") });
    expect(result).not.toHaveProperty("costUsd");
    expect(result).not.toHaveProperty("proposal");
  } else if (mode === "unresolved") expect(result).toMatchObject({ failed: true, costUnknown: true });
  else expect(result).toEqual(proposal);
  expect(request.mock.calls.filter(([method]) => method === "GET")).toEqual([
    ["GET", "/api/console/saved/receipt/source-review/fix-status", undefined, expect.any(AbortSignal)],
  ]);
  expect(request.mock.calls.filter(([method, path]) => method === "POST" && path.endsWith("/fix-proposal")))
    .toHaveLength(dispatched ? 1 : 0);
  if (centralPolicyDigest) {
    expect(request.mock.calls.find(([, path]) => path.endsWith("/fix-proposal"))?.[2]).toMatchObject({ centralPolicyDigest, ...(attachedPolicyEnvelope ? { attachedPolicyEnvelope } : {}) });
  }
  expect(dispose).toHaveBeenCalledOnce();
});

it("stops before creating a session when an older engine cannot match the signed policy", async () => {
  const request = vi.fn();
  const dispose = vi.fn();
  const result = await proposeFixOnAttachedPi(async () => ({
    request, dispose, supportsCapability: async capability => capability === "source-review-fix-proposal-v1",
  }), workspace, { ...input, centralPolicyDigest: "e".repeat(64) }, head, digest, new AbortController().signal);
  expect(result).toMatchObject({ failed: true, costUsd: 0, error: expect.stringContaining("cannot confirm") });
  expect(request).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
});
