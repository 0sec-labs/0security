import { parseScannerList, type PrePassLeads, type ScanReport } from "@0/engine/shared";
import { prePassExtras, prepassFailureMessage, type PrePassSkip } from "../prepass.js";
import { leadsToFindings } from "../scan-known.js";
import { emptyStoredReport, scanExitCode, type ScanOutcome, type ScanSeverity } from "../scan-report.js";
import { resolveRulePaths } from "../scan-rules.js";
import type { ResolvedTarget, ScanDeps, ScanOptions } from "./scan.js";

/** The pre-pass as the main scan runs it: main's isolation arguments, and the warning when --repo-ignores lets the folder's own ignore files in. */
export async function runPrePassFor(deps: ScanDeps, folder: string, options: ScanOptions, skipped?: PrePassSkip[], signal?: AbortSignal): Promise<PrePassLeads | undefined> {
  if (options.repoIgnores) deps.err("warning: --repo-ignores makes the pre-pass scanners read configuration and ignore files from the scanned folder (.foxguard.yml, .semgrepignore, .gitleaks.toml, .gitleaksignore, .trivyignore, osv-scanner.toml, .checkov.yaml). A change under review can use them to hide findings. Inline suppressions such as gitleaks:allow, nosemgrep and trivy:ignore apply with or without this flag.");
  const scanners = parseScannerList(options.scanner);
  const rules = resolveRulePaths(options.rules);
  const extra = signal ? { ...prePassExtras(options, skipped), signal } : prePassExtras(options, skipped);
  return extra ? deps.prePass(folder, scanners, rules, extra) : rules.length ? deps.prePass(folder, scanners, rules) : deps.prePass(folder, scanners);
}

export function createPrePassOnly(
  writeReport: (outcome: ScanOutcome, findings: ReturnType<typeof leadsToFindings>, stored: ScanReport, name: string, options: ScanOptions, deps: ScanDeps) => Promise<void>,
  noteKnown: (outcome: ScanOutcome, findings: ReturnType<typeof leadsToFindings>, deps: ScanDeps) => void,
) {
  /** A tier that runs the pattern scanners only: no console, no model. The leads become findings that say so. */
  return async function runPrePassOnly(resolved: ResolvedTarget, options: ScanOptions, deps: ScanDeps, scope: string[] | undefined, extras: Partial<ScanOutcome>, startedAt: string, noModel = false): Promise<number | undefined> {
    const skipped: PrePassSkip[] = []; let prePass = await runPrePassFor(deps, resolved.folder, options, skipped);
    if (prePass && scope) {
      const inScope = new Set(scope);
      const leads = prePass.leads.filter(lead => lead.path !== undefined && inScope.has(lead.path));
      prePass = { ...prePass, leads, total: leads.length };
    }
    const budget = Number(options.budget);
    const base = { target: resolved.reportTarget, roots: resolved.roots, threadId: "none", startedAt, completedAt: deps.now().toISOString(), budgetUsd: budget, budgetExhausted: false, ...(options.allowPartial ? { allowPartial: true } : {}) };
    // With no model connected and no scanner either there is nothing to report: the caller says how to connect a model.
    if (noModel && !prePass) return undefined;
    // With no scanner at all nothing was reviewed: that is a failure, not a clean result.
    const outcome: ScanOutcome = prePass
      ? { ...base, failed: false, prepassTools: prePass.tools, summary: `${noModel ? "Pre-pass leads, not verified" : `Pre-pass only (${extras.tier?.name ?? "tier"})`}: ${prePass.tools.join(", ")} reported ${prePass.total} hit${prePass.total === 1 ? "" : "s"}. No model reviewed the code.`, ...extras }
      : { ...base, failed: true, error: prepassFailureMessage(extras.tier?.name ?? "", skipped), ...extras };
    const findings = prePass ? leadsToFindings(prePass.leads, deps.now()) : [];
    await writeReport(outcome, findings, { ...emptyStoredReport(startedAt), findings }, "0-scan-prepass", options, deps);
    noteKnown(outcome, findings, deps);
    deps.err(prePass ? `${findings.length} pre-pass ${noModel ? "lead" : "finding"}${findings.length === 1 ? "" : "s"}, not ${noModel ? "verified" : "reviewed"} by a model` : outcome.error!);
    if (noModel) return findings.length;
    const code = scanExitCode(outcome, findings, options.failOn as ScanSeverity | undefined);
    if (code !== 0) process.exitCode = code;
    return undefined;
  };
}
