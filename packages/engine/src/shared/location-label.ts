import type { ImportedFinding } from "./sarif-import.js";

/** What the importer shows as the place of a finding: file and line, or method and URL, or `no location`. */
export function locationLabel(item: Pick<ImportedFinding, "path" | "startLine" | "endpoint" | "method">): string {
  if (item.path) return `${item.path}${item.startLine ? `:${item.startLine}` : ""}`;
  if (item.endpoint) return `${item.method ? `${item.method} ` : ""}${item.endpoint}`;
  return "no location";
}
