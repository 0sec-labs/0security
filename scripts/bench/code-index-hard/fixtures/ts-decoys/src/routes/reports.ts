import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { settings } from "../config/settings.js";
import { truncate } from "../lib/format.js";
import { describeUpload, readUpload } from "../lib/uploads.js";

export function handleListReports(): string[] {
  return readdirSync(settings.reportRoot)
    .filter((name) => name.endsWith(".csv"))
    .sort();
}

export function handleDownloadReport(query: Record<string, string>): string {
  const fileName = query.file ?? "";
  return readFileSync(join(settings.reportRoot, fileName), "utf8");
}

export function handleReportPreview(query: Record<string, string>): string {
  const names = handleListReports();
  const wanted = names.includes(query.file ?? "") ? query.file! : names[0];
  if (!wanted) return "";
  return truncate(readFileSync(join(settings.reportRoot, wanted), "utf8"), 500);
}

export function handleUploadInfo(query: Record<string, string>) {
  return describeUpload(query.name ?? "");
}

export function handleUploadBody(query: Record<string, string>): string {
  return readUpload(query.name ?? "");
}
