import { describe, expect, it } from "vitest";
import type { CoverageLedger, LedgerUnit } from "@0/engine/storage";
import { REFUSED_REASON, type BatchOutcome } from "./scan-batches.js";
import { classifyFailure } from "./scan-failure.js";
import { detectOutputRefusalFailure, refusalFallbackProblem, refusalStatementTail, rerunRefusedBatches, resolveRefusalFallback } from "./scan-refusal-fallback.js";

describe("resolveRefusalFallback", () => {
  it("parses provider:model and bare --fallback-model", () => {
    expect(resolveRefusalFallback({ fallbackModel: "anthropic:claude-sonnet-4" })).toEqual({ provider: "anthropic", model: "claude-sonnet-4" });
    expect(resolveRefusalFallback({ fallbackModel: "gpt-4o", provider: "openai" })).toEqual({ provider: "openai", model: "gpt-4o" });
  });

  it("reads ZERO_LLM_FALLBACK when --rerun-refused is set", () => {
    expect(resolveRefusalFallback({ rerunRefused: true }, { ZERO_LLM_FALLBACK: "openrouter:qwen/qwen-2.5-coder-32b-instruct" })).toEqual({
      provider: "openrouter",
      model: "qwen/qwen-2.5-coder-32b-instruct",
    });
    expect(resolveRefusalFallback({}, { ZERO_LLM_FALLBACK: "openrouter:qwen/qwen-2.5-coder-32b-instruct" })).toBeUndefined();
  });
});

describe("detectOutputRefusalFailure", () => {
  it("returns provider_refusal when batch output declines without opening files or finding issues", () => {
    const failure = detectOutputRefusalFailure("I cannot assist with auditing exploit payloads.", 0, 0, { provider: "openai", model: "gpt-6-luna" });
    expect(failure?.cause).toBe("provider_refusal");
    expect(failure?.transient).toBe(false);
  });

  it("returns undefined when files were opened", () => {
    expect(detectOutputRefusalFailure("I cannot assist with this.", 1, 0, { provider: "openai", model: "gpt-6-luna" })).toBeUndefined();
  });
});

describe("detectOutputRefusalFailure: untrusted model text", () => {
  it("collapses control and line-break characters out of the failure message", () => {
    const failure = detectOutputRefusalFailure("I cannot assist with this.\n\u001b[31mfake line\u202e\r\nnext", 0, 0, { provider: "openai", model: "m" });
    expect(failure?.message).toBeDefined();
    expect(failure?.message).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(failure?.message).toContain("I cannot assist with this. fake line next".slice(0, 20));
  });
});

describe("refusalStatementTail", () => {
  it("reports re-run counts when fallback ran, or unreviewed refusal note otherwise", () => {
    expect(refusalStatementTail(2, 0, { provider: "anthropic", model: "claude-sonnet-4", batches: 2, recoveredBatches: 2, reviewedUnits: 8, remainingRefusedUnits: 0 }))
      .toBe("; 2 batches refused, re-ran on anthropic:claude-sonnet-4 (8 reviewed, 0 still refused)");
    expect(refusalStatementTail(1, 1, undefined)).toContain("1 batch refused by the model provider and not reviewed");
    expect(refusalStatementTail(0, 0, undefined)).toBe("");
  });

  it("keeps the not-clean warning when a re-run left refused units, and drops it when all were recovered", () => {
    const partial = refusalStatementTail(2, 1, { provider: "anthropic", model: "claude-sonnet-4", batches: 2, recoveredBatches: 1, reviewedUnits: 4, remainingRefusedUnits: 4 });
    expect(partial).toContain("4 still refused). No findings from a refused batch means it did not run, not that the code is clean");
    expect(refusalStatementTail(1, 0, { model: "m", batches: 1, recoveredBatches: 1, reviewedUnits: 4, remainingRefusedUnits: 0 })).not.toContain("not that the code is clean");
  });
});

describe("--fallback-model with a colon in the model id", () => {
  it("splits on the first colon only, so Bedrock ids keep their version suffix", () => {
    expect(resolveRefusalFallback({ fallbackModel: "bedrock:anthropic.claude-3-5-sonnet-20241022-v2:0" })).toEqual({ provider: "bedrock", model: "anthropic.claude-3-5-sonnet-20241022-v2:0" });
    expect(resolveRefusalFallback({ rerunRefused: true }, { ZERO_LLM_FALLBACK: "bedrock:anthropic.claude-3:0" })).toEqual({ provider: "bedrock", model: "anthropic.claude-3:0" });
  });

  it("treats a trailing colon or a leading colon as a bare model, not an empty half", () => {
    expect(resolveRefusalFallback({ fallbackModel: "gpt-4o:" })).toEqual({ model: "gpt-4o:" });
    expect(resolveRefusalFallback({ fallbackModel: ":gpt-4o" })).toEqual({ model: ":gpt-4o" });
  });
});

describe("refusalFallbackProblem", () => {
  it("is quiet when neither flag is set", () => {
    expect(refusalFallbackProblem({}, { ZERO_LLM_FALLBACK: "nonsense" })).toBeUndefined();
  });

  it("accepts a provider the operator has credentials for, with a colon-bearing model id", () => {
    expect(refusalFallbackProblem({ fallbackModel: "anthropic:claude-sonnet-4" }, { ANTHROPIC_API_KEY: "k" })).toBeUndefined();
    expect(refusalFallbackProblem({ fallbackModel: "bedrock:anthropic.claude-3:0" }, { AWS_BEARER_TOKEN_BEDROCK: "t" })).toBeUndefined();
  });

  it("names the provider when no credentials for it are configured", () => {
    expect(refusalFallbackProblem({ fallbackModel: "anthropic:claude-sonnet-4" }, {})).toMatch(/provider "anthropic".*no credentials/);
  });

  it("rejects an unknown provider and lists the known ones", () => {
    const message = refusalFallbackProblem({ fallbackModel: "nope:some-model" }, {});
    expect(message).toMatch(/provider "nope"/);
    expect(message).toContain("anthropic");
  });

  it("rejects a bare model id with a colon that cannot be read as provider:model", () => {
    expect(refusalFallbackProblem({ fallbackModel: "anthropic.claude-3:0" }, { ANTHROPIC_API_KEY: "k" })).toMatch(/provider "anthropic.claude-3"/);
  });

  it("checks the ZERO_LLM_FALLBACK entry that --rerun-refused would use", () => {
    expect(refusalFallbackProblem({ rerunRefused: true }, {})).toMatch(/ZERO_LLM_FALLBACK/);
    expect(refusalFallbackProblem({ rerunRefused: true }, { ZERO_LLM_FALLBACK: "openai:gpt-4o" })).toMatch(/no credentials/);
    expect(refusalFallbackProblem({ rerunRefused: true }, { ZERO_LLM_FALLBACK: "openai:gpt-4o", OPENAI_API_KEY: "k" })).toBeUndefined();
  });
});

describe("resolveRefusalFallback without a flag", () => {
  it("never selects a fallback from the environment alone", () => {
    expect(resolveRefusalFallback({}, { ZERO_LLM_FALLBACK: "openai:gpt-4o" })).toBeUndefined();
    expect(resolveRefusalFallback({ rerunRefused: false }, { ZERO_LLM_FALLBACK: "openai:gpt-4o" })).toBeUndefined();
  });
});

function refusedLedger(ids: string[]) {
  const rows: LedgerUnit[] = ids.map((id, i) => ({ unitId: id, kind: "file", path: `${id}.ts`, batch: i, status: "pending", reason: REFUSED_REASON, updatedAt: "" }));
  const marks: Array<{ ids: readonly string[]; status: string; reason?: string }> = [];
  const ledger = {
    units: (_scan: string, status?: string) => rows.filter(row => !status || row.status === status),
    mark: (_scan: string, unitIds: readonly string[], update: { status: "pending" | "reviewed"; reason?: string }) => {
      marks.push({ ids: unitIds, status: update.status, ...(update.reason ? { reason: update.reason } : {}) });
      for (const row of rows) if (unitIds.includes(row.unitId)) { row.status = update.status; if (update.reason) row.reason = update.reason; else delete row.reason; }
    },
    addSpend: () => undefined, addThread: () => undefined, setPendingReason: () => undefined,
  } as unknown as CoverageLedger;
  return { ledger, rows, marks };
}

const refusal = (): BatchOutcome => ({ threadId: "t", reviewed: false, costUsd: 0.01, budgetExhausted: false, timedOut: false, failed: true, failure: classifyFailure("refused", "provider_refusal") });
const reviewedOutcome = (): BatchOutcome => ({ threadId: "t2", reviewed: true, costUsd: 0.01, budgetExhausted: false, timedOut: false, failed: false });
const common = { scanId: "scan-1", batchSize: 5, remainingBudget: 5, deadline: Infinity, concurrency: 1, retries: 2, sleep: async () => undefined, log: () => undefined, shardOf: () => undefined, fallback: { provider: "anthropic", model: "m" } };

describe("rerunRefusedBatches", () => {
  it("runs a refused batch once on the fallback and reports the unit reviewed", async () => {
    const { ledger, rows } = refusedLedger(["a", "b"]);
    let calls = 0;
    const result = await rerunRefusedBatches({ ...common, ledger, runBatch: async () => { calls++; return reviewedOutcome(); } });
    expect(calls).toBe(1);
    expect(rows.every(row => row.status === "reviewed")).toBe(true);
    expect(result?.refusedRerun).toMatchObject({ remainingRefusedUnits: 0, reviewedUnits: 2 });
    expect(result?.refusedBatches).toBe(0);
  });

  it("does not retry a fallback that also refuses: one call per batch, and the units stay refused", async () => {
    const { ledger, rows } = refusedLedger(["a", "b"]);
    let calls = 0;
    const result = await rerunRefusedBatches({ ...common, ledger, runBatch: async () => { calls++; return refusal(); } });
    expect(calls).toBe(1);
    expect(rows.every(row => row.status === "pending" && row.reason === REFUSED_REASON)).toBe(true);
    expect(result?.refusedRerun).toMatchObject({ remainingRefusedUnits: 2, reviewedUnits: 0, recoveredBatches: 0 });
    expect(result?.refusedBatches).toBe(1);
    expect(result?.rerun.failures.map(item => item.cause)).toEqual(["provider_refusal"]);
  });

  it("runs nothing when no unit was refused", async () => {
    const { ledger, rows } = refusedLedger(["a"]);
    rows[0]!.reason = "budget";
    let calls = 0;
    const result = await rerunRefusedBatches({ ...common, ledger, runBatch: async () => { calls++; return reviewedOutcome(); } });
    expect(result).toBeUndefined();
    expect(calls).toBe(0);
  });

  it("starts no batch once the operator interrupted the scan", async () => {
    const { ledger } = refusedLedger(["a"]);
    let calls = 0;
    const result = await rerunRefusedBatches({ ...common, ledger, shouldStop: () => true, runBatch: async () => { calls++; return reviewedOutcome(); } });
    expect(calls).toBe(0);
    expect(result?.rerun.interrupted).toBe(true);
    expect(result?.refusedRerun.remainingRefusedUnits).toBe(1);
  });
});
