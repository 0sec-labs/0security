import { describe, expect, it, vi } from "vitest";
import type { EgressDecision } from "../../policy/egress-proxy.js";

const hooks = new Map<string, { onDecision: (d: EgressDecision) => void; onUpstreamFailure: (f: { host: string; port: number; code?: string }) => void }>();

vi.mock("../../policy/egress-proxy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../policy/egress-proxy.js")>();
  return {
    ...actual,
    startEgressProxy: async (opts: { scope: string[]; onDecision: (d: EgressDecision) => void; onUpstreamFailure: (f: { host: string; port: number; code?: string }) => void }) => {
      hooks.set(opts.scope[0] ?? "default", { onDecision: opts.onDecision, onUpstreamFailure: opts.onUpstreamFailure });
      return { url: "http://127.0.0.1:12345", port: 12345, stop: async () => undefined };
    },
  };
});

import { guardBedrockCall, resetBedrockEgressForTests } from "./bedrock-egress.js";

describe("guardBedrockCall listener scoping", () => {
  it("routes deny and upstream events only to listeners on the same guard proxy", async () => {
    const saved = {
      http_proxy: process.env.http_proxy,
      HTTP_PROXY: process.env.HTTP_PROXY,
      https_proxy: process.env.https_proxy,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      all_proxy: process.env.all_proxy,
      ALL_PROXY: process.env.ALL_PROXY,
    };
    for (const k of Object.keys(saved)) delete process.env[k];
    try {
      const refusedA: string[] = [];
      const refusedB: string[] = [];

      const callA = await guardBedrockCall({
        env: { ZERO_EGRESS_PROXY: "strict", AWS_REGION: "us-east-1" },
        baseUrl: "https://a.example.com",
        modelId: "anthropic.claude",
        onRefused: (err) => refusedA.push(err.message),
      });
      const callB = await guardBedrockCall({
        env: { ZERO_EGRESS_PROXY: "strict", AWS_REGION: "eu-west-1" },
        baseUrl: "https://b.example.com",
        modelId: "anthropic.claude",
        onRefused: (err) => refusedB.push(err.message),
      });

      const hookList = [...hooks.values()];
      expect(hookList).toHaveLength(2);
      hookList[0]!.onDecision({ host: "blocked.example", port: 443, decision: "deny", reason: "not-in-scope", mode: "strict" } as EgressDecision);
      expect(refusedA).toHaveLength(1);
      expect(refusedB).toHaveLength(0);

      hookList[1]!.onUpstreamFailure({ host: "b.example.com", port: 443, code: "ECONNREFUSED" });
      expect(refusedA).toHaveLength(1);
      expect(refusedB).toHaveLength(1);

      callA.release();
      callB.release();
    } finally {
      await resetBedrockEgressForTests();
      hooks.clear();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
