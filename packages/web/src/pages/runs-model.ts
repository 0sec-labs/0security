import type { RunRecord } from "@0/engine/shared";
import { findingSourceScanIds } from "@/console/finding-context";
import type { FindingGroup } from "@/types";

/** Runs own the history. A finding family can appear in several child scans of one workflow. */
export function runHistory(runs: readonly RunRecord[], groups?: readonly FindingGroup[]) {
  const byScan = new Map<string, FindingGroup[]>();
  for (const group of groups ?? []) {
    for (const id of findingSourceScanIds(group)) {
      const entries = byScan.get(id) ?? [];
      entries.push(group);
      byScan.set(id, entries);
    }
  }
  return runs.map(run => ({
    run,
    findings: groups ? [...new Set(run.native.scanIds.flatMap(id => byScan.get(id) ?? []))] : undefined,
    thread: run.conversation?.sessionId ? `/chats/${encodeURIComponent(run.conversation.sessionId)}` : undefined,
  }));
}
