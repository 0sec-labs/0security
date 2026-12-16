import { expect, it } from "vitest";
import type { FindingGroup, ScanRecord } from "@/types";
import { findingsExportPath, scanReports } from "./reports-model";

const family = (id: string) => ({ latest: { id } }) as FindingGroup;

it("exports one latest record per family and encodes the selection", () => {
  expect(findingsExportPath([family("a+b"), family("team&2")])).toBe("/api/findings/export?ids=a%2Bb%2Cteam%262");
});

it("never silently truncates an unrepresentable selection", () => {
  expect(findingsExportPath([])).toBeUndefined();
  expect(findingsExportPath([family("one,two")])).toBeUndefined();
  expect(findingsExportPath(Array.from({ length: 501 }, (_, i) => family(String(i))))).toBeUndefined();
  expect(findingsExportPath([family("x".repeat(8000))])).toBeUndefined();
});

it("keeps empty and incomplete scans newest first without reordering the dashboard", () => {
  const older = { id: "one", startedAt: "2026-01-01T12:00:00+03:00", summary: { totalFindings: 0 } } as ScanRecord;
  const newer = { id: "two/a", startedAt: "2026-01-01T10:00:00Z", status: "running" } as ScanRecord;
  const scans = [older, newer];
  expect(scanReports(scans)).toMatchObject([{ scan: newer, path: "/api/scans/two%2Fa/export" }, { scan: older }]);
  expect(scans[0]).toBe(older);
});
