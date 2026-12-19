import { escapeXml } from "../report/tabular.js";
import type { EvalResults } from "./report.js";

// Only caller-supplied constant field names become markup. Never serialize a config,
// local paths, or arbitrary keys from an imported result as XML attributes.
function attrs<T extends object>(source: T, fields: readonly (keyof T)[]): string {
  return fields.map(key => {
    const value = source[key];
    return value == null ? "" : ` ${String(key)}="${escapeXml(String(value))}"`;
  }).join("");
}

/** Detailed evaluation exchange format. Ordinary .xml files remain JUnit. */
export function renderEvalXml(results: EvalResults): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<evaluation version="1"${attrs(results, ["schema", "toolVersion", "configHash", "startedAt", "completedAt", "minPass", "repeat", "stopped", "exitCode"])}>`,
  ];
  for (const target of results.targets) {
    lines.push(`  <target${attrs(target, ["target", "kind", "total", "pass", "fail", "inconclusive", "passRate", "verdict", "flaky"])}/>`);
  }
  for (const group of results.metrics?.groups ?? []) {
    lines.push(`  <metrics${attrs(group, ["target", "prompt"])}>`);
    for (const [name, stats] of Object.entries(group.named)) {
      lines.push(`    <metric name="${escapeXml(name)}"${attrs(stats, ["count", "pass", "fail", "inconclusive", "sum", "mean", "passRate"])}/>`);
    }
    for (const [name, value] of Object.entries(group.derived)) {
      lines.push(`    <derived${attrs({ name, value }, ["name", "value"])}/>`);
    }
    lines.push("  </metrics>");
  }
  for (const cell of results.cells) {
    lines.push(`  <cell${attrs(cell, ["target", "prompt", "promptVersion", "case", "status", "score", "latencyMs", "durationMs", "retries", "cached", "recorded", "costUsd", "costSource", "finishReason", "replyTruncated", "transformed", "error"])}>`);
    lines.push(`    <input>${escapeXml(cell.input)}</input>`);
    if (cell.reply !== undefined) lines.push(`    <reply>${escapeXml(cell.reply)}</reply>`);
    if (cell.note !== undefined) lines.push(`    <note>${escapeXml(cell.note)}</note>`);
    if (cell.usage) lines.push(`    <usage${attrs(cell.usage, ["prompt", "completion", "total", "estimated"])}/>`);
    for (const check of cell.assertions) {
      lines.push(`    <assertion${attrs(check, ["type", "status", "metric", "weight", "score"])}>${escapeXml(check.detail)}</assertion>`);
    }
    for (const attempt of cell.attempts ?? []) {
      lines.push(`    <attempt${attrs(attempt, ["status", "score", "latencyMs", "costUsd", "cached"])}>`);
      if (attempt.reply !== undefined) lines.push(`      <reply>${escapeXml(attempt.reply)}</reply>`);
      if (attempt.reason !== undefined) lines.push(`      <reason>${escapeXml(attempt.reason)}</reason>`);
      lines.push("    </attempt>");
    }
    lines.push("  </cell>");
  }
  return [...lines, "</evaluation>", ""].join("\n");
}
