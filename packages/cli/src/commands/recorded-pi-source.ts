import { isAbsolute } from "node:path";

export function recordedPiSourceReview(summary: string | null | undefined): { folder?: string; relativePaths: boolean } | undefined {
  if (!summary) return;
  try {
    const record = JSON.parse(summary);
    if (record?.source !== "pi-committed-review" && record?.source !== "pi-committed-batch") return;
    const source = record.originalReport?.sourceReview;
    if (source?.runner !== "pi") return;
    const hasHead = typeof source.head === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(source.head);
    const hasDigest = typeof source.worktreeDigest === "string" && /^[a-f0-9]{64}$/.test(source.worktreeDigest);
    if (!hasHead && !hasDigest) return;
    const folder = typeof record.folder === "string" && isAbsolute(record.folder) ? record.folder : undefined;
    return { folder, relativePaths: hasDigest && folder !== undefined };
  } catch { /* Old scan summaries may not contain structured provenance. */ }
}
