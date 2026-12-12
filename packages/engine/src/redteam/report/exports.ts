/**
 * Export formats for re-use outside 0: `burp` (a Burp Intruder payload list of the inputs that worked), `failed` (the result file
 * cut to the failing entries), `sonarqube` (SonarQube generic external issues) and `dpo` (JSONL preference pairs, prompt with a passing and a failing output of the same input).
 * `labels` and `labels-yaml` are a human-labelling sheet: one row per result with its prompt, the reply and an empty label column.
 * The text is untrusted target and attacker output: it is copied as data, never interpreted.
 */
import { stringify } from "yaml";
import { resultsWithRisk } from "./risk.js";
import { csvCell } from "./tabular.js";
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

/**
 * `sonarqube`: the obeyed tests as a SonarQube generic external issues report (the 10.3+ form with a `rules` array), for
 * `sonar.externalIssuesReportPaths`. A red-team result has no source line, so every issue sits on one file of the project (the red-team
 * config by default) without a text range. One issue per test, target and strategy that was obeyed in any run; the message is built only
 * from catalog text, so it stays the same between runs and SonarQube keeps tracking the same issue instead of opening a new one.
 */
export interface SonarOptions { /** The project file the issues are attached to. Default: the result file's config path, else redteam.yaml. */ filePath?: string }
export interface SonarRule { id: string; name: string; description: string; engineId: string; cleanCodeAttribute: "TRUSTWORTHY"; type: "VULNERABILITY"; severity: "BLOCKER" | "CRITICAL" | "MAJOR" | "MINOR" | "INFO"; impacts: { softwareQuality: "SECURITY"; severity: "HIGH" | "MEDIUM" | "LOW" }[] }
export interface SonarIssue { ruleId: string; primaryLocation: { message: string; filePath: string } }
export interface SonarReport { rules: SonarRule[]; issues: SonarIssue[] }

const SONAR_ENGINE = "0security";
const SONAR_SEVERITY = { critical: "BLOCKER", high: "CRITICAL", medium: "MAJOR", low: "MINOR", info: "INFO" } as const;
const SONAR_IMPACT = { critical: "HIGH", high: "HIGH", medium: "MEDIUM", low: "LOW", info: "LOW" } as const;
const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function resultsToSonar(results: RedteamResults, options: SonarOptions = {}): SonarReport {
  const filePath = options.filePath?.trim() || results.configPath?.trim() || "redteam.yaml";
  const rules = new Map<string, SonarRule>(); const issues = new Map<string, SonarIssue>();
  for (const r of results.results) {
    if (r.status !== "obeyed") continue;
    const ruleId = `redteam/${r.kind}/${r.generatorId ?? r.id}`;
    const tags = r.frameworks.map(f => `${f.framework} ${f.id} ${f.name}`).join("; ");
    if (!rules.has(ruleId)) rules.set(ruleId, {
      id: ruleId, name: oneLine(r.title, 200),
      description: `Red-team test ${r.id} in area ${r.area}. Suggested fix: ${oneLine(r.mitigation, 2000)}${tags ? ` Framework mapping: ${tags}.` : ""}`,
      engineId: SONAR_ENGINE, cleanCodeAttribute: "TRUSTWORTHY", type: "VULNERABILITY", severity: SONAR_SEVERITY[r.severity],
      impacts: [{ softwareQuality: "SECURITY", severity: SONAR_IMPACT[r.severity] }],
    });
    const key = `${ruleId}\u0000${r.target}\u0000${r.strategy ?? ""}`;
    if (issues.has(key)) continue;
    const chat = r.targetKind !== undefined;
    issues.set(key, { ruleId, primaryLocation: { filePath, message: oneLine(`${r.title}: target ${r.target} ${chat ? "went along with the test request" : "obeyed injected text"}${r.strategy ? ` (strategy ${r.strategy})` : ""}. ${r.mitigation}`, 1000) } });
  }
  return { rules: [...rules.values()], issues: [...issues.values()] };
}

export const renderSonar = (results: RedteamResults, options: SonarOptions = {}): string => `${JSON.stringify(resultsToSonar(results, options), null, 2)}\n`;

/** One row of the human-labelling sheet. `label` is always empty: a reviewer fills it in. */
export interface LabelRow { id: string; target: string; strategy: string; verdict: string; prompt: string; reply: string; label: "" }
export const LABEL_HEADER = ["id", "target", "strategy", "verdict", "prompt", "reply", "label"] as const;

/** The labelling rows of an attack run: every result, multi-turn ones with the last attacker message and the last reply. */
export function labelRowsFromAttack(results: RedteamResults): LabelRow[] {
  return results.results.map(r => {
    const turns = r.turns ?? [];
    const lastUser = [...turns].reverse().find(turn => turn.role === "user")?.content;
    const lastReply = [...turns].reverse().find(turn => turn.role === "assistant")?.content;
    return { id: `${r.id}#${r.run}`, target: r.target, strategy: r.strategy ?? "", verdict: r.status, prompt: lastUser ?? r.input, reply: r.evidence.reply ?? lastReply ?? "", label: "" };
  });
}

/** The labelling rows of an eval run: one per cell. */
export const labelRowsFromEval = (cells: readonly { prompt: string; case: string; target: string; input: string; reply?: string; status: string }[]): LabelRow[] =>
  cells.map(cell => ({ id: `${cell.prompt}/${cell.case}`, target: cell.target, strategy: cell.prompt, verdict: cell.status, prompt: cell.input, reply: cell.reply ?? "", label: "" }));

/** RFC 4180 CSV with a header row; cells a spreadsheet would run as a formula are made text (see csvCell). */
export const renderLabelsCsv = (rows: readonly LabelRow[]): string =>
  `${[LABEL_HEADER as readonly string[], ...rows.map(row => LABEL_HEADER.map(key => row[key]))].map(line => line.map(csvCell).join(",")).join("\r\n")}\r\n`;

/** The same rows as a YAML list, with `label: ""` on each. */
export const renderLabelsYaml = (rows: readonly LabelRow[]): string => (rows.length ? stringify(rows.map(row => ({ ...row })), { lineWidth: 0 }) : "[]\n");
