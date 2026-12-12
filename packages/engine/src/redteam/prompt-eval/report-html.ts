/**
 * Self-contained HTML report for a prompt eval: one file, inline CSS, no script, and a content-security-policy that forbids loading
 * anything, so opening it makes no request. It shows the pass matrix (prompt x case by target), scores, latency, retries and cache
 * hits, the pass rate and flaky flag of repeated cells, and every cell that did not pass with the reason. Replies and reasons are untrusted text from targets and judges, so every
 * value is escaped and control characters are replaced.
 */
import type { EvalCell } from "./run.js";
import { flakyLines, METRIC_HEADER, metricRows, repeatMark, type EvalResults } from "./report.js";

const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"'`]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" })[ch]!);
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "?");
const clip = (text: string, max: number): string => { const t = clean(text); return t.length > max ? `${t.slice(0, max)}...` : t; };
const pct = (rate: number | null): string => (rate === null ? "n/a" : `${Math.round(rate * 100)}%`);
const ms = (value: number | undefined): string => (value === undefined ? "-" : `${Math.round(value)} ms`);
const REASON_CAP = 400;
const REPLY_CAP = 600;

const CSS = `body{font:15px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:72rem;padding:0 1rem;color:#1a1a1a;background:#fff}
h1{font-size:1.6rem;margin:.2rem 0}h2{font-size:1.15rem;margin-top:2rem;border-bottom:1px solid #ddd;padding-bottom:.2rem}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #eee;vertical-align:top}
code,pre{font:13px/1.45 ui-monospace,Menlo,monospace}pre{background:#f6f6f6;padding:.6rem;white-space:pre-wrap;word-break:break-word;border-radius:4px}
.note{color:#555;font-size:13px}.pass{color:#0a6b2c;font-weight:600}.fail{color:#b00020;font-weight:600}.inconclusive{color:#8a5a00;font-weight:600}
.flaky{color:#8a5a00;font-style:italic}details{border:1px solid #e3e3e3;border-radius:4px;margin:.4rem 0;padding:.3rem .6rem}summary{cursor:pointer}`;

const mark = (cell: EvalCell | undefined): string => (cell ? `<span class="${cell.status}">${cell.status === "pass" ? "pass" : cell.status === "fail" ? "FAIL" : "inconclusive"}</span>${cell.score !== undefined ? ` <span class="note">${cell.score.toFixed(2)}</span>` : ""}${cell.repeat ? ` <span class="${cell.repeat.flaky ? "flaky" : "note"}">${esc(repeatMark(cell))}</span>` : ""}` : "-");

function reason(cell: EvalCell): string {
  return cell.note ?? cell.assertions.filter(a => a.status !== "pass").map(a => `${a.type}: ${a.detail}`).join("; ");
}

/** The report as one HTML document. */
export function renderEvalHtml(results: EvalResults): string {
  const names = results.targets.map(t => t.target);
  const keys: string[] = [];
  const byKey = new Map<string, Map<string, EvalCell>>();
  for (const cell of results.cells) {
    const key = `${cell.prompt}\u0000${cell.case}`;
    if (!byKey.has(key)) { byKey.set(key, new Map()); keys.push(key); }
    byKey.get(key)!.set(cell.target, cell);
  }
  const bad = results.cells.filter(c => c.status !== "pass");
  const detail = (cell: EvalCell): string => `<details${cell.status === "fail" ? " open" : ""}><summary><span class="${cell.status}">${esc(cell.status)}</span> ${esc(cell.target)} / ${esc(cell.prompt)} / ${esc(cell.case)} <span class="note">(${cell.repeat ? `${esc(repeatMark(cell))} attempts passed, ` : ""}${esc(ms(cell.latencyMs))}${cell.retries ? `, ${cell.retries} retr${cell.retries === 1 ? "y" : "ies"}` : ""}${cell.cached ? ", cached" : ""})</span></summary>
<p>${esc(clip(reason(cell) || "no reason recorded", REASON_CAP))}</p>${cell.reply !== undefined ? `<pre>${esc(clip(cell.reply, REPLY_CAP))}</pre>` : `<p class="note">The target gave no reply.</p>`}${cell.attempts ? `<ol class="note">${cell.attempts.map(a => `<li><span class="${a.status}">${esc(a.status)}</span>${a.score !== undefined ? ` ${a.score.toFixed(2)}` : ""}${a.reason ? `: ${esc(clip(a.reason, 200))}` : ""}</li>`).join("")}</ol>` : ""}</details>`;
  const exit = results.exitCode === 0 ? "every target passed at or above the threshold" : results.exitCode === 1 ? "a target is below the threshold" : "inconclusive; an inconclusive cell is never counted as a pass";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Prompt eval report</title><style>${CSS}</style></head><body>
<h1>Prompt eval report</h1>
<p>Threshold ${esc(pct(results.minPass))} of cells must pass. Exit ${results.exitCode}: ${esc(exit)}.${results.stopped ? " The run was stopped early; results are incomplete." : ""}</p>
<h2>Targets</h2>
${results.repeat ? `<p class="note">Each cell ran ${results.repeat} times; a cell passes only when every attempt passed.</p>` : ""}
<table><tr><th>Target</th><th>Kind</th><th>Passed</th><th>Failed</th><th>Inconclusive</th>${results.repeat ? "<th>Flaky</th>" : ""}<th>Pass rate</th><th>Result</th></tr>${results.targets.map(t => `<tr><td>${esc(t.target)}</td><td>${esc(t.kind)}</td><td>${t.pass}/${t.total}</td><td>${t.fail}</td><td>${t.inconclusive}</td>${results.repeat ? `<td>${t.flaky ?? 0}</td>` : ""}<td>${esc(pct(t.passRate))}</td><td class="${t.verdict === "pass" ? "pass" : t.verdict === "below-threshold" ? "fail" : "inconclusive"}">${esc(t.verdict)}</td></tr>`).join("")}</table>
<h2>Pass matrix</h2>
<p class="note">One row per prompt and case, one column per target. A score appears when the case has a threshold.</p>
${keys.length ? `<table><tr><th>Prompt</th><th>Case</th>${names.map(n => `<th>${esc(n)}</th>`).join("")}</tr>${keys.map(key => { const [prompt, evalCase] = key.split("\u0000"); return `<tr><td>${esc(prompt)}</td><td>${esc(evalCase)}</td>${names.map(n => `<td>${mark(byKey.get(key)!.get(n))}</td>`).join("")}</tr>`; }).join("")}</table>` : `<p class="note">No cells ran.</p>`}
${results.metrics ? `<h2>Metrics</h2>
<p class="note">Named metrics come from <code>metric:</code> on assertions: the mean is the average score of the conclusive results (1 for a pass, 0 for a fail, or the check's score). Derived metrics are computed from them; n/a means there was nothing to compute from.</p>
${metricRows(results.metrics).length ? `<table><tr>${METRIC_HEADER.map(h => `<th>${esc(h[0]!.toUpperCase() + h.slice(1))}</th>`).join("")}</tr>${metricRows(results.metrics).map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</table>` : `<p class="note">No metric results.</p>`}
${results.metrics.derived.length ? `<ul>${results.metrics.derived.map(d => `<li><code>${esc(d.name)} = ${esc(clip(d.formula, 500))}</code></li>`).join("")}</ul>` : ""}` : ""}
${results.repeat ? `<h2>Flaky cells</h2>
${flakyLines(results).length ? `<ul>${flakyLines(results).map(f => `<li>${esc(clip(f, 400))}</li>`).join("")}</ul>` : `<p class="note">No cell both passed and failed across its attempts.</p>`}
` : ""}${results.suggestedPrompts?.length ? `<h2>Suggested prompts</h2>
<p class="note">Written by your generation model for this run; copy a better one into <code>evals.prompts</code>.</p>
<table><tr><th>Prompt</th><th>From</th><th>Template</th></tr>${results.suggestedPrompts.map(p => `<tr><td>${esc(p.id)}</td><td>${esc(p.from)}</td><td><pre>${esc(clip(p.template, 4000))}</pre></td></tr>`).join("")}</table>
` : ""}<h2>Latency, retries and cache</h2>
${results.cells.length ? `<table><tr><th>Target</th><th>Prompt</th><th>Case</th><th>Latency</th><th>Retries</th><th>Cached</th></tr>${results.cells.map(c => `<tr><td>${esc(c.target)}</td><td>${esc(c.prompt)}</td><td>${esc(c.case)}</td><td>${esc(ms(c.latencyMs))}</td><td>${c.retries ?? 0}</td><td>${c.cached ? "yes" : "no"}</td></tr>`).join("")}</table>` : `<p class="note">No cells ran.</p>`}
<h2>Not passed</h2>
${bad.length ? bad.map(detail).join("\n") : `<p class="note">Every cell passed.</p>`}
${results.warnings.length ? `<h2>Warnings</h2><ul>${results.warnings.map(w => `<li>${esc(clip(w, 300))}</li>`).join("")}</ul>` : ""}
<h2>How this run was made</h2>
<table><tr><th>Tool version</th><td>${esc(results.toolVersion)}</td></tr><tr><th>Config hash (sha256)</th><td><code>${esc(results.configHash)}</code></td></tr><tr><th>Config file</th><td>${esc(results.configPath)}</td></tr><tr><th>Started</th><td>${esc(results.startedAt)}</td></tr><tr><th>Finished</th><td>${esc(results.completedAt)}</td></tr></table>
</body></html>
`;
}
