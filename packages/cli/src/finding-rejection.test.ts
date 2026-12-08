import { describe, expect, it } from "vitest";
import { findingTotals, type Finding } from "@0/engine/shared";
import { findingRejection, rejectionPhrase } from "./finding-rejection.js";
import { scanFindingsFor } from "./commands/findings-list-scan.js";

const verdict = (extra: Record<string, unknown> = {}) => JSON.stringify({ verdict: "false-positive", reasoning: "Parameterized at db.ts:12.", verifiedAt: "2026-12-01T00:00:00.000Z", confidence: "high", claimMatchesCode: true, applied: true, ...extra });
const finding = (id: string, extra: Partial<Finding> & Record<string, unknown> = {}): Finding => ({ id, templateId: "m", title: id, description: "d", severity: "high", category: "sqli", status: "discovered", evidence: { request: "r", response: "x", analysis: "a" }, timestamp: 1, ...extra } as Finding);

describe("findingRejection", () => {
  it("reads a scan rejection with its reason and a verify --apply rejection with its verdict", () => {
    expect(findingRejection({ status: "false-positive", triageNote: "No sink reachable." })).toEqual({ by: "scan", reasoning: "No sink reachable." });
    expect(rejectionPhrase({ status: "false-positive" })).toBe("rejected by the scan");
    expect(findingRejection({ status: "discovered", modelVerification: verdict() })).toEqual({ by: "verify", reasoning: "Parameterized at db.ts:12.", confidence: "high", claimMatchesCode: true });
    expect(rejectionPhrase({ modelVerification: verdict({ claimMatchesCode: false }) })).toContain("claim does not match the code");
  });

  it("does not match open findings, an unapplied verdict, or a person's own dismissal", () => {
    expect(findingRejection({ status: "discovered" })).toBeUndefined();
    expect(findingRejection({ status: "discovered", modelVerification: verdict({ applied: false }) })).toBeUndefined();
    expect(findingRejection({ status: "discovered", modelVerification: verdict({ verdict: "true-positive" }) })).toBeUndefined();
    expect(findingRejection({ status: "discovered", triageNote: "Test only" })).toBeUndefined();
  });
});

describe("findings list --scan with --rejected", () => {
  const all = [finding("open"), finding("scan-rejected", { status: "false-positive", triageNote: "Dead code." }), finding("verify-rejected", { triageStatus: "suppressed", modelVerification: verdict() })];
  it("lists only rejected findings with the flag; without it the list is unchanged", () => {
    expect(scanFindingsFor(all, { scan: "s", rejected: true }).map(f => f.id).sort()).toEqual(["scan-rejected", "verify-rejected"]);
    expect(scanFindingsFor(all, { scan: "s" }).map(f => f.id).sort()).toEqual(["open", "scan-rejected", "verify-rejected"]);
  });

  it("counts rejected findings as dismissed, never as findings", () => {
    expect(findingTotals(all)).toMatchObject({ total: 1, dismissed: 2 });
  });
});
