import { randomUUID } from "node:crypto";
import type { PrePassLeads, ScanReport } from "@0/engine/shared";
import { osecDB } from "@0/engine/storage";
import { consoleExecutionProfile } from "../console-execution.js";
import { tagCustomFindings } from "../scan-rules.js";
import { matcherFlags } from "../inventory-options.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { trapInterrupts } from "../scan-interrupt.js";
import { boundedPolicySchema } from "../scan-bounded-policy.js";
import { boundedSteeringContext } from "../scan-bounded-context.js";
import { readWorkbenchPrDiff, readWorkbenchSource } from "../workbench-pinned-source.js";
import { scopedPrepassLeads } from "../scan-pinned-prepass.js";
import { pinPrDiff } from "../scan-pinned-pr-diff.js";
import { pinScanSource } from "../scan-pinned-source.js";
import { emptyStoredReport, mergePasses, toScanReport, type ScanOutcome } from "../scan-report.js";
import { reviewScopeFiles } from "../scan-review.js";
import type { Steering } from "../scan-steering.js";
import { scanTimeout } from "../scan-timeout.js";
import type { ResolvedTarget, ScanDeps, ScanOptions } from "./scan.js";

interface PiSourceReview {
  review?: { outcome: ScanOutcome; merged: ReturnType<typeof mergePasses>; report: ScanReport };
  prePass?: { result: PrePassLeads | undefined };
  interruptExitCode?: number;
}

/** Attempt the bounded route before creating a console thread. A paid attempt always returns a report. */
export async function tryPiSourceReview(input: {
  options: ScanOptions; deps: Pick<ScanDeps, "runPiSourceScan" | "now">; resolved: ResolvedTarget;
  model?: string; budget: number; startedAt: string; extras: Partial<ScanOutcome>;
  scope?: string[]; steering: Steering; eligible: boolean; workbenchEligible?: boolean; runPrePass: () => Promise<PrePassLeads | undefined>;
}): Promise<PiSourceReview> {
  const { options, deps, resolved, model, budget, startedAt, extras, scope, steering } = input;
  const prReview = options.skill === "pr-diff-review";
  const isPolicyReview = options.skill === "policy-check" && steering.policies.length > 0;
  const policies = isPolicyReview ? boundedPolicySchema.safeParse(steering.policies).data : undefined;
  if (!deps.runPiSourceScan || !(options.skill === "scan" || options.skill === "review" || (prReview && options.diff) || policies)
    || options.engineUrl || options.engineTokenEnv || options.computer || options.computersConfig
    || options.resume || options.rescan || options.force || options.serveLedger
    || options.rerunRefused || options.fallbackModel || options.triage || options.triageBudget !== undefined
    || options.centralGuard || options.known?.length || (steering.policies.length && !policies)
    || options.coverageRounds !== undefined || options.retries !== undefined
    || consoleExecutionProfile() !== "local") return {};

  if (!input.eligible && !input.workbenchEligible) return {};
  try { assertLocalEngineAvailable(options.dbPath); } catch { return {}; }
  const files = reviewScopeFiles(resolved.folder, scope, matcherFlags(options));
  if (options.onlyFiles && scope?.length !== files.length) return {};
  const source = (input.eligible ? await pinScanSource(resolved.folder, files, options.diff, { changedPaths: scope }) : undefined)
    ?? (input.workbenchEligible ? readWorkbenchSource(resolved.folder, files, options.diff) : undefined);
  if (!source) return {};
  const prDiff = prReview ? await pinPrDiff(resolved.folder, source) ?? readWorkbenchPrDiff(resolved.folder, source, options.diff!) : undefined;
  if (prReview && !prDiff) return {};
  const prePass = options.prepass === "off" ? undefined : { result: await input.runPrePass() };

  const context = boundedSteeringContext(steering.context);
  const leads = prePass?.result ? scopedPrepassLeads(source, prePass.result) : undefined;
  const controller = new AbortController();
  const interrupt = trapInterrupts(undefined, () => controller.abort());
  let result: Awaited<ReturnType<NonNullable<ScanDeps["runPiSourceScan"]>>>;
  let dispatched = false;
  let interruptExitCode: number | undefined;
  try {
    result = await deps.runPiSourceScan({
      source, ...(options.reasoning ? { reasoning: options.reasoning } : {}), ...(prDiff ? { prDiff } : {}), ...(context.length ? { context } : {}), policies, ...(leads ? { leads } : {}), model, budget, ...(options.provider ? { provider: options.provider } : {}),
      beforeDispatch: ceiling => {
        if (controller.signal.aborted || dispatched || !Number.isFinite(ceiling) || ceiling < 0 || ceiling > budget) return false;
        dispatched = true;
        return true;
      },
      signal: controller.signal, timeoutMs: scanTimeout({ timeout: options.timeout, batches: 1 }).seconds * 1000,
    });
  } catch (error) {
    if (!dispatched) throw error;
  } finally {
    interruptExitCode = interrupt.exitCode();
    interrupt.dispose();
  }
  const stopped = interruptExitCode !== undefined;
  if (!result && dispatched) result = { findings: [], reviewed: [], costUnknown: true, error: "Pi source review did not return a usage receipt." };
  if (!result && stopped) result = { findings: [], reviewed: [], costUsd: 0, tokens: 0, error: "Committed-source review cancelled before dispatch." };
  if (!result) return { prePass };

  const threadId = randomUUID();
  const findings = stopped ? [] : tagCustomFindings(result.findings, prePass?.result?.leads.filter(lead => lead.ruleSource === "custom"));
  const reviewed = stopped ? [] : result.reviewed;
  const merged = mergePasses([findings], resolved.roots, { dedupe: options.dedupe !== false });
  const completedAt = deps.now().toISOString();
  const unopened = source.files.map(file => file.path).filter(path => !reviewed.includes(path));
  const receipt = { runner: "pi" as const, head: source.head, ...(source.base ? { base: source.base } : {}), files: source.files.length, reviewed: reviewed.length, ...(prePass?.result ? { prepass: { tools: prePass.result.tools, leads: leads?.length ?? 0 } } : {}), ...(!stopped && result.policyVerdicts ? { policyVerdicts: result.policyVerdicts } : {}), ...(context.length ? { contextFiles: context.map(file => file.name) } : {}) };
  const cost = result.costUnknown ? undefined : result.costUsd;
  const measured = result.inputTokens !== undefined && result.outputTokens !== undefined;
  const complete = !stopped && !result.error && reviewed.length === files.length;
  const outcome: ScanOutcome = {
    ...extras, target: resolved.reportTarget, roots: resolved.roots, threadId, startedAt, completedAt, budgetUsd: budget,
    ...(prePass?.result ? { prepassTools: prePass.result.tools } : {}),
    sourceReview: receipt, failed: Boolean(result.error && !result.timedOut && !result.budgetExhausted && !stopped), budgetExhausted: result.budgetExhausted === true,
    ...(result.error ? { error: result.error } : {}), ...(cost !== undefined ? { costUsd: cost } : {}),
    usage: {
      costUsd: cost ?? 0, costComplete: cost !== undefined,
      inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0, tokensComplete: measured,
      model: result.model ?? model ?? options.model ?? "provider default", spentUsd: cost ?? null,
      threads: { total: 1, unmeasured: cost === undefined ? 1 : 0 },
      batches: { total: 1, reviewed: complete ? 1 : 0 },
    },
    ...(result.tokens !== undefined ? { tokens: result.tokens } : {}), ...(stopped ? { interrupted: true } : {}),
    ...(result.timedOut ? { timedOut: true } : {}), ...(options.allowPartial ? { allowPartial: true } : {}),
    summary: prDiff && !result.error && !stopped
      ? `${findings.length === 0 ? "No security findings" : "Security review complete"} for head ${source.head} against base ${source.base}.`
      : `Pi reported reviewing ${reviewed.length} of ${source.files.length} committed source files.`,
    fileCoverage: { inScope: source.files.length, opened: reviewed.length, unopened, unopenedCount: unopened.length, rounds: { allowed: 0, used: 0 } },
  };
  const report = toScanReport(outcome, { ...emptyStoredReport(startedAt), findings: merged });
  const db = new osecDB(options.dbPath);
  try {
    db.transaction(() => {
      db.createScan({ target: outcome.target, depth: "default", format: "json", runtime: "api" }, threadId);
      for (const finding of findings) db.saveFinding(threadId, finding);
      db.completeScan(threadId, { source: "pi-committed-review", folder: resolved.roots.at(-1) ?? resolved.folder, customFindingIds: findings.filter(finding => finding.ruleSource === "custom").map(finding => finding.id), originalReport: { ...report, findings: [] } });
    });
  } finally { db.close(); }
  return { review: { outcome, merged, report }, prePass, interruptExitCode };
}
