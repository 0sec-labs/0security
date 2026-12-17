import { expect, it } from "vitest";
import type { RunRecord } from "@0/engine/shared";
import type { FindingGroup } from "@/types";
import { runHistory } from "./runs-model";

const scan: RunRecord = {
  id: "scan:one", kind: "scan", title: "Example", target: "Example", status: "completed",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:01Z",
  native: { scanIds: ["one"] }, conversation: null,
};

it("keeps runs with zero findings and distinguishes an unavailable dashboard", () => {
  expect(runHistory([scan], [])).toEqual([{ run: scan, findings: [], thread: undefined }]);
  expect(runHistory([scan])[0].findings).toBeUndefined();
});

it("links only explicit threads and counts a family once across a workflow's scans", () => {
  const workflow = { ...scan, id: "workflow:one", kind: "workflow" as const, native: { scanIds: ["two", "three"] }, conversation: { sessionId: "a b" } };
  const family = { sourceScanIds: ["two"], latest: { scanId: "three" } } as FindingGroup;
  expect(runHistory([workflow, scan], [family])).toEqual([
    { run: workflow, findings: [family], thread: "/chats/a%20b" },
    { run: scan, findings: [], thread: undefined },
  ]);
});
