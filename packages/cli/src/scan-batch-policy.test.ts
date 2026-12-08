import { expect, it } from "vitest";
import type { PolicyEntry, ScanReport } from "@0/engine/shared";
import { batchPolicy } from "./scan-usage.js";

it("keeps verified failures and withholds passes until every batch has a verdict", () => {
  const rule = { id: "access", title: "Access checks", source: "org" } as PolicyEntry;
  const receipt = (verdict: "pass" | "fail" | "not-applicable") => ({
    scanStatus: "complete", sourceReview: { runner: "pi", head: "commit", files: 1, reviewed: 1,
      policyVerdicts: [{ id: rule.id, title: rule.title, source: rule.source, verdict, evidence: "Checked access.", path: "route.ts", line: 2 }] },
  }) satisfies Pick<ScanReport, "sourceReview" | "scanStatus">;
  const coverage = (complete: boolean) => ({ complete, batches: { total: 2, reviewed: complete ? 2 : 1, pending: complete ? 0 : 1 } });
  expect(batchPolicy([receipt("pass")], [rule], coverage(false)).policyVerdicts?.[0]?.verdict).toBe("incomplete");
  expect(batchPolicy([receipt("pass")], [rule], coverage(true)).policyVerdicts?.[0]?.verdict).toBe("incomplete");
  expect(batchPolicy([receipt("fail")], [rule], coverage(false)).policyVerdicts?.[0]).toMatchObject({
    verdict: "fail", path: "route.ts", line: 2, reviewedBatches: 1, totalBatches: 2,
  });
  expect(batchPolicy([receipt("not-applicable"), receipt("pass")], [rule], coverage(true)).policyVerdicts?.[0]?.verdict).toBe("pass");
});
