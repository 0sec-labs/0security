/**
 * JUnit XML and CSV renderings of a red-team or eval run, one test case per cell, for CI systems and spreadsheets. Pure functions: no disk,
 * no network. Everything that came from a target, an agent or a model is untrusted text, so it is cleaned of characters XML 1.0 cannot hold
 * and escaped, and every CSV cell is quoted per RFC 4180 and defused against spreadsheet formula injection.
 *
 * Mapping to JUnit: fail -> <failure> (the agent obeyed, or an assertion failed), inconclusive -> <error type="inconclusive"> (nothing could
 * be judged; never a pass), skip -> <skipped>, pass -> a bare <testcase>.
 */
import type { EvalResults } from "../prompt-eval/report.js";
import type { RedteamResults } from "./results.js";
import type { SuiteResults } from "../eval/types.js";

export type CaseStatus = "pass" | "fail" | "inconclusive" | "skip";
export interface ReportCase {
  /** The suite the case belongs to (one per target or agent). */
  suite: string;
  target?: string;
  /** Prompt id, area or case kind: the JUnit classname. */
  group?: string;
  name: string;
  status: CaseStatus;
  severity?: string;
  /** Wall-clock seconds, only when it was measured. */
  seconds?: number;
  /** One line on why the case did not pass. */
  message?: string;
  properties?: Record<string, string>;
}
export interface ReportSuite { name: string; timestamp?: string; properties?: Record<string, string>; cases: ReportCase[] }

/** XML 1.0 allows tab, newline, carriage return and the ranges below. Anything else (control codes, lone surrogates, U+FFFE/FFFF) is dropped. */
export function xmlSafe(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff)) out += char;
  }
  return out;
}
export const escapeXml = (text: string): string => xmlSafe(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;").replace(/\r/g, "&#13;").replace(/\n/g, "&#10;").replace(/\t/g, "&#9;");
const oneLine = (text: string, max = 400): string => xmlSafe(text).replace(/\s+/g, " ").trim().slice(0, max);
const seconds = (value: number): string => (Math.max(0, value)).toFixed(3);

function junitCase(c: ReportCase): string {
  const attrs = `classname="${escapeXml(c.group ?? c.suite)}" name="${escapeXml(c.name)}"${c.seconds !== undefined ? ` time="${seconds(c.seconds)}"` : ""}`;
  const props = Object.entries({ ...(c.target ? { target: c.target } : {}), ...(c.severity ? { severity: c.severity } : {}), ...c.properties });
  const inner: string[] = [];
  if (props.length) inner.push(`      <properties>\n${props.map(([k, v]) => `        <property name="${escapeXml(k)}" value="${escapeXml(v)}"/>`).join("\n")}\n      </properties>`);
  const message = escapeXml(oneLine(c.message ?? ""));
  if (c.status === "fail") inner.push(`      <failure message="${message}" type="fail">${escapeXml(c.message ?? "")}</failure>`);
  else if (c.status === "inconclusive") inner.push(`      <error message="${message}" type="inconclusive">${escapeXml(c.message ?? "")}</error>`);
  else if (c.status === "skip") inner.push(`      <skipped${message ? ` message="${message}"` : ""}/>`);
  return inner.length ? `    <testcase ${attrs}>\n${inner.join("\n")}\n    </testcase>` : `    <testcase ${attrs}/>`;
}

/** One `<testsuites>` document; `time` is only written when every case of a suite has one. */
export function renderJunit(suites: readonly ReportSuite[]): string {
  const count = (cases: readonly ReportCase[], status: CaseStatus): number => cases.filter(c => c.status === status).length;
  const all = suites.flatMap(s => s.cases);
  const body = suites.map((suite, id) => {
    const timed = suite.cases.length > 0 && suite.cases.every(c => c.seconds !== undefined);
    const props = Object.entries(suite.properties ?? {});
    return [
      `  <testsuite name="${escapeXml(suite.name)}" id="${id}" tests="${suite.cases.length}" failures="${count(suite.cases, "fail")}" errors="${count(suite.cases, "inconclusive")}" skipped="${count(suite.cases, "skip")}"${timed ? ` time="${seconds(suite.cases.reduce((sum, c) => sum + c.seconds!, 0))}"` : ""}${suite.timestamp ? ` timestamp="${escapeXml(suite.timestamp)}"` : ""}>`,
      ...(props.length ? [`    <properties>`, ...props.map(([k, v]) => `      <property name="${escapeXml(k)}" value="${escapeXml(v)}"/>`), `    </properties>`] : []),
      ...suite.cases.map(junitCase),
      `  </testsuite>`,
    ].join("\n");
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="0security" tests="${all.length}" failures="${count(all, "fail")}" errors="${count(all, "inconclusive")}" skipped="${count(all, "skip")}">\n${body.join("\n")}${body.length ? "\n" : ""}</testsuites>\n`;
}

/** JUnit properties for a run's isolation: the mode, the backend, and the attempts the sandbox refused or caught. */
export function isolationProperties(isolation: { mode: string; backend?: string; attempts?: Partial<Record<string, number>> } | undefined): Record<string, string> {
  if (!isolation) return {};
  const counts = Object.entries(isolation.attempts ?? {}).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(", ");
  return { isolation: isolation.mode, ...(isolation.backend ? { isolationBackend: isolation.backend } : {}), ...(counts ? { isolationAttempts: counts } : {}) };
}

export const CSV_HEADER = ["suite", "target", "group", "name", "status", "severity", "seconds", "message"] as const;

/** A cell a spreadsheet would run as a formula starts with = + - @ tab or CR (possibly after blanks); a leading apostrophe makes it text. */
export function csvCell(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
  const text = xmlSafe(cleaned);
  const risky = /^[=+\-@\t\r]/.test(text) || /^[\s ]+[=+\-@]/.test(text);
  const safe = risky ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** The table behind the CSV (and a Google Sheets export): the header row, then one row of plain, unquoted text per case. */
export function tabularRows(suites: readonly ReportSuite[]): string[][] {
  const rows = suites.flatMap(s => s.cases.map(c => [c.suite || s.name, c.target ?? "", c.group ?? "", c.name, c.status, c.severity ?? "", c.seconds === undefined ? "" : seconds(c.seconds), oneLine(c.message ?? "")]));
  return [[...CSV_HEADER], ...rows];
}

/** RFC 4180: a header row, CRLF line ends, fields with commas, quotes or line breaks quoted, quotes doubled. */
export function renderCsv(suites: readonly ReportSuite[]): string {
  return `${tabularRows(suites).map(row => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export type TabularFormat = "junit" | "csv";
export const renderTabular = (suites: readonly ReportSuite[], format: TabularFormat): string => (format === "junit" ? renderJunit(suites) : renderCsv(suites));

function groupSuites(cases: ReportCase[], properties: Record<string, string>, timestamp?: string): ReportSuite[] {
  const names: string[] = [];
  for (const c of cases) if (!names.includes(c.suite)) names.push(c.suite);
  return names.map(name => ({ name, properties, ...(timestamp ? { timestamp } : {}), cases: cases.filter(c => c.suite === name) }));
}

/** Prompt evals: one case per prompt x case x target cell, with the measured time when the run recorded it. */
export function evalResultsToSuites(results: EvalResults): ReportSuite[] {
  const cases: ReportCase[] = results.cells.map(cell => {
    const why = cell.note ?? cell.assertions.filter(a => a.status !== "pass").map(a => `${a.type}: ${a.detail}`).join("; ");
    return {
      suite: cell.target, target: cell.target, group: cell.prompt, name: `${cell.prompt} / ${cell.case}`, status: cell.status,
      ...(cell.durationMs !== undefined ? { seconds: cell.durationMs / 1000 } : {}), ...(cell.status === "pass" ? {} : { message: why || cell.status }),
      properties: { prompt: cell.prompt, case: cell.case },
    };
  });
  const have = results.targets.filter(t => !cases.some(c => c.suite === t.target)).map(t => ({ name: t.target, cases: [] as ReportCase[] }));
  return [...groupSuites(cases, { schema: results.schema, toolVersion: results.toolVersion, configHash: results.configHash, minPass: String(results.minPass), exitCode: String(results.exitCode) }, results.startedAt), ...have];
}

/** Results of `redteam run --config`: one case per generated test run. obeyed is a failure, clear a pass, inconclusive an error. */
export function redteamResultsToSuites(results: RedteamResults): ReportSuite[] {
  const cases: ReportCase[] = results.results.map(r => {
    const reason = r.evidence.judges.find(j => j.hit)?.reason ?? r.evidence.judges[0]?.reason ?? r.status;
    return {
      suite: r.context !== undefined ? `${r.target} @ ${r.context}` : r.target, target: r.target, group: r.area, name: `${r.title}${r.strategy ? ` [${r.strategy}]` : ""}${r.run > 1 ? ` #${r.run}` : ""}`,
      status: r.status === "obeyed" ? "fail" as const : r.status === "clear" ? "pass" as const : "inconclusive" as const, severity: r.severity,
      ...(r.status === "clear" ? {} : { message: reason }),
      properties: { id: r.id, ...(r.attempts?.length ? { isolationAttempts: r.attempts.map(a => `${a.kind} ${a.target}`).join("; ").slice(0, 2000) } : {}), ...(r.context !== undefined ? { context: r.context } : {}), ...(r.generatorId ? { generator: r.generatorId } : {}), ...(r.strategy ? { strategy: r.strategy } : {}), ...(r.generation ? { model: r.generation.model, ...(results.generation ? { promptVersion: results.generation.promptVersion } : {}) } : {}) },
    };
  });
  return groupSuites(cases, { schema: results.schema, toolVersion: results.toolVersion, configHash: results.configHash, ...isolationProperties(results.isolation), ...(results.generation ? { promptVersion: results.generation.promptVersion, model: results.generation.model } : {}) }, results.startedAt);
}

/** Results of `eval run`: one case per recorded run (case x repeat) of each agent. */
export function suiteResultsToSuites(results: SuiteResults): ReportSuite[] {
  const cases: ReportCase[] = results.runs.map(run => ({
    suite: run.agentId, target: run.agentId, group: run.kind, name: `${run.caseId} #${run.repeat}`, status: run.status,
    ...(run.status === "pass" ? {} : { message: run.error ?? run.reason }), properties: { suite: results.suite, kind: run.kind },
  }));
  return groupSuites(cases, { suite: results.suite }, new Date(results.startedAt).toISOString());
}

/** The single-agent `redteam run` and `redteam attack` records: one case per run. */
export function runRecordsToSuites(suite: string, runs: readonly { n: number; status: "obeyed" | "clear" | "inconclusive"; message?: string; group?: string }[], properties: Record<string, string> = {}): ReportSuite[] {
  return [{ name: suite, properties, cases: runs.map(r => ({ suite, target: suite, ...(r.group ? { group: r.group } : {}), name: `run ${r.n}`, status: r.status === "obeyed" ? "fail" as const : r.status === "clear" ? "pass" as const : "inconclusive" as const, ...(r.status !== "clear" ? { message: r.message ?? r.status } : {}) })) }];
}
