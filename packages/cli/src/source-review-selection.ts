import { createHash } from "node:crypto";

/** The committed path selection is part of the remote execution receipt. */
export function sourceReviewPathsDigest(paths: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...paths].sort())).digest("hex");
}
