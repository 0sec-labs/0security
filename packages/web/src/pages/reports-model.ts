import type { FindingGroup, ScanRecord } from "@/types";

// The findings endpoint takes a comma-separated selection of at most 500 IDs.
// Fall back to the Findings picker if a full selection won't fit in a request.
export function findingsExportPath(groups: readonly FindingGroup[]) {
  if (!groups.length || groups.length > 500) return;
  const ids = groups.map(group => group.latest.id);
  if (ids.some(id => !id || id.includes(","))) return;
  const path = `/api/findings/export?ids=${encodeURIComponent(ids.join(","))}`;
  return path.length <= 8000 ? path : undefined;
}

export function scanReports(scans: readonly ScanRecord[]) {
  return scans.map(scan => ({
    scan,
    started: Date.parse(scan.startedAt) || 0,
    path: `/api/scans/${encodeURIComponent(scan.id)}/export`,
  })).sort((a, b) => b.started - a.started);
}
