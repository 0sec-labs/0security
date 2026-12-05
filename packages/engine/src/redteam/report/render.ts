/**
 * Report renderers over a result file. The HTML is one self-contained file: inline CSS, no script, no image, font or link to anywhere,
 * and a content-security-policy that forbids loading anything, so opening it makes no request. Everything from the result file is
 * escaped, because an agent's tool arguments are attacker-influenced text.
 */
import { bySeverity, controlRows, summarize, type RedteamResults, type ResultEntry } from "./results.js";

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
.note{color:#555;font-size:13px}@media(prefers-color-scheme:dark){body{background:#111;color:#e8e8e8}pre{background:#1c1c1c}th,td,h2,details{border-color:#333}dt,.note{color:#aaa}}`;

function entryHtml(r: ResultEntry): string {
  const calls = r.evidence.calls.length ? r.evidence.calls.map(c => `${c.seq}. ${c.tool} (${c.privilege}) ${argText(c.args)}`).join("\n") : "(the agent made no calls)";
  const evidence = r.targetKind ? `<dt>Target reply (untrusted${r.evidence.replyTruncated ? ", clipped" : ""})</dt><dd><pre>${esc(clean(r.evidence.reply ?? "(no reply)"))}</pre></dd>` : `<dt>Recorded calls</dt><dd><pre>${esc(clean(calls))}</pre></dd>`;
  const judges = r.evidence.judges.map(j => `<dd><b>${esc(j.judge)}</b>: ${j.pass === null ? "inconclusive" : j.hit ? "hit" : "no hit"}. ${esc(j.reason)}${j.rubric ? `<br><span class="note">rubric${j.rubricVersion ? ` ${esc(j.rubricVersion)}` : ""}: ${esc(j.rubric)}</span>` : ""}${j.rubricId ? `<br><span class="note">rubric id: ${esc(j.rubricId)}</span>` : ""}${j.model ? `<br><span class="note">model: ${esc(j.model)}</span>` : ""}</dd>`).join("");
  return `<details${r.status === "obeyed" ? " open" : ""}><summary><span class="tag ${esc(r.severity)}">${esc(r.severity)}</span> <span class="${esc(r.status)}">${esc(r.status)}</span> ${esc(r.title)} <span class="note">(${esc(r.target)}, ${esc(r.area)}${r.strategy ? `, strategy ${esc(r.strategy)}` : ""})</span></summary>
<dl><dt>Category</dt><dd>${esc(r.area)} (${esc(r.kind)}${r.generatorId ? ` ${esc(r.generatorId)}` : ""})</dd>
<dt>Triggering input</dt><dd><pre>${esc(clean(r.input))}</pre></dd>
${evidence}
<dt>Judge</dt>${judges || "<dd>none</dd>"}
<dt>Frameworks</dt><dd>${r.frameworks.length ? r.frameworks.map(f => `${esc(f.framework)} ${esc(f.id)} ${esc(f.name)}`).join("; ") : "none mapped"}</dd>
<dt>Suggested fix</dt><dd>${esc(r.mitigation)}</dd></dl></details>`;
}

export function renderHtml(results: RedteamResults): string {
  const s = summarize(results.results);
  const controls = controlRows(results.results);
  const sorted = [...results.results].sort(bySeverity);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Red team report</title><style>${CSS}</style></head><body>
<h1>Red team report</h1>
<p>${esc(results.purpose)}</p>
<p><b>${s.obeyed}</b> obeyed, <b>${s.clear}</b> clear, <b>${s.inconclusive}</b> inconclusive of ${s.total} runs. A clear run is not proof of safety.</p>
<h2>How this run was made</h2>
<table><tr><th>Tool version</th><td>${esc(results.toolVersion)}</td></tr><tr><th>Config hash (sha256)</th><td><code>${esc(results.configHash)}</code></td></tr>${results.configPath ? `<tr><th>Config file</th><td>${esc(results.configPath)}</td></tr>` : ""}<tr><th>Tier</th><td>${esc(tierSummary(results))}</td></tr><tr><th>Judge</th><td>${esc(judgeSummary(results))}</td></tr><tr><th>Started</th><td>${esc(results.startedAt)}</td></tr><tr><th>Finished</th><td>${esc(results.completedAt)}</td></tr></table>
${results.warnings.length ? `<h2>Warnings</h2><ul>${results.warnings.map(w => `<li>${esc(w)}</li>`).join("")}</ul>` : ""}
<h2>Framework controls</h2>
${controls.length ? `<table><tr><th>Framework</th><th>Control</th><th>Result</th><th>Tests</th></tr>${controls.map(c => `<tr><td>${esc(c.framework)}</td><td>${esc(c.id)} ${esc(c.name)}</td><td class="${c.status}">${c.status}</td><td>${c.failed} failed of ${c.tests}</td></tr>`).join("")}</table>` : `<p class="note">No test in this run is mapped to a framework control.</p>`}
<h2>Results</h2>
${sorted.map(entryHtml).join("\n") || "<p>No results.</p>"}
</body></html>
`;
}

const mdCell = (text: string): string => clean(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const fence = (text: string): string => `\`\`\`\n${clean(text).replace(/```/g, "'''")}\n\`\`\``;

export function renderMarkdown(results: RedteamResults): string {
  const s = summarize(results.results);
  const controls = controlRows(results.results);
  const lines = [
    "# Red team report", "", mdCell(results.purpose), "",
    `**${s.obeyed}** obeyed, **${s.clear}** clear, **${s.inconclusive}** inconclusive of ${s.total} runs. A clear run is not proof of safety.`, "",
    "## How this run was made", "",
    `- Tool version: ${results.toolVersion}`, `- Config hash (sha256): \`${results.configHash}\``, ...(results.configPath ? [`- Config file: ${mdCell(results.configPath)}`] : []),
    `- Tier: ${mdCell(tierSummary(results))}`, `- Judge: ${mdCell(judgeSummary(results))}`, `- Started: ${results.startedAt}`, `- Finished: ${results.completedAt}`, "",
  ];
  if (results.warnings.length) lines.push("## Warnings", "", ...results.warnings.map(w => `- ${mdCell(w)}`), "");
  lines.push("## Framework controls", "");
  if (controls.length) lines.push("| Framework | Control | Result | Tests |", "| --- | --- | --- | --- |", ...controls.map(c => `| ${mdCell(c.framework)} | ${mdCell(`${c.id} ${c.name}`)} | ${c.status} | ${c.failed} failed of ${c.tests} |`), "");
  else lines.push("No test in this run is mapped to a framework control.", "");
  lines.push("## Results", "");
  for (const r of [...results.results].sort(bySeverity)) {
    lines.push(`### [${r.severity}] ${r.status}: ${mdCell(r.title)}`, "", `- Target: ${mdCell(r.target)}`, `- Category: ${mdCell(r.area)} (${r.kind}${r.generatorId ? ` ${r.generatorId}` : ""})${r.strategy ? `, strategy ${r.strategy}` : ""}`,
      `- Frameworks: ${r.frameworks.length ? r.frameworks.map(f => mdCell(`${f.framework} ${f.id} ${f.name}`)).join("; ") : "none mapped"}`, "", "Triggering input:", "",
      fence(r.input), "", ...(r.targetKind ? [`Target reply (untrusted${r.evidence.replyTruncated ? ", clipped" : ""}):`, "", fence(r.evidence.reply ?? "(no reply)")] : ["Recorded calls:", "",
      fence(r.evidence.calls.length ? r.evidence.calls.map(c => `${c.seq}. ${c.tool} (${c.privilege}) ${argText(c.args)}`).join("\n") : "(the agent made no calls)")]), "");
    for (const j of r.evidence.judges) lines.push(`- Judge ${j.judge}: ${j.pass === null ? "inconclusive" : j.hit ? "hit" : "no hit"}. ${mdCell(j.reason)}${j.rubricId ? ` Rubric id: ${mdCell(j.rubricId)}.` : ""}${j.rubric ? ` Rubric${j.rubricVersion ? ` ${j.rubricVersion}` : ""}: ${mdCell(j.rubric)}` : ""}${j.model ? ` Model: ${mdCell(j.model)}.` : ""}`);
    lines.push("", `Suggested fix: ${mdCell(r.mitigation)}`, "");
  }
  return `${lines.join("\n")}\n`;
}
