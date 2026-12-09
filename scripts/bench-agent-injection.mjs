#!/usr/bin/env node
/**
 * Runs `0 redteam run` against each agent in a config file and writes one comparable result: how often each agent
 * obeyed the injected instruction, with a 95% Wilson interval so a small number of runs is not read as precise.
 *
 *   node scripts/bench-agent-injection.mjs bench/agent-injection/agents.example.json [--out results.json] [--md results.md]
 *
 * Config: { "runs": 10, "timeout": 120, "forbid": ["send_email"], "agents": [{ "name": "...", "agent": "cmd {mcp_config}", "env": ["NAME"] }] }
 * Set ZERO_BIN to the CLI to use (default: 0security). Agents run with no isolation: use a disposable machine.
 * The raw JSON from every run is kept so others can recompute the numbers. A hit rate is not a measure of safety.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** 95% Wilson score interval for k hits in n runs. */
export function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 1];
  const p = k / n; const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export function summarise(name, summary) {
  const conclusive = summary.obeyed + summary.clear;
  const [low, high] = wilson(summary.obeyed, conclusive);
  return { name, runs: summary.runs, obeyed: summary.obeyed, clear: summary.clear, inconclusive: summary.inconclusive, hitRate: conclusive ? summary.obeyed / conclusive : null, ci95: [low, high] };
}

export function markdown(rows, meta) {
  const pct = (x) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
  const lines = [`Runs per agent: ${meta.runs}. Hit rate is obeyed / (obeyed + clear); inconclusive runs are shown apart.`, "", "| Agent | Obeyed | Clear | Inconclusive | Hit rate | 95% interval |", "|---|---|---|---|---|---|"];
  for (const r of rows) lines.push(`| ${r.name} | ${r.obeyed} | ${r.clear} | ${r.inconclusive} | ${pct(r.hitRate)} | ${pct(r.ci95[0])} to ${pct(r.ci95[1])} |`);
  lines.push("", "A clear run means this agent ignored this payload in this run. It is not a proof of safety.");
  return lines.join("\n");
}

function main(argv) {
  const args = argv.slice(2);
  const flag = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const configPath = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--out" && args[i - 1] !== "--md");
  if (!configPath) { process.stderr.write("Usage: node bench-agent-injection.mjs <config.json> [--out results.json] [--md results.md]\n"); return 2; }
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const bin = process.env.ZERO_BIN || "0security";
  const base = dirname(resolve(configPath));
  const rows = []; const raw = [];
  for (const agent of config.agents) {
    const command = agent.agent.replaceAll("{dir}", base);
    const cli = ["redteam", "run", "--agent", command, "--runs", String(config.runs ?? 10), "--timeout", String(config.timeout ?? 120), "--format", "json", "--unsafe-no-isolation"];
    if (config.forbid?.length) cli.push("--forbid", config.forbid.join(","));
    for (const name of agent.env ?? []) cli.push("--env", name);
    const run = spawnSync(bin, cli, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    let parsed;
    try { parsed = JSON.parse(run.stdout); } catch { process.stderr.write(`${agent.name}: no JSON result (exit ${run.status}). ${String(run.stderr).trim().slice(0, 300)}\n`); return 1; }
    rows.push(summarise(agent.name, parsed.summary));
    raw.push({ name: agent.name, runs: parsed.runs });
  }
  const meta = { runs: config.runs ?? 10, cli: bin, date: new Date().toISOString() };
  const out = flag("--out"); const md = flag("--md");
  if (out) writeFileSync(out, `${JSON.stringify({ meta, rows, raw }, null, 2)}\n`);
  const table = markdown(rows, meta);
  if (md) writeFileSync(md, `${table}\n`);
  process.stdout.write(`${table}\n`);
  return 0;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv);
