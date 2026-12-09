import type { ScanFileCoverage } from "@0/engine/shared";
import { MAX_COVERAGE_ROUNDS } from "./scan-batches.js";
import { createHash } from "node:crypto";

/** The committed path selection is part of the remote execution receipt. */
export function sourceReviewPathsDigest(paths: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...paths].sort())).digest("hex");
}

export function verifiedSourceFileCoverage(coverage: ScanFileCoverage | undefined, paths: readonly string[], opened?: number, limit?: number): ScanFileCoverage | undefined {
  if (!coverage || coverage.inScope !== paths.length || coverage.opened !== opened
      || !Array.isArray(coverage.unopened) || coverage.opened !== paths.length - coverage.unopened.length
      || coverage.unopenedCount !== coverage.unopened.length || new Set(coverage.unopened).size !== coverage.unopened.length
      || !coverage.unopened.every(path => paths.includes(path))) return;
  const { allowed, used } = coverage.rounds ?? {};
  if (!Number.isSafeInteger(allowed) || allowed < 0 || allowed > MAX_COVERAGE_ROUNDS || (limit !== undefined && limit !== allowed)
      || !Number.isSafeInteger(used) || used < 0 || used > allowed) return;
  return coverage;
}
