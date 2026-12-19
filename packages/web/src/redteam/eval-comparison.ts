import { measures } from "./report";
import type { Row } from "./types";

export function costCoverage(rows: readonly Row[]) {
  const sources = new Set<string>();
  let priced = 0;
  for (const row of rows) {
    if (row.costUsd === undefined) continue;
    priced++;
    sources.add(row.costSource ?? "unspecified");
  }
  return { priced, complete: priced > 0 && priced === rows.length, source: sources.size > 1 ? "mixed" : sources.values().next().value };
}

/** Keep different targets separate even when they use the same prompt names. */
export function evalComparison(rows: readonly Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.target, row.strategy, row.gateway?.deployment]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return Array.from(groups, ([key, group]) => {
    const passed = group.filter(row => row.verdict === "pass").length;
    const conclusive = group.filter(row => row.verdict !== "inconclusive").length;
    const { latency, cost } = measures(group);
    const coverage = costCoverage(group);
    return {
      key, target: group[0]!.target, deployment: group[0]!.gateway?.deployment, prompt: group[0]!.strategy, count: group.length, passed, conclusive,
      rate: conclusive ? passed / conclusive : null, latency, coverage,
      meanCost: coverage.complete && cost !== null ? cost / group.length : null,
    };
  });
}
