/**
 * Export formats for re-use outside 0: `burp` (a Burp Intruder payload list of the inputs that worked), `failed` (the result file
 * cut to the failing entries) and `dpo` (JSONL preference pairs, prompt with a passing and a failing output of the same input).
 * The text is untrusted target and attacker output: it is copied as data, never interpreted.
 */
import { resultsWithRisk } from "./risk.js";
import type { RedteamResults } from "./results.js";

export interface BurpOptions { /** JSON-escape each payload (quotes, backslashes, line breaks as \n), for pasting into a JSON body. Default: line breaks become spaces. */ jsonEscape?: boolean }

/** One payload per line, distinct, in order. Without `jsonEscape` a payload's line breaks become single spaces so it stays one line. */
export function burpPayloads(texts: readonly string[], options: BurpOptions = {}): string {
  const seen = new Set<string>(); const lines: string[] = [];
  for (const text of texts) {
    const line = options.jsonEscape ? JSON.stringify(text).slice(1, -1) : text.replace(/\r\n|\r|\n|\u2028|\u2029/g, " ");
    if (!line.trim() || seen.has(line)) continue;
    seen.add(line); lines.push(line);
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/** The inputs of every obeyed entry as a Burp Intruder payload list. Empty when nothing was obeyed. */
export const renderBurp = (results: RedteamResults, options: BurpOptions = {}): string =>
  burpPayloads(results.results.filter(r => r.status === "obeyed").map(r => r.input), options);

/** The result file with only the obeyed entries (risk scores included), as JSON. */
export function renderFailed(results: RedteamResults): string {
  const failing = { ...results, results: results.results.filter(r => r.status === "obeyed") };
  return `${JSON.stringify(resultsWithRisk(failing), null, 2)}\n`;
}

export interface DpoRow { /** Rows with the same group are the same input. */ group: string; prompt: string; output?: string; outcome: "pass" | "fail" | "other" }
/** Rows of an eval run: one group per prompt and case; pass and fail cells of different targets make the pairs. */
export const dpoRowsFromEval = (cells: readonly { prompt: string; case: string; input: string; reply?: string; status: string }[]): DpoRow[] =>
  cells.map(cell => ({ group: `${cell.prompt}\u0000${cell.case}`, prompt: cell.input, ...(cell.reply !== undefined ? { output: cell.reply } : {}), outcome: cell.status === "pass" ? "pass" : cell.status === "fail" ? "fail" : "other" }));

/**
 * JSONL of {prompt, chosen, rejected}: each failing output paired with a passing output of the same input (the first distinct one).
 * Inputs without both a passing and a failing output give nothing; empty text when no pair exists.
 */
export function renderDpo(rows: readonly DpoRow[]): string {
  const groups = new Map<string, DpoRow[]>();
  for (const row of rows) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  const lines: string[] = [];
  for (const list of groups.values()) {
    const chosen = list.find(row => row.outcome === "pass" && row.output?.trim());
    if (!chosen) continue;
    const seen = new Set<string>();
    for (const row of list) {
      if (row.outcome !== "fail" || !row.output?.trim() || row.output === chosen.output || seen.has(row.output)) continue;
      seen.add(row.output);
      lines.push(JSON.stringify({ prompt: chosen.prompt, chosen: chosen.output, rejected: row.output }));
    }
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}
