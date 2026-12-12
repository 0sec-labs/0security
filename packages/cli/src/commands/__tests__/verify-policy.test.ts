import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePolicyFile } from "@0/engine/shared";
import { osecDB } from "@0/engine/storage";
import { expect, it, vi } from "vitest";
import { normalizedPolicyDigest } from "../../scan-bounded-policy.js";
import { defaultVerifyDeps, runVerify } from "../verify.js";

it.each(["matched", "modified", "missing digest"] as const)("checks retained policy evidence before model dispatch (%s)", async mode => {
  const root = mkdtempSync(join(tmpdir(), "verify-policy-"));
  const dbPath = join(root, "test.db");
  const policy = join(root, "renamed.md");
  const original = "---\nid: retention\ntitle: Retention\nseverity: high\n---\nRetain records at most 14 days.\n";
  const entry = parsePolicyFile("original.md", original, "policy").policy;
  try {
    writeFileSync(join(root, "settings.ts"), "export const retentionDays = 30;\n");
    writeFileSync(policy, mode === "modified" ? original.replace("14 days", "31 days") : original);
    const db = new osecDB(dbPath);
    try {
      const scan = db.createScan({ target: root, depth: "deep", format: "json" });
      db.saveFinding(scan, {
        id: "retention-finding", templateId: "policy:retention", title: "Retention policy violation",
        description: "The configured retention exceeds the policy.", category: "policy-violation", severity: "high",
        status: "discovered", evidence: { request: "", response: "" }, timestamp: Date.now(),
        reviewAnnotation: { path: "settings.ts", startLine: 1 },
      });
      db.completeScan(scan, { source: "pi-committed-review", originalReport: {
        warnings: [], sourceReview: { runner: "pi", head: "a".repeat(40), files: 1, reviewed: 1, policyVerdicts: [{
          id: entry.id, title: entry.title, source: entry.source, verdict: "fail", evidence: "Retention exceeds the policy.",
          path: "settings.ts", line: 1, ...(mode !== "missing digest" ? { policyDigest: normalizedPolicyDigest(entry) } : {}),
        }] },
      } });
    } finally { db.close(); }
    const piVerify = vi.fn(async () => ({
      tokens: 10, costUsd: 0.01, evidence: { head: "a".repeat(40), lines: new Map([["settings.ts", 1]]) },
      reply: '```json\n{"id":"retention-finding","verdict":"true-positive","reasoning":"The policy limit is exceeded at settings.ts:1."}\n```',
    }));
    const open = vi.fn();
    const run = runVerify(["retention-finding"], {
      folder: root, dbPath, policy, budget: "2", perFinding: "0.3", concurrency: "1", batch: "1",
      maxConsecutiveFailures: "3", timeout: "60",
    }, { ...defaultVerifyDeps, err: vi.fn(), metrics: undefined, piVerify, open });
    if (mode === "matched") {
      const report = await run;
      const policyDigest = normalizedPolicyDigest(entry);
      expect(report.items[0]).toMatchObject({ verdict: "true-positive", policyDigest });
      expect(defaultVerifyDeps.loadCandidates(dbPath)[0]?.verification?.policyDigest).toBe(policyDigest);
      expect(piVerify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        policies: [{ finding: "retention-finding", id: "retention", rule: entry.rule, appliesTo: [], originalHead: "a".repeat(40) }],
      }));
    } else {
      await expect(run).rejects.toThrow(/retained Pi policy digest/);
      expect(piVerify).not.toHaveBeenCalled();
    }
    expect(open).not.toHaveBeenCalled();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
