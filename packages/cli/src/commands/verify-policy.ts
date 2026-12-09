import { statSync } from "node:fs";
import { boundedPolicySchema, normalizedPolicyDigest } from "../scan-bounded-policy.js";
import { loadPolicies } from "../scan-steering.js";
import { retainedScanSnapshot } from "../web/report-artifacts.js";
import { UsageError } from "./output.js";
import type { VerifyCandidate } from "./verify.js";

export function retainedVerificationPolicy(file: string, candidate: VerifyCandidate) {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new UsageError("--policy requires a policy file.");
  const report = retainedScanSnapshot(candidate.scanId, candidate.dbPath);
  const finding = report.findings.find(item => item.id === candidate.id && item.category === "policy-violation");
  const receipt = report.sourceReview?.policyVerdicts?.find(item => item.verdict === "fail"
    && finding?.templateId === `policy:${item.id}` && item.path === candidate.path && item.line === candidate.startLine);
  if (!receipt?.policyDigest) throw new UsageError("The finding has no matching retained Pi policy digest.");
  const parsed = boundedPolicySchema.safeParse(loadPolicies([file], receipt.source).policies);
  const rule = parsed.success && parsed.data.length === 1 ? parsed.data[0] : undefined;
  if (!rule || normalizedPolicyDigest(rule) !== receipt.policyDigest) {
    throw new UsageError("The supplied policy does not match the finding's retained Pi policy digest.");
  }
  return { policyDigest: receipt.policyDigest, input: { finding: candidate.id, id: rule.id, rule: rule.rule, appliesTo: rule.appliesTo, originalHead: report.sourceReview?.head } };
}
