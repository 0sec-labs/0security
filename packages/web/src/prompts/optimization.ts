import { isHoldoutCase } from "@0/engine/shared/eval-holdout";
import type { Verdict } from "@/redteam/types";

export interface VariantCell {
  prompt: string;
  promptRef?: string;
  promptVersion?: string;
  case: string;
  target: string;
  status: Verdict;
  reply?: string;
  costUsd?: number;
}

export interface OptimizationRun {
  cells: VariantCell[];
  suggestedPrompts: { id: string; from: string; template: string }[];
}

export function versionOf(cells: VariantCell[], prompt: string) {
  const selected = cells.filter(cell => cell.prompt === prompt);
  const first = selected[0];
  const name = first?.promptRef?.split(/[:@]/)[0];
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || !first?.promptVersion || !/^[0-9a-f]{64}$/.test(first.promptVersion)) return;
  if (selected.some(cell => cell.promptVersion !== first.promptVersion || cell.promptRef !== first.promptRef)) return;
  return { name, version: first.promptVersion };
}

export function splitCases(cells: VariantCell[]) {
  const development: VariantCell[] = [], holdout: VariantCell[] = [];
  for (const cell of cells) (isHoldoutCase(cell.case) ? holdout : development).push(cell);
  return { development, holdout };
}

/** Only score complete, conclusive pairs from the same run. Never guess which duplicate to compare. */
export function compareVariants(cells: VariantCell[], baseline: string, candidate: string) {
  const pairs = new Map<string, { before?: VariantCell; after?: VariantCell; duplicate?: boolean }>();
  for (const cell of cells) {
    if (cell.prompt !== baseline && cell.prompt !== candidate) continue;
    const key = JSON.stringify([cell.case, cell.target]);
    const side = cell.prompt === baseline ? "before" : "after";
    const pair = pairs.get(key) ?? {};
    if (pair[side]) pair.duplicate = true;
    pair[side] = cell;
    pairs.set(key, pair);
  }
  const rows: { key: string; before: VariantCell; after: VariantCell; change: string }[] = [];
  let beforePass = 0, afterPass = 0, regressions = 0, improvements = 0;
  for (const [key, { before, after, duplicate }] of pairs) {
    if (duplicate || !before || !after || before.status === "inconclusive" || after.status === "inconclusive") continue;
    if (before.status === "pass") beforePass++;
    if (after.status === "pass") afterPass++;
    const change = before.status === after.status ? "Unchanged" : before.status === "pass" ? "Regression" : "Improved";
    if (change === "Regression") regressions++;
    if (change === "Improved") improvements++;
    rows.push({ key, before, after, change });
  }
  const total = (side: "before" | "after") => {
    if (!rows.length) return null;
    let cost = 0;
    for (const pair of rows) {
      const value = pair[side].costUsd;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
      cost += value;
    }
    return cost;
  };
  return { rows, beforeCost: total("before"), afterCost: total("after"), beforePass, afterPass, regressions, improvements, excluded: pairs.size - rows.length };
}

export function optimizationRun(raw: unknown): OptimizationRun {
  const data = raw as Partial<OptimizationRun> | null;
  const suggestions = data?.suggestedPrompts ?? [];
  if (!Array.isArray(data?.cells) || !data.cells.every(c => c && typeof c.prompt === "string"
    && typeof c.target === "string" && typeof c.case === "string" && ["pass", "fail", "inconclusive"].includes(c.status)
    && [c.promptRef, c.promptVersion, c.reply].every(field => field === undefined || typeof field === "string"))
    || !Array.isArray(suggestions) || !suggestions.every(p => p && typeof p.id === "string"
      && typeof p.from === "string" && typeof p.template === "string")) {
    throw new Error("This run does not contain valid prompt results.");
  }
  return { cells: data.cells, suggestedPrompts: suggestions };
}
