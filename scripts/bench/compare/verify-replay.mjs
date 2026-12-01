#!/usr/bin/env node
// Replay a second-look pass over findings a model scan already produced, without scanning again.
//   node scripts/bench/compare/verify-replay.mjs --result <zero-model result.json> --dataset hard --unit java-ledger [--cli <dist/index.js>] [--budget 6] [--dry-run]
// The findings of the result are written as SARIF, imported into a fresh HOME, and `0 verify` re-judges each one with its
// own fresh thread on a staged copy of the fixture (no answer key in it). Then the result is rescored under three drop
// policies with the committed scorer: drop nothing (the baseline), drop findings called false-positive, and drop
// false-positive plus uncertain ones. The key is read only through the scorer. Output: one JSON file next to --out.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultCli, isMain, isolatedEnv, repoRoot, run } from "../lib.mjs";
import { HARD, hardAnswer, stageHard } from "./datasets.mjs";
import { f1 } from "./hillclimb.mjs";
import { scoreKeyed } from "./score.mjs";

const LEVEL = { critical: "error", high: "error", medium: "warning", low: "note", info: "note" };

export function toSarif(findings) {
  return { version: "2.1.0", $schema: "https://json.schemastore.org/sarif-2.1.0.json", runs: [{ tool: { driver: { name: "replay", rules: [] } }, results: findings.map((f, i) => (f.location?.path ? {
    ruleId: `replay-${i}`, level: LEVEL[f.severity] ?? "warning",
    message: { text: `${f.title} [ref ${i}]\n${f.description ?? ""}`.slice(0, 2000) },
    locations: [{ physicalLocation: { artifactLocation: { uri: f.location.path }, region: { startLine: f.location.startLine ?? 1, endLine: f.location.endLine ?? f.location.startLine ?? 1 } } }],
  } : undefined)).filter(Boolean) }] };
}

/** Which findings a policy keeps. `verdicts` maps the finding index to { verdict, confidence }; a finding with no verdict is kept. */
export const POLICIES = {
  "keep all": () => true,
  "drop false-positive": (v) => v?.verdict !== "false-positive",
  "drop false-positive and uncertain": (v) => v === undefined || v.verdict === "true-positive" || v.verdict === "duplicate",
};

export function rescore(answer, findings, verdicts) {
  const out = {};
  for (const [name, keep] of Object.entries(POLICIES)) {
    const kept = findings.filter((_, i) => keep(verdicts.get(i)));
    const s = scoreKeyed(answer, kept);
    out[name] = { kept: kept.length, found: s.found, recall: s.recall, precisionStrict: s.precisionStrict, f1: f1(s.recall, s.precisionStrict ?? 0), decoyHits: s.decoyHits, cleanHits: s.cleanHits };
  }
  return out;
}

if (isMain(import.meta.url)) {
  const a = process.argv.slice(2);
  const arg = (n, d) => (a.includes(n) ? a[a.indexOf(n) + 1] : d);
  const result = JSON.parse(readFileSync(resolve(arg("--result")), "utf8"));
  const unit = arg("--unit", result.unit.replace(/-r\d+$/, ""));
  const fixture = HARD.find((f) => f.name === unit);
  if (!fixture) throw new Error(`unknown hard fixture ${unit}`);
  const cli = resolve(arg("--cli", defaultCli));
  const budget = arg("--budget", "6");
  const work = mkdtempSync(join(tmpdir(), "0-replay-"));
  const { folder } = stageHard(fixture);
  const sarifFile = join(work, "findings.sarif");
  writeFileSync(sarifFile, JSON.stringify(toSarif(result.findings)));
  const env = isolatedEnv(join(work, "home"));
  env.ZERO_CODEX_AUTH_JSON_PATH = process.env.ZERO_CODEX_AUTH_JSON_PATH ?? join(homedir(), ".codex", "auth.json");
  env.ZERO_SELECTED_PROVIDER = "chatgpt-codex"; env.ZERO_MODEL = "gpt-6-luna";
  if (process.env.ZERO_FOXGUARD_PATH) env.ZERO_FOXGUARD_PATH = process.env.ZERO_FOXGUARD_PATH;
  const imp = run(process.execPath, [cli, "findings", "import", sarifFile, "--root", folder, "--format", "json"], { env, cwd: repoRoot });
  if (imp.status !== 0) { console.error("import failed", imp.stderr.slice(-400)); process.exit(1); }
  const args = [cli, "findings", "verify", "--folder", folder, "--budget", budget, "--per-finding", "0.6", "--concurrency", "3", "--no-variants", "--format", "json", ...(a.includes("--dry-run") ? ["--dry-run"] : [])];
  const started = Date.now();
  const ver = run(process.execPath, args, { env, cwd: repoRoot, timeoutSeconds: 3000 });
  let report; try { report = JSON.parse(ver.stdout); } catch { console.error("verify gave no JSON", ver.status, ver.stderr.slice(-400)); process.exit(1); }
  const verdicts = new Map();
  for (const item of report.items ?? []) {
    const m = /\[ref (\d+)\]/.exec(item.title ?? "");
    if (m && item.verdict) verdicts.set(Number(m[1]), { verdict: item.verdict, confidence: item.confidence, control: Boolean(item.control) });
  }
  const answer = hardAnswer(fixture);
  const outcome = {
    source: arg("--result"), unit, verifyReportCounts: report.counts, verified: report.verified, failed: report.failed, costUsd: report.costUsd, tokens: report.tokens ?? null,
    seconds: (Date.now() - started) / 1000, verdictCounts: [...verdicts.values()].reduce((c, v) => ({ ...c, [v.verdict]: (c[v.verdict] ?? 0) + 1 }), {}),
    policies: rescore(answer, result.findings, verdicts),
    verdicts: result.findings.map((f, i) => ({ i, title: f.title.slice(0, 80), verdict: verdicts.get(i)?.verdict ?? null, confidence: verdicts.get(i)?.confidence ?? null })),
  };
  const out = arg("--out");
  if (out) { mkdirSync(resolve(out, ".."), { recursive: true }); writeFileSync(resolve(out), `${JSON.stringify(outcome, null, 2)}\n`); }
  console.log(JSON.stringify({ ...outcome, verdicts: undefined }, null, 1));
}
