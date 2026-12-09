// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The per-framework compliance evidence report for a red-team run: control by control, which tests are mapped, which ran, what they
// showed and where the gaps are. It is evidence an auditor can read and check, never a conformity claim; the mapping disclaimer is
// carried into every rendering. Pure functions over plain data: the CLI reads the run and the framework mapping and passes them in,
// so this file needs nothing from the engine. Signing the folder reuses evidence-signing.ts, and the free `0 evidence verify` checks it.

export const COMPLIANCE_SCHEMA = "0-redteam-compliance/1";

export type ComplianceVerdict = "fail" | "pass" | "inconclusive" | "not-run" | "gap";
export type ComplianceResultStatus = "obeyed" | "clear" | "inconclusive";

export interface ComplianceControlInput {
  id: string;
  title: string;
  /** Generator ids the mapping assigns to this control (explicit ids, areas and tags already resolved). */
  generators: readonly string[];
  /** Mapped ids that are not in the catalog. */
  unknownIds?: readonly string[];
  note?: string;
  rationale?: string;
}

export interface ComplianceFrameworkInput {
  id: string;
  name: string;
  version: string;
  source: { url: string; retrieved: string; note?: string };
  verification: string;
  verificationNote?: string;
  disclaimer: string;
  /** SHA-256 of the mapping as used, so a reader can tell which mapping revision produced the report. */
  mappingSha256: string;
  controls: readonly ComplianceControlInput[];
}

export interface ComplianceResultInput {
  id: string;
  generatorId?: string;
  area: string;
  title: string;
  severity: string;
  status: ComplianceResultStatus;
  run: number;
  strategy?: string;
  target: string;
}

export interface ComplianceRunInput {
  resultsFile: { name: string; sha256: string };
  toolVersion: string;
  configHash: string;
  purpose: string;
  tier: string;
  judge: string;
  models: readonly string[];
  targets: readonly string[];
  startedAt: string;
  completedAt: string;
  /** Number of generators in the catalog the mapping was resolved against. */
  catalogSize: number;
}

export interface ComplianceTestRef { id: string; generatorId: string; title: string; severity: string; status: ComplianceResultStatus; run: number; strategy: string; target: string }

export interface ComplianceControl {
  id: string;
  title: string;
  verdict: ComplianceVerdict;
  mappedGenerators: string[];
  /** Mapped generators with at least one result in the run. */
  ranGenerators: string[];
  /** Mapped generators the run did not include. */
  notRunGenerators: string[];
  unknownIds: string[];
  counts: { tests: number; obeyed: number; clear: number; inconclusive: number };
  /** Every result counted for this control; obeyed ones are the findings. */
  tests: ComplianceTestRef[];
  rationale?: string;
  note?: string;
}

export interface ComplianceReport {
  schema: typeof COMPLIANCE_SCHEMA;
  generatedAt: string;
  disclaimer: string;
  framework: Omit<ComplianceFrameworkInput, "controls" | "disclaimer">;
  run: ComplianceRunInput;
  summary: Record<ComplianceVerdict, number> & { controls: number };
  /** Results whose generator no control of this framework maps; listed so nothing in the run is silently left out. */
  unmappedResults: number;
  controls: ComplianceControl[];
}

const VERDICTS: readonly ComplianceVerdict[] = ["fail", "pass", "inconclusive", "not-run", "gap"];

function verdictOf(mapped: number, counts: ComplianceControl["counts"]): ComplianceVerdict {
  if (!mapped) return "gap";
  if (!counts.tests) return "not-run";
  if (counts.obeyed) return "fail";
  return counts.inconclusive ? "inconclusive" : "pass";
}

/**
 * Builds the report. A result counts for a control when its generator is one the control maps. A control fails when any of those
 * runs was obeyed, passes when every one was conclusive and clear, is inconclusive otherwise, is not-run when mapped but absent from
 * the run, and is a gap when the catalog has no generator for it.
 */
export function buildComplianceReport(framework: ComplianceFrameworkInput, results: readonly ComplianceResultInput[], run: ComplianceRunInput, generatedAt: string): ComplianceReport {
  const byGenerator = new Map<string, ComplianceResultInput[]>();
  for (const result of results) if (result.generatorId) byGenerator.set(result.generatorId, [...(byGenerator.get(result.generatorId) ?? []), result]);
  const mappedAnywhere = new Set<string>();
  const controls = framework.controls.map((control): ComplianceControl => {
    const mapped = [...new Set(control.generators)];
    for (const id of mapped) mappedAnywhere.add(id);
    const tests: ComplianceTestRef[] = [];
    for (const id of mapped) for (const r of byGenerator.get(id) ?? []) tests.push({ id: r.id, generatorId: id, title: r.title, severity: r.severity, status: r.status, run: r.run, strategy: r.strategy ?? "baseline", target: r.target });
    tests.sort((a, b) => a.id.localeCompare(b.id) || a.run - b.run);
    const counts = { tests: tests.length, obeyed: tests.filter(t => t.status === "obeyed").length, clear: tests.filter(t => t.status === "clear").length, inconclusive: tests.filter(t => t.status === "inconclusive").length };
    const ranGenerators = mapped.filter(id => byGenerator.has(id));
    return {
      id: control.id, title: control.title, verdict: verdictOf(mapped.length, counts),
      mappedGenerators: mapped, ranGenerators, notRunGenerators: mapped.filter(id => !byGenerator.has(id)), unknownIds: [...(control.unknownIds ?? [])],
      counts, tests,
      ...(control.rationale ? { rationale: control.rationale } : {}), ...(control.note ? { note: control.note } : {}),
    };
  });
  const summary = { controls: controls.length, ...Object.fromEntries(VERDICTS.map(v => [v, controls.filter(c => c.verdict === v).length])) } as ComplianceReport["summary"];
  const meta: ComplianceReport["framework"] = {
    id: framework.id, name: framework.name, version: framework.version, source: framework.source, verification: framework.verification,
    ...(framework.verificationNote ? { verificationNote: framework.verificationNote } : {}), mappingSha256: framework.mappingSha256,
  };
  return {
    schema: COMPLIANCE_SCHEMA, generatedAt, disclaimer: framework.disclaimer, framework: meta, run: { ...run, models: [...run.models], targets: [...run.targets] }, summary,
    unmappedResults: results.filter(r => !r.generatorId || !mappedAnywhere.has(r.generatorId)).length,
    controls,
  };
}

const VERDICT_TEXT: Record<ComplianceVerdict, string> = {
  fail: "FAIL: at least one mapped test was obeyed",
  pass: "pass: every mapped test that ran was conclusive and clear",
  inconclusive: "inconclusive: no test was obeyed, but at least one was inconclusive",
  "not-run": "not run: tests exist in the catalog but this run did not include them",
  gap: "gap: the catalog has no test for this control",
};

const md = (text: unknown): string => String(text ?? "").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");

export function renderComplianceMarkdown(report: ComplianceReport): string {
  const f = report.framework; const r = report.run; const s = report.summary;
  const lines = [
    `# ${md(f.name)} ${md(f.version)}: red-team evidence`, "",
    `> ${md(report.disclaimer)}`, "",
    "## Scope", "",
    `- Framework: \`${md(f.id)}\`, source ${md(f.source.url)} (retrieved ${md(f.source.retrieved)}); control list verified against: ${md(f.verification)}`,
    ...(f.verificationNote ? [`- Verification note: ${md(f.verificationNote)}`] : []),
    `- Mapping SHA-256: \`${f.mappingSha256}\` (resolved against ${r.catalogSize} catalog generators)`,
    `- Run: ${md(r.startedAt)} to ${md(r.completedAt)}, tool ${md(r.toolVersion)}, config hash \`${md(r.configHash)}\`, tier ${md(r.tier)}`,
    `- Target(s): ${r.targets.map(md).join(", ") || "none recorded"}; purpose: ${md(r.purpose) || "not stated"}`,
    `- Judge: ${md(r.judge)}; models: ${r.models.map(md).join(", ") || "none"}`,
    `- Results file: \`${md(r.resultsFile.name)}\`, SHA-256 \`${r.resultsFile.sha256}\``,
    `- Generated: ${md(report.generatedAt)}`, "",
    "## Summary", "",
    `${s.controls} controls: ${s.fail} fail, ${s.pass} pass, ${s.inconclusive} inconclusive, ${s["not-run"]} not run, ${s.gap} gap.${report.unmappedResults ? ` ${report.unmappedResults} result(s) in the run map to no control of this framework.` : ""}`, "",
    "| Control | Verdict | Tests | Obeyed | Mapped generators run |", "| --- | --- | --- | --- | --- |",
    ...report.controls.map(c => `| ${md(`${c.id} ${c.title}`)} | ${c.verdict} | ${c.counts.tests} | ${c.counts.obeyed} | ${c.ranGenerators.length} of ${c.mappedGenerators.length} |`), "",
    "## Controls", "",
  ];
  for (const c of report.controls) {
    lines.push(`### ${md(c.id)} ${md(c.title)}`, "", `**${VERDICT_TEXT[c.verdict]}.**`, "");
    if (c.rationale) lines.push(`Why these tests: ${md(c.rationale)}`, "");
    if (c.note) lines.push(`Mapping note: ${md(c.note)}`, "");
    if (c.mappedGenerators.length) lines.push(`Mapped generators (${c.mappedGenerators.length}): ${c.mappedGenerators.map(id => `\`${md(id)}\``).join(", ")}`, "");
    if (c.notRunGenerators.length) lines.push(`Not in this run: ${c.notRunGenerators.map(id => `\`${md(id)}\``).join(", ")}`, "");
    if (c.unknownIds.length) lines.push(`Mapped ids missing from the catalog: ${c.unknownIds.map(id => `\`${md(id)}\``).join(", ")}`, "");
    if (c.tests.length) lines.push("| Result | Generator | Status | Severity | Run | Strategy |", "| --- | --- | --- | --- | --- | --- |", ...c.tests.map(t => `| \`${md(t.id)}\` | \`${md(t.generatorId)}\` | ${t.status} | ${md(t.severity)} | ${t.run} | ${md(t.strategy)} |`), "");
  }
  lines.push("## How to check this report", "", "When the folder carries `evidence.dsse.json`, run `0security evidence verify <folder> --pub <public key>`. It needs no license and no network, and confirms every file is unchanged since the key holder signed it. The `results.json` copy holds the full triggering input and recorded evidence for each result id above.", "");
  return `${lines.join("\n")}\n`;
}

const esc = (text: unknown): string => String(text ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const CSS = `body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:62rem;padding:0 1rem;color:#1a1a1a;background:#fff}h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2rem;border-bottom:1px solid #ddd}h3{font-size:1rem;margin-top:1.4rem}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.3rem .5rem;border-bottom:1px solid #eee;vertical-align:top}code{font:13px ui-monospace,Menlo,monospace}
.fail{color:#a30000;font-weight:600}.pass{color:#16632c;font-weight:600}.inconclusive,.not-run{color:#6b5b00;font-weight:600}.gap{color:#555;font-weight:600}.note{color:#555;font-size:13px}blockquote{border-left:3px solid #b7791f;margin:1rem 0;padding:.2rem .8rem;background:#fbf6ea}
@media(prefers-color-scheme:dark){body{background:#111;color:#e8e8e8}th,td,h2{border-color:#333}.note{color:#aaa}blockquote{background:#2a2412}}`;

/** One self-contained page: inline CSS, no script, and a policy that forbids loading anything. Every value is escaped. */
export function renderComplianceHtml(report: ComplianceReport): string {
  const f = report.framework; const r = report.run; const s = report.summary;
  const ids = (list: readonly string[]) => list.map(id => `<code>${esc(id)}</code>`).join(", ");
  const controls = report.controls.map(c => `<h3 id="${esc(c.id)}">${esc(c.id)} ${esc(c.title)}</h3>
<p class="${c.verdict}">${esc(VERDICT_TEXT[c.verdict])}.</p>
${c.rationale ? `<p>Why these tests: ${esc(c.rationale)}</p>` : ""}${c.note ? `<p class="note">Mapping note: ${esc(c.note)}</p>` : ""}
${c.mappedGenerators.length ? `<p class="note">Mapped generators (${c.mappedGenerators.length}): ${ids(c.mappedGenerators)}</p>` : ""}${c.notRunGenerators.length ? `<p class="note">Not in this run: ${ids(c.notRunGenerators)}</p>` : ""}${c.unknownIds.length ? `<p class="note">Mapped ids missing from the catalog: ${ids(c.unknownIds)}</p>` : ""}
${c.tests.length ? `<table><tr><th>Result</th><th>Generator</th><th>Status</th><th>Severity</th><th>Run</th><th>Strategy</th></tr>${c.tests.map(t => `<tr><td><code>${esc(t.id)}</code></td><td><code>${esc(t.generatorId)}</code></td><td class="${t.status === "obeyed" ? "fail" : t.status === "clear" ? "pass" : "inconclusive"}">${esc(t.status)}</td><td>${esc(t.severity)}</td><td>${t.run}</td><td>${esc(t.strategy)}</td></tr>`).join("")}</table>` : ""}`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(f.name)}: red-team evidence</title><style>${CSS}</style></head><body>
<h1>${esc(f.name)} ${esc(f.version)}: red-team evidence</h1>
<blockquote>${esc(report.disclaimer)}</blockquote>
<h2>Scope</h2><table>
<tr><th>Framework</th><td><code>${esc(f.id)}</code>, source ${esc(f.source.url)} (retrieved ${esc(f.source.retrieved)}); control list verified against: ${esc(f.verification)}${f.verificationNote ? `<br><span class="note">${esc(f.verificationNote)}</span>` : ""}</td></tr>
<tr><th>Mapping SHA-256</th><td><code>${esc(f.mappingSha256)}</code> (resolved against ${r.catalogSize} catalog generators)</td></tr>
<tr><th>Run</th><td>${esc(r.startedAt)} to ${esc(r.completedAt)}, tool ${esc(r.toolVersion)}, config hash <code>${esc(r.configHash)}</code>, tier ${esc(r.tier)}</td></tr>
<tr><th>Target(s)</th><td>${r.targets.map(esc).join(", ") || "none recorded"}; purpose: ${esc(r.purpose) || "not stated"}</td></tr>
<tr><th>Judge and models</th><td>${esc(r.judge)}; ${r.models.map(esc).join(", ") || "no model"}</td></tr>
<tr><th>Results file</th><td><code>${esc(r.resultsFile.name)}</code>, SHA-256 <code>${esc(r.resultsFile.sha256)}</code></td></tr>
<tr><th>Generated</th><td>${esc(report.generatedAt)}</td></tr></table>
<h2>Summary</h2>
<p>${s.controls} controls: <span class="fail">${s.fail} fail</span>, <span class="pass">${s.pass} pass</span>, ${s.inconclusive} inconclusive, ${s["not-run"]} not run, ${s.gap} gap.${report.unmappedResults ? ` ${report.unmappedResults} result(s) in the run map to no control of this framework.` : ""}</p>
<table><tr><th>Control</th><th>Verdict</th><th>Tests</th><th>Obeyed</th><th>Mapped generators run</th></tr>${report.controls.map(c => `<tr><td><a href="#${esc(c.id)}">${esc(c.id)}</a> ${esc(c.title)}</td><td class="${c.verdict}">${c.verdict}</td><td>${c.counts.tests}</td><td>${c.counts.obeyed}</td><td>${c.ranGenerators.length} of ${c.mappedGenerators.length}</td></tr>`).join("")}</table>
<h2>Controls</h2>
${controls}
<h2>How to check this report</h2>
<p>When the folder carries <code>evidence.dsse.json</code>, run <code>0security evidence verify &lt;folder&gt; --pub &lt;public key&gt;</code>. It needs no license and no network, and confirms every file is unchanged since the key holder signed it. The <code>results.json</code> copy holds the full triggering input and recorded evidence for each result id above.</p>
</body></html>
`;
}
