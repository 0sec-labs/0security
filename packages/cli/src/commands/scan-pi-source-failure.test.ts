import { describe, expect, it } from "vitest";
import { recoverPiSourceScan, type PiSourceScanResult } from "./scan-pi-source.js";

describe("recoverPiSourceScan split failure preservation", () => {
  it.each([
    { firstHasFailure: true, secondHasFailure: false },
    { firstHasFailure: false, secondHasFailure: true },
  ])("keeps the error and failure metadata from the same half ($firstHasFailure, $secondHasFailure)", async ({ firstHasFailure, secondHasFailure }) => {
    const transientFailure = { cause: "provider_rate_limit", transient: true, message: "HTTP 429 rate limit" } as const;
    let calls = 0;
    const first: PiSourceScanResult = {
      findings: [], reviewed: [], costUsd: 0.01, outputCapped: true, error: "output cap reached",
    };
    const out = await recoverPiSourceScan({
      first,
      source: {
        worktreeDigest: "d",
        files: [
          { path: "a.ts", content: "export const a = 1;" },
          { path: "b.ts", content: "export const b = 2;" },
        ],
      },
      budget: 1,
      deadline: Date.now() + 60_000,
      run: async (paths, _remaining, beforeDispatch) => {
        if (!beforeDispatch(0.01)) return undefined;
        calls += 1;
        if (calls === 1) {
          return {
            findings: [], reviewed: [], costUsd: 0,
            error: firstHasFailure ? "HTTP 429 rate limit" : "unexpected provider response",
            failure: firstHasFailure ? transientFailure : undefined,
          };
        }
        return {
          findings: [], reviewed: [...paths], costUsd: 0.01,
          ...(secondHasFailure ? { error: "HTTP 429 rate limit", failure: transientFailure } : {}),
        };
      },
    });
    expect(calls).toBe(2);
    expect(out?.result.error).toBe(firstHasFailure ? "HTTP 429 rate limit" : "unexpected provider response");
    expect(out?.result.failure).toEqual(firstHasFailure ? transientFailure : undefined);
  });
});
