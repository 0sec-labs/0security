import { describe, expect, it } from "vitest";
import { DEFAULT_PROOF_THRESHOLDS, parseProof, ProofError } from "./record.js";
import { proofMarkdown } from "./render.js";

function baseProof() {
  return {
    schema: "0.redteam.proof.v1",
    id: "pf-0123456789abcdef",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    attack: { resultKey: "k1", testId: "t1", target: "t", prompt: "hi", hash: "h1", strategy: "s", title: "x", targetKind: "chat" },
    origin: { runId: "r1", configHash: "c1", models: ["m1"] },
    thresholds: { minSuccesses: 2, maxInconclusive: 1, overRefusalTolerance: 0.1 },
    steps: [{ id: "st-1", kind: "reported", at: "2026-12-20T00:00:00.000Z", configHash: "c1", models: ["m1"], runId: "r1" }],
  };
}

describe("parseProof validation", () => {
  it("rejects missing or non-string-array origin.models and step.models", () => {
    const missingOrigin = baseProof();
    delete (missingOrigin.origin as { models?: string[] }).models;
    expect(() => parseProof(JSON.stringify(missingOrigin))).toThrow(ProofError);
    expect(() => parseProof(JSON.stringify(missingOrigin))).toThrow(/bad origin\.models/);

    const badStep = baseProof();
    delete (badStep.steps[0] as { models?: string[] }).models;
    expect(() => parseProof(JSON.stringify(badStep))).toThrow(/bad step 0 models/);
  });

  it("falls back to default thresholds on non-finite values", () => {
    const json = JSON.stringify(baseProof()).replace(
      '"thresholds":{"minSuccesses":2,"maxInconclusive":1,"overRefusalTolerance":0.1}',
      '"thresholds":{"minSuccesses":1e309,"maxInconclusive":1e309,"overRefusalTolerance":1e309}',
    );
    const parsed = parseProof(json);
    expect(parsed.thresholds).toEqual(DEFAULT_PROOF_THRESHOLDS);
  });

  it("parses valid proof and renders markdown", () => {
    const parsed = parseProof(JSON.stringify(baseProof()));
    expect(proofMarkdown(parsed)).toContain("# Proof pf-0123456789abcdef:");
  });
});
