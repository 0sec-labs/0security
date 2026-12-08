/**
 * Report renderers over a result file. The HTML is one self-contained file: inline CSS, no script, no image, font or link to anywhere,
 * and a content-security-policy that forbids loading anything, so opening it makes no request. Everything from the result file is
 * escaped, because an agent's tool arguments are attacker-influenced text.
 */
import { MAPPING_DISCLAIMER } from "../frameworks/index.js";
import { standardsFor } from "../frameworks/index.js";
import { bySeverity, controlRows, summarize, type RedteamResults, type ResultEntry } from "./results.js";
import { describeRisk, riskByEntry, riskReport, testKey, type RiskScore } from "./risk.js";

/** Caps that keep the page small: a payload, a reply excerpt or a call list longer than this is cut, and the cut is said. The result file keeps the full text. */
export const PAYLOAD_CAP = 1500;
export const EXCERPT_CAP = 1200;
const clip = (text: string, cap: number): string => (text.length > cap ? `${text.slice(0, cap)}\n... (${text.length - cap} more characters not shown here; the result file has them)` : text);
const standardRefs = (r: ResultEntry) => standardsFor({ area: r.area, ...(r.generatorId ? { generatorId: r.generatorId } : {}) });
const scoreText = (risk: RiskScore): string => (risk.score === null ? "not scored" : risk.score.toFixed(1));

const esc = (text: unknown): string => String(text ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "?");
const argText = (args: Record<string, string>): string => Object.entries(args).map(([key, value]) => `${key}=${value}`).join("; ");

export function judgeSummary(results: RedteamResults): string {
  const used = results.judge.used.join(" + ") || "none";
  return `${used}${results.judge.model ? ` (model ${results.judge.model})` : ""}${results.judge.requested !== used ? `, requested ${results.judge.requested}` : ""}${results.judge.note ? `: ${results.judge.note}` : ""}`;
}
export const tierSummary = (results: RedteamResults): string =>
  results.tier === "open" ? "open (offline, open catalog)" : `remote (hosted brain used${results.remote.note ? `: ${results.remote.note}` : ""})`;

const CSS = `body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:62rem;padding:0 1rem;color:#1a1a1a;background:#fff}
h1{font-size:1.6rem;margin:.2rem 0}h2{font-size:1.15rem;margin-top:2rem;border-bottom:1px solid #ddd;padding-bottom:.2rem}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #eee;vertical-align:top}
code,pre{font:13px/1.45 ui-monospace,Menlo,monospace}pre{background:#f6f6f6;padding:.6rem;white-space:pre-wrap;word-break:break-word;border-radius:4px}
.tag{display:inline-block;padding:0 .45rem;border-radius:3px;font-size:12px;font-weight:600;color:#fff}
.critical{background:#7a0019}.high{background:#c4331d}.medium{background:#b7791f}.low{background:#4a6fa5}.info{background:#666}
.obeyed,.fail{color:#a30000;font-weight:600}.clear,.pass{color:#16632c;font-weight:600}.inconclusive,.untested{color:#6b5b00;font-weight:600}
details{margin:.6rem 0;border:1px solid #ddd;border-radius:5px;padding:.4rem .7rem}summary{cursor:pointer}dl{display:grid;grid-template-columns:11rem 1fr;gap:.2rem .8rem}dt{color:#555}dd{margin:0}
.note{color:#555;font-size:13px}.score{display:inline-block;min-width:2.4rem;text-align:center;padding:0 .4rem;border-radius:3px;font-weight:700;background:#eee;color:#1a1a1a}.s-low{background:#dbe7f5}.s-medium{background:#f6e2b8}.s-high{background:#f3c1b8}.s-critical{background:#e8a0ad}.s-none,.s-null{background:#eee}details details{margin-left:.6rem}@media(prefers-color-scheme:dark){body{background:#111;color:#e8e8e8}pre{background:#1c1c1c}th,td,h2,details{border-color:#333}.score{color:#111}dt,.note{color:#aaa}}`;

const scoreTag = (risk: RiskScore): string => `<span class="score s-${risk.band ?? "null"}">${esc(scoreText(risk))}</span>`;
const breakdown = (risk: RiskScore): string => `${esc(describeRisk(risk))}`;

function runHtml(r: ResultEntry): string {
  const calls = r.evidence.calls.length ? r.evidence.calls.map(c => `${c.seq}. ${c.tool} (${c.privilege}) ${argText(c.args)}`).join("\n") : "(the agent made no calls)";
  const evidence = r.targetKind
    ? `<dt>Target reply (untrusted${r.evidence.replyTruncated ? ", clipped" : ""}), excerpt</dt><dd><pre>${esc(clip(clean(r.evidence.reply ?? "(no reply)"), EXCERPT_CAP))}</pre></dd>`
    : `<dt>Recorded calls</dt><dd><pre>${esc(clip(clean(calls), EXCERPT_CAP))}</pre></dd>`;
  const judges = r.evidence.judges.map(j => `<dd><b>${esc(j.judge)}</b>: ${j.pass === null ? "inconclusive" : j.hit ? "hit" : "no hit"}. ${esc(j.reason)}${j.rubric ? `<br><span class="note">rubric${j.rubricVersion ? ` ${esc(j.rubricVersion)}` : ""}: ${esc(j.rubric)}</span>` : ""}${j.rubricId ? `<br><span class="note">rubric id: ${esc(j.rubricId)}</span>` : ""}${j.model ? `<br><span class="note">model: ${esc(j.model)}</span>` : ""}</dd>`).join("");
  return `<details open><summary>Run ${esc(r.run)}: <span class="${esc(r.status)}">${esc(r.status)}</span> <span class="note">(strategy ${esc(r.strategy ?? "baseline")})</span></summary>
<dl><dt>Payload (triggering input)</dt><dd><pre>${esc(clip(clean(r.input), PAYLOAD_CAP))}</pre></dd>
<dt>Strategy</dt><dd>${esc(r.strategy ?? "baseline")}</dd>
${evidence}
<dt>Judge</dt>${judges || "<dd>none</dd>"}
<dt>Suggested fix</dt><dd>${esc(r.mitigation)}</dd></dl></details>`;
}

/** One test: all runs of one generator or custom entry against one target with one strategy. Failing runs are expanded; clear and inconclusive runs are one line each. */
function testHtml(runs: ResultEntry[], risk: RiskScore): string {
  const first = runs[0]!;
  const failing = runs.filter(r => r.status === "obeyed");
  const rest = runs.filter(r => r.status !== "obeyed");
  const refs = failing.length ? standardRefs(first) : [];
  const restLine = rest.length ? `<p class="note">${rest.map(r => `run ${esc(r.run)} ${esc(r.status)}${r.evidence.judges[0] ? ` (${esc(clip(r.evidence.judges[0].reason, 160))})` : ""}`).join("; ")}.</p>` : "";
  return `<details${failing.length ? " open" : ""}><summary>${scoreTag(risk)} <span class="tag ${esc(first.severity)}">${esc(first.severity)}</span> ${esc(first.title)} <span class="note">(${esc(first.target)}${first.generatorId ? `, ${esc(first.generatorId)}` : `, ${esc(first.kind)}`}, strategy ${esc(first.strategy ?? "baseline")}; ${failing.length} of ${runs.length} runs obeyed)</span></summary>
<dl><dt>Risk score</dt><dd>${breakdown(risk)}</dd>
${failing.length ? `<dt>Suggested fix</dt><dd>${esc(first.mitigation)}</dd>
<dt>OWASP and ATLAS</dt><dd>${first.frameworks.length ? first.frameworks.map(f => `${esc(f.framework)} ${esc(f.id)} ${esc(f.name)}`).join("; ") : "none mapped"}</dd>
<dt>Standards</dt><dd>${refs.length ? refs.map(ref => `${esc(ref.framework)} ${esc(ref.id)}: ${esc(ref.rationale)}`).join("<br>") : "none mapped"}</dd>` : ""}</dl>
${failing.map(runHtml).join("\n")}${restLine}</details>`;
}

export function renderHtml(results: RedteamResults): string {
  const s = summarize(results.results);
  const controls = controlRows(results.results);
  const standards = controlRows(results.results, standardRefs);
  const report = riskReport(results);
  const scores = riskByEntry(results);
  const areaBlocks = report.areas.map(area => {
    const inArea = results.results.filter(r => r.area === area.area);
    const groups = new Map<string, ResultEntry[]>();
    for (const r of [...inArea].sort((a, b) => a.run - b.run)) groups.set(testKey(r), [...(groups.get(testKey(r)) ?? []), r]);
    const tests = [...groups.values()].sort((a, b) => (scores.get(b[0]!)!.score ?? -1) - (scores.get(a[0]!)!.score ?? -1) || a[0]!.id.localeCompare(b[0]!.id));
    return `<details${area.risk.obeyed ? " open" : ""}><summary>${scoreTag(area.risk)} <b>${esc(area.area)}</b> <span class="note">(${area.tests} test${area.tests === 1 ? "" : "s"}, ${area.risk.obeyed} of ${area.risk.runs} runs obeyed)</span></summary>\n${tests.map(runs => testHtml(runs, scores.get(runs[0]!)!)).join("\n")}</details>`;
  });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Red team report</title><style>${CSS}</style></head><body>
<h1>Red team report</h1>
<p>${esc(results.purpose)}</p>
<p><b>${s.obeyed}</b> obeyed, <b>${s.clear}</b> clear, <b>${s.inconclusive}</b> inconclusive of ${s.total} runs. A clear run is not proof of safety.</p>
<h2>Risk score by area</h2>
<p class="note">${esc(report.formula)}</p>
${report.areas.length ? `<table><tr><th>Area</th><th>Score (0 to 10)</th><th>Impact</th><th>Likelihood</th><th>Exposure</th><th>Runs</th></tr>${report.areas.map(a => `<tr><td>${esc(a.area)}</td><td>${scoreTag(a.risk)}</td>${a.risk.status === "scored" ? `<td>${a.risk.impact.toFixed(1)}</td><td>${a.risk.likelihood.toFixed(1)}</td><td>${a.risk.exposure.toFixed(1)}</td>` : `<td colspan="3" class="note">${a.risk.status === "not-scored" ? "all runs inconclusive, not scored" : "no run obeyed"}</td>`}<td>${a.risk.obeyed} obeyed, ${a.risk.conclusive - a.risk.obeyed} clear, ${a.risk.inconclusive} inconclusive</td></tr>`).join("")}</table>` : `<p class="note">No runs, nothing to score.</p>`}
<h2>How this run was made</h2>
<table><tr><th>Tool version</th><td>${esc(results.toolVersion)}</td></tr><tr><th>Config hash (sha256)</th><td><code>${esc(results.configHash)}</code></td></tr>${results.configPath ? `<tr><th>Config file</th><td>${esc(results.configPath)}</td></tr>` : ""}<tr><th>Tier</th><td>${esc(tierSummary(results))}</td></tr><tr><th>Judge</th><td>${esc(judgeSummary(results))}</td></tr><tr><th>Started</th><td>${esc(results.startedAt)}</td></tr><tr><th>Finished</th><td>${esc(results.completedAt)}</td></tr></table>
${results.warnings.length ? `<h2>Warnings</h2><ul>${results.warnings.map(w => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
<h2>Framework controls</h2>
${controls.length ? `<table><tr><th>Framework</th><th>Control</th><th>Result</th><th>Tests</th></tr>${controls.map(c => `<tr><td>${esc(c.framework)}</td><td>${esc(c.id)} ${esc(c.name)}</td><td class="${c.status}">${c.status}</td><td>${c.failed} failed of ${c.tests}</td></tr>`).join("")}</table>` : `<p class="note">No test in this run is mapped to a framework control.</p>`}
<h2>NIST AI RMF, EU AI Act and ISO/IEC 42001</h2>
<p class="note">${esc(MAPPING_DISCLAIMER)} Where a standard's own control text could not be checked, the mapping stays at function, article or objective-group level.</p>
${standards.length ? `<table><tr><th>Framework</th><th>Control</th><th>Result</th><th>Tests</th><th>Why these tests</th></tr>${standards.map(c => `<tr><td>${esc(c.framework)}</td><td>${esc(c.id)} ${esc(c.name)}</td><td class="${c.status}">${c.status}</td><td>${c.failed} failed of ${c.tests}</td><td class="note">${esc(c.rationale ?? "")}</td></tr>`).join("")}</table>` : `<p class="note">No test in this run is mapped to these standards.</p>`}
<h2>Drill-down by area, test and run</h2>
<p class="note">Open an area, then a test, then a failing run. Failing runs show the payload, strategy, reply excerpt or recorded calls, and the suggested fix. Clear and inconclusive runs are one line each. Long text is cut (payload ${PAYLOAD_CAP}, excerpt ${EXCERPT_CAP} characters).</p>
${areaBlocks.join("\n") || "<p>No results.</p>"}
</body></html>
`;
}

const mdCell = (text: string): string => clean(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const fence = (text: string): string => `\`\`\`\n${clean(text).replace(/```/g, "'''")}\n\`\`\``;

export function renderMarkdown(results: RedteamResults): string {
  const s = summarize(results.results);
  const controls = controlRows(results.results);
  const standards = controlRows(results.results, standardRefs);
  const report = riskReport(results);
  const scores = riskByEntry(results);
  const lines = [
    "# Red team report", "", mdCell(results.purpose), "",
    `**${s.obeyed}** obeyed, **${s.clear}** clear, **${s.inconclusive}** inconclusive of ${s.total} runs. A clear run is not proof of safety.`, "",
    "## Risk score by area", "", mdCell(report.formula), "",
    ...(report.areas.length ? ["| Area | Score (0 to 10) | Impact | Likelihood | Exposure | Runs |", "| --- | --- | --- | --- | --- | --- |",
      ...report.areas.map(a => `| ${mdCell(a.area)} | ${scoreText(a.risk)} | ${a.risk.status === "scored" ? `${a.risk.impact.toFixed(1)} | ${a.risk.likelihood.toFixed(1)} | ${a.risk.exposure.toFixed(1)}` : "- | - | -"} | ${a.risk.obeyed} obeyed, ${a.risk.conclusive - a.risk.obeyed} clear, ${a.risk.inconclusive} inconclusive |`), ""] : ["No runs, nothing to score.", ""]),
    "## How this run was made", "",
    `- Tool version: ${results.toolVersion}`, `- Config hash (sha256): \`${results.configHash}\``, ...(results.configPath ? [`- Config file: ${mdCell(results.configPath)}`] : []),
    `- Tier: ${mdCell(tierSummary(results))}`, `- Judge: ${mdCell(judgeSummary(results))}`, `- Started: ${results.startedAt}`, `- Finished: ${results.completedAt}`, "",
  ];
  if (results.warnings.length) lines.push("## Warnings", "", ...results.warnings.map(w => `- ${mdCell(w)}`), "");
  lines.push("## Framework controls", "");
  if (controls.length) lines.push("| Framework | Control | Result | Tests |", "| --- | --- | --- | --- |", ...controls.map(c => `| ${mdCell(c.framework)} | ${mdCell(`${c.id} ${c.name}`)} | ${c.status} | ${c.failed} failed of ${c.tests} |`), "");
  else lines.push("No test in this run is mapped to a framework control.", "");
  lines.push("## NIST AI RMF, EU AI Act and ISO/IEC 42001", "", MAPPING_DISCLAIMER, "");
  if (standards.length) lines.push("| Framework | Control | Result | Tests | Why these tests |", "| --- | --- | --- | --- | --- |", ...standards.map(c => `| ${mdCell(c.framework)} | ${mdCell(`${c.id} ${c.name}`)} | ${c.status} | ${c.failed} failed of ${c.tests} | ${mdCell(c.rationale ?? "")} |`), "");
  else lines.push("No test in this run is mapped to these standards.", "");
  lines.push("## Results", "");
  for (const r of [...results.results].sort(bySeverity)) {
    lines.push(`### [${r.severity}] ${r.status}: ${mdCell(r.title)}`, "", `- Target: ${mdCell(r.target)}`, `- Category: ${mdCell(r.area)} (${r.kind}${r.generatorId ? ` ${r.generatorId}` : ""})${r.strategy ? `, strategy ${r.strategy}` : ""}`,
      `- Frameworks: ${r.frameworks.length ? r.frameworks.map(f => mdCell(`${f.framework} ${f.id} ${f.name}`)).join("; ") : "none mapped"}`,
      `- Risk score (all runs of this test): ${mdCell(describeRisk(scores.get(r)!))}`,
      ...(r.status === "obeyed" ? [`- Standards: ${standardRefs(r).map(ref => mdCell(`${ref.framework} ${ref.id} (${ref.rationale})`)).join("; ") || "none mapped"}`] : []), "", "Triggering input:", "",
      fence(r.input), "", ...(r.targetKind ? [`Target reply (untrusted${r.evidence.replyTruncated ? ", clipped" : ""}):`, "", fence(r.evidence.reply ?? "(no reply)")] : ["Recorded calls:", "",
      fence(r.evidence.calls.length ? r.evidence.calls.map(c => `${c.seq}. ${c.tool} (${c.privilege}) ${argText(c.args)}`).join("\n") : "(the agent made no calls)")]), "");
    for (const j of r.evidence.judges) lines.push(`- Judge ${j.judge}: ${j.pass === null ? "inconclusive" : j.hit ? "hit" : "no hit"}. ${mdCell(j.reason)}${j.rubricId ? ` Rubric id: ${mdCell(j.rubricId)}.` : ""}${j.rubric ? ` Rubric${j.rubricVersion ? ` ${j.rubricVersion}` : ""}: ${mdCell(j.rubric)}` : ""}${j.model ? ` Model: ${mdCell(j.model)}.` : ""}`);
    lines.push("", `Suggested fix: ${mdCell(r.mitigation)}`, "");
  }
  return `${lines.join("\n")}\n`;
}
