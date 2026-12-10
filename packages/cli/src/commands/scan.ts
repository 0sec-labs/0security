/**
 * `0 scan <target>`: a thread that follows the `scan` skill, then its findings as a report.
 *
 * No scan logic lives here. The command resolves the target to a folder, starts a thread with
 * the skill and a budget, waits, and prints what the thread recorded
 * (docs/design/scan-as-a-thread.md). The thread shows up in `0 threads` like any other.
 */
import { renderMarkdownForTerminal } from "../terminal-markdown.js";
import { analyticsPipeline } from "@0/engine";
import { announceProvider, DEFAULT_SCAN_MODEL_HELP, defaultScanModel, scanModelField, scanModelLabel, scanProviderOf } from "./scan-provider-note.js";
export { DEFAULT_SCAN_MODEL, DEFAULT_SCAN_MODEL_HELP, defaultScanModel, scanModelField, scanModelLabel, scanProviderOf } from "./scan-provider-note.js";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { UNTRUSTED_GIT_BASE_CONFIG, buildInventory, detectFrameworks, type DetectedFramework, discoverAgentSkills, exportReport, getSkillById, isReportExportFormat, resolveAgentSkillName, untrustedGitConfig, type Batch } from "@0/engine";
import { CoverageLedger, coverageSentence, osecDB, resolveOsecDbPath, summarizeCoverage } from "@0/engine/storage";
import { consoleTransportOptions, openConsole, type ConsoleClient, type ConsoleTransportOptions } from "../console-client.js";
import { VERSION, homeStateDir, parseScannerList, scanPrompt, SCANNERS, type KnownItem, type PrePassLeads, type BatchPromptInfo, type ScanChildThread, type ScanFileCoverage, type ScanReport } from "@0/engine/shared";
import { prePassExtras, prepassFailureMessage, runPrePass, scannerVersion, type PrePassSkip } from "../prepass.js";
import { buildSheet, checkSheetFolder, commandLineOf, sheetRunOf, writeSheet } from "../evaluation-sheet.js";
import { runNucleiTarget, type NucleiTargetRun } from "../nuclei-target.js";
import { checkRulesScanners, resolveRulePaths } from "../scan-rules.js";
import { withDatabaseIntegrity } from "../scan-integrity.js";
import { applyScope, emptyStoredReport, markKnown, mergePasses, scanExitCode, scanJson, scanTotals, toScanReport, totalsLine, type ScanOutcome } from "../scan-report.js"; import { batchPolicy, batchPrepass, batchTally, usageOf } from "../scan-usage.js"; import { sarifOptions } from "../sarif-options.js";
import { followUpText, reviewDepth, reviewScopeFiles, riskyFunctionsByFile, ROUND_BUDGET_FLOOR_USD, ROUND_BUDGET_SHARE, ROUND_MIN_SECONDS, runHotspotFollowUp, shallowReviewWarning, toolCallText, unexpectedChanges, unopenedFiles } from "../scan-review.js";
import { AUTO_BATCH_CONCURRENCY, AUTO_CONCURRENCY_MIN_BATCHES, BATCH_CONCURRENCY_CEILING, batchConcurrency, coverageReport, coverageRounds, DEFAULT_COVERAGE_ROUNDS, DEFAULT_MAX_BATCH_CONCURRENCY, DEFAULT_RETRIES, fileCoverageOf, MAX_COVERAGE_ROUNDS, maxBatchConcurrency, MIN_BATCH_BUDGET_USD, runBatches, summarizeBatchRuns, type BatchOutcome } from "../scan-batches.js";
import { resolveScanWorkerMode, runBatchesOrServe, serveFlagWarnings, validateServeLedgerOptions } from "../scan-serve-ledger.js";
import { headlessConsoleArgs, saveBusinessContextLabels, saveScopeLabels, startHeadlessConsole, type ScopeLabelRow } from "../scan-local-deps.js";
import { scanCauseOfError, scanFailureCauseOf, scanOutcomeLabel, type ScanTelemetry } from "../scan-telemetry.js";
import { scanFailure } from "../scan-failure.js";
import { inPool, MAX_PARALLEL_PASSES } from "../scan-pool.js";
import { mergeRerun, neverOpenedCount, rerunUnopenedUnits, type UnopenedRerunSummary } from "../scan-unopened-rerun.js";
import { batchOutcomeFromPass, detectOutputRefusalFailure, mergeRefusedRerunOutcomes, refusalStatementTail, refusalFallbackProblem, rerunRefusedBatches, resolveRefusalFallback, type RefusedRerunSummary } from "../scan-refusal-fallback.js";
import { classifyFailure, type FailureCause, type ScanFailure } from "../scan-failure.js";
import { DEFAULT_BATCH_SIZE, keepsOneThread, moduleShardOf, ownersOfFile, planBatchedScan, unbatchedNote, type BatchedSetup } from "../scan-batched.js";
import { childLine, childrenOf, childTotals, summarizeChildren } from "../scan-children.js";
import { printCoverage, printPlan } from "./scan-planning-output.js";
import { parseMinCoverage, refuseBelowMinCoverage } from "../scan-coverage-gate.js";
import { withoutCredentials, wholeNumber } from "../scan-flags.js"; import { TRIAGE_FLAG_HELP, triageBudget, triageMin, validateTriageFlags, type TriageOptions } from "../scan-triage.js"; import { runTriageStage, UNBATCHED_TRIAGE_NOTICE } from "../scan-triage-stage.js";
import { interactiveScopeHint } from "../threat-interview-findings.js";
import { attachedResumeArgs, resumeCommand, resumeHint, runBatchTally, type ResumeHint } from "../scan-resume.js"; import { mergeScanFindings, rescanPlan, validateRescan } from "../scan-rescan.js"; import { unitEvidence, unitRecord } from "../scan-unit-results.js";
import { businessContextSteering } from "../business-context.js";
import { loadContextFor } from "../business-context-load.js";
import { applyBusinessContext } from "../scan-report.js";
import { loadSuppressions } from "../committed-suppressions-load.js";
import { loadScope, loadSteering, type Steering } from "../scan-steering.js";
import { applyTierSettings, loadTierMap, repoIdentifier, resolveTier, settingsSentence, tierSentence, type ResolvedTier } from "../scan-tiers.js";
import { knownIn, leadsToFindings, loadKnown, type KnownSet } from "../scan-known.js";
import { codexInstalled, modelUsable } from "../scan-no-model.js";
import { noModelAndNoConsole, runNoModel } from "./scan-no-model.js";
import { finishWithError, UsageError } from "./output.js";
import { applyPocImage } from "../executed-poc-image.js";
import { loadSettings } from "../state/settings.js";
import { appendRunMetric, type RunMetric } from "../run-metrics.js";
import { applyWorkflowDefaults } from "../workflow-defaults.js";
import { importSarif } from "../report-import.js";
import { assertLocalEngineAvailable } from "../local-engine.js";
import { runPiSourceScan } from "./scan-pi-source.js";
import type { PinnedScanSource, ReviewSource } from "../scan-pinned-source.js";
import { recoverAttachedBatchReceipts } from "./scan-pi-batch-recovery.js";
import { assertPinnedBatchDiffUnchanged, assertWorktreeBatchUnchanged, pinnedBatchRunner, pinnedBatchSettings, runWorktreeBatchPrepass, savedPinnedCoverage, selectPinnedBatchSource } from "./scan-pi-batch.js";
import { retainedScanSnapshot } from "../web/report-artifacts.js";
import { supportsAttachedPrDeletionBatches } from "./scan-pi-attached-batch.js";
import { captureEmptyMirroredPr, eligibleAttachedSourceReview, startAttachedSourcePass } from "./scan-remote-source.js";
import type { BatchExecutionSetup } from "./scan-remote-batch-run.js"; import { remoteWorkspacePath, scanRemoteWorkspace } from "./scan-remote-workspace.js"; import { emptyDiffScanOutcome, resumeStandalonePiReview, tryPiSourceReview } from "./scan-pi-flow.js";
import { waitForThread } from "./scan-wait.js";
import { scanTimeout, DEFAULT_TIMEOUT_SECONDS } from "../scan-timeout.js";
import { concurrencyText } from "../scan-eta.js";
import { exitMeaning, spendLine, withHeartbeat } from "../scan-progress.js";
import { checkMatchers, inventoryOptions, matcherFlags, scanScope } from "../inventory-options.js";
import { checkProposeMatchersFlags, PROPOSE_MATCHERS_OPTION, runProposeMatchers, type MatcherProposer } from "../proposed-matchers.js";
import { trapInterrupts, type Interrupt } from "../scan-interrupt.js";
import { interruptLine, stopStatusOf } from "../scan-stop.js";
export { waitForThread };
import { asJson, finishedThread, lastAssistantText, usageLine, type FinishedThread, type Json } from "./thread-output.js";

const exec = promisify(execFile);
const FORMATS = ["json", "md", "sarif", "html", "pdf"] as const;
const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
const DEFAULT_BUDGET_USD = 5;
/** The longest one batch may run. A batch that passes it is cancelled and stays pending; the scan goes on with the next one. */
export const DEFAULT_BATCH_TIMEOUT_SECONDS = 900;
const MAX_RETRIES = 5;
export { coverageRounds, DEFAULT_COVERAGE_ROUNDS } from "../scan-batches.js";
const MAX_PASSES = 5;
/** What `--policy` and `--org-policy` run. */
const POLICY_SKILL = "policy-check";
const BATCH_MODES = ["auto", "on", "off"];
const MAX_BATCH_SIZE = 50;
const GIT_TARGET =/^(git@|git:\/\/|ssh:\/\/git@)|\.git$|^https:\/\/(github|gitlab)\.com\//;

export { headlessConsoleArgs, withoutCredentials, type ScopeLabelRow };

export interface ScanDeps {
  runPiSourceScan?: typeof runPiSourceScan;
  open(options: ConsoleTransportOptions): Promise<ConsoleClient>;
  out(bytes: Uint8Array | string): void;
  /** True when the report goes to a person's terminal, so it is shown as readable text instead of raw markdown. */
  interactive?(): boolean;
  err(text: string): void;
  sleep(ms: number): Promise<void>;
  now(): Date;
  writeBytes(path: string, bytes: Uint8Array): void;
  /** The findings stored under a thread id, as the shared report type, from the engine the thread ran on. */
  loadReport(client: ConsoleClient, threadId: string, signal?: AbortSignal): Promise<ScanReport>;
  /** True when a model can be reached from this process (environment and saved connections only, no network). Optional: without it the scan always starts a console. */
  modelUsable?(options: { provider?: string | undefined; model?: string | undefined }): Promise<boolean>;
  /** True when the Codex CLI is installed, so `codex login` is a way in. Only asked when no model is connected. */
  codexInstalled?(): Promise<boolean>;
  /** Start a headless console for this scan; returns how to stop it. Used only when none is running. */
  startConsole(dbPath?: string): Promise<(() => void) & { failure?: () => string | undefined }>;
  /** What `git status` lists in the folder, or undefined when it is not a git work tree. A scan must leave it as it found it. */
  changedFiles(folder: string): Promise<Set<string> | undefined>;
  /** Run the chosen pattern scanners on the folder for leads, or undefined when none is installed or all fail. With `rules` (absolute paths, passed to scanners that take them) it throws when such a scanner is missing or cannot run them. */
  prePass(folder: string, scanners: string[], rules?: string[], options?: { repoIgnores?: boolean; timeoutSeconds?: number; skipped?: PrePassSkip[]; signal?: AbortSignal }): Promise<PrePassLeads | undefined>;
  /** The files that differ from a git ref (added, copied, modified, renamed), relative to the folder. Throws when the ref is not valid there. */
  diffFiles(folder: string, ref: string): Promise<string[]>;
  /** The full id a `--skill` name stands for, or the name itself when no installed skill has it. Throws a UsageError when several do. Optional: without it the name is used as given. */
  resolveSkill?(skill: string): string;
  /** Make a folder out of a git URL. Returns the folder and how to remove it. */
  clone(url: string): Promise<{ dir: string; dispose(): void }>;
  /** The coverage ledger in the findings database (default: the local control database, or --db-path). Used by batched scans. */
  openLedger?(dbPath?: string): CoverageLedger;
  /** The commit a folder is on, or undefined when it is not a git work tree. A resumed scan refuses a different one. */
  gitHead?(folder: string): Promise<string | undefined>;
  /** What a pre-pass scanner reports for `--version`; the evaluation sheet records it. */
  scannerVersion?(id: string): Promise<string | undefined>;
  /** The command line to record in the evaluation sheet; default: this process's arguments. */
  commandLine?(): string;
  /** `--target-url`: run Nuclei against the named target. Replaced in tests. */
  nucleiTarget?(options: Parameters<typeof runNucleiTarget>[0]): Promise<NucleiTargetRun>;
  /** Store a Nuclei result file in the findings database, so the findings sit in the same list as the rest. Throws when that cannot be done. */
  saveTargetFindings?(jsonl: string, dbPath?: string): { scanId: string; findings: number };
  /** Record one run in the metrics file (counts and ids only). Absent in tests, so they write nothing. */
  metrics?(record: Omit<RunMetric, "version" | "ci">): void;
  /** Store the declared-scope labels on the findings in the local findings databases. Absent in tests, so they write nothing. */
  saveScope?(labels: ScopeLabelRow[], dbPath?: string): void;
  saveBusinessContext?(labels: Array<{ id: string; context: NonNullable<import("@0/engine/shared").Finding["businessContext"]> }>, dbPath?: string): void;
  /** The hint line for the end of a scan (findings in classes with no declared scope), or undefined. Prints only on a terminal. */
  scopeHint?(findings: ReadonlyArray<{ category: string }>, entries: ReadonlyArray<{ category?: string | undefined }>, folder: string | undefined, jsonToStdout: boolean): string | undefined;
  /** The URL of the folder's `origin` remote, or undefined. Used to find the folder's tier. */
  gitRemote?(folder: string): Promise<string | undefined>; proposeMatchers?: MatcherProposer;
}

export const defaultScanDeps: ScanDeps = {
  runPiSourceScan,
  nucleiTarget: options => runNucleiTarget(options, { note: text => process.stderr.write(`${text}\n`) }),
  saveTargetFindings: (jsonl, dbPath) => { const path = resolveOsecDbPath(dbPath); assertLocalEngineAvailable(dbPath); return importSarif({ sarifJson: jsonl, dbPath: path, tool: "Nuclei" }); },
  saveBusinessContext: saveBusinessContextLabels,
  startConsole: startHeadlessConsole,
  modelUsable: options => modelUsable(options),
  codexInstalled,
  saveScope: saveScopeLabels,
  scopeHint: interactiveScopeHint,
  open: options => openConsole(options),
  out: bytes => { process.stdout.write(bytes); },
  interactive: () => !!process.stdout.isTTY,
  err: text => process.stderr.write(`${text}\n`),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => new Date(),
  writeBytes: (path, bytes) => writeFileSync(path, bytes, { mode: 0o600 }),
  metrics: record => appendRunMetric(record),
  async loadReport(client, threadId, signal) {
    const report = asJson(await client.request("GET", `/api/scans/${encodeURIComponent(threadId)}/export?format=json`, undefined, signal));
    if (!Array.isArray(report.findings)) throw new Error("The engine returned no report for this scan.");
    return report as unknown as ScanReport;
  },
  // The folder is untrusted: its own .git/config must not run fsmonitor or filter commands while 0 looks at it.
  async changedFiles(folder) {
    try {
      const { stdout } = await exec("git", ["-C", folder, ...untrustedGitConfig(folder), "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=all"], { maxBuffer: 16 * 1024 * 1024 });
      return new Set(stdout.split("\n").filter(Boolean));
    } catch { return undefined; }
  },
  prePass: (folder, scanners, rules = [], options) => runPrePass(folder, scanners, rules, { note: text => process.stderr.write(`${text}\n`), repoIgnores: options?.repoIgnores, signal: options?.signal, ...(options?.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}), ...(options?.skipped ? { skipped: options.skipped } : {}) }),
  resolveSkill: resolveSkillId,
  async diffFiles(folder, ref) {
    const args = ["-C", folder, ...untrustedGitConfig(folder)];
    const base = (await exec("git", [...args, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).stdout.trim();
    const { stdout } = await exec("git", [...args, "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--name-only", "-z", "--relative", "--diff-filter=ACMR", base, "--"], { maxBuffer: 16 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean);
  },
  async clone(url) {
    const dir = mkdtempSync(join(tmpdir(), "0-scan-"));
    // An untrusted repository: no hooks, no external transports, shallow, and `--` before the URL.
    await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "protocol.ext.allow=never", "clone", "--depth", "1", "--quiet", "--", url, dir]);
    return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
  },
  openLedger: dbPath => new CoverageLedger(dbPath),
  async gitHead(folder) {
    try { return (await exec("git", ["-C", folder, ...UNTRUSTED_GIT_BASE_CONFIG, "rev-parse", "HEAD"])).stdout.trim() || undefined; } catch { return undefined; }
  },
  async gitRemote(folder) {
    try { return (await exec("git", ["-C", folder, ...UNTRUSTED_GIT_BASE_CONFIG, "remote", "get-url", "origin"])).stdout.trim() || undefined; } catch { return undefined; }
  },
};

export interface ScanOptions extends ConsoleTransportOptions, TriageOptions {
  budget: string; diff?: string; onlyFiles?: string; prepass?: string; prepassTimeout?: string; useEngineRules?: boolean; scanner?: string[]; rules?: string[]; format: string; output?: string; timeout?: string; failOn?: string; model?: string; skill: string; passes: string;
  provider?: string; reasoning?: string;
  codeowners?: string;
  businessContext?: string; repository?: string;
  context?: string[]; policy?: string[]; orgPolicy?: string[]; repoContext?: boolean; overview?: boolean; repoIgnores?: boolean;
  scope?: string; repoScope?: boolean; scopeSarif?: string; suppressions?: string; suppressionsRef?: string; matchers?: string; repoMatchers?: boolean; proposeMatchers?: boolean;
  targetUrl?: string; scopeFile?: string; acknowledgeHost?: string; rateLimit?: string; templates?: string;
  batches?: string; batchSize?: string; concurrency?: string; serveLedger?: boolean; workers?: string; resume?: string; rescan?: string; rescanUnits?: string; force?: boolean; coverage?: string | boolean; allowPartial?: boolean; plan?: boolean; minCoverage?: string; dedupe?: boolean; sarifUnlocated?: string;
  fallbackModel?: string; rerunRefused?: boolean;
  pocImage?: string;
  /** Write the evaluation sheet (a folder for judging the findings by hand) here after the scan; `overwriteSheet` replaces the sheet files of a non-empty folder. */
  evaluationSheet?: string; overwriteSheet?: boolean;
  tiers?: string; failOnSkip?: boolean; known?: string[]; onlyNew?: boolean;
  retries?: string; batchCeiling?: string; batchTimeout?: string; coverageRounds?: string; hotspotFollowUp?: boolean; centralGuard?: (options: ScanOptions) => ScanOptions;
  centralEnvironmentCredentialsOnly?: true;
  centralPolicyDigest?: string; attachedPolicyEnvelope?: string;
  centralPiAdmission?: (options: ScanOptions, provider: string, model: string) => boolean;
  /** The option names the person typed (budget, batches, skill). Tier settings never override these. When unset, an option that differs from its default counts as typed. */
  explicit?: string[];
}
const FLAG_DEFAULTS: Record<string, string> = { budget: String(DEFAULT_BUDGET_USD), batches: "auto", skill: "scan" };
const explicitFlags = (options: ScanOptions): Set<string> =>
  new Set(options.explicit ?? Object.keys(FLAG_DEFAULTS).filter(name => (options as unknown as Record<string, string | undefined>)[name] !== FLAG_DEFAULTS[name]));

export interface ResolvedTarget {
  /** Where the code is on this machine. */
  folder: string;
  /** What the thread, the title and the messages call the target: the folder's path, or a git URL without credentials. */
  label: string;
  /** What the report calls it: the same on every machine (the folder's name, or the git URL without credentials). */
  reportTarget: string;
  /** Finding paths are made relative to these. */
  roots: string[];
  dispose?: () => void;
}

const realPath = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

/** A folder or a git URL. */
export async function resolveScanTarget(raw: string, deps: Pick<ScanDeps, "clone">): Promise<ResolvedTarget> {
  const target = raw.trim();
  if (!target) throw new UsageError("Supply a folder or a git URL to scan.");
  if (GIT_TARGET.test(target)) {
    const shown = withoutCredentials(target);
    const cloned = await deps.clone(target);
    return { folder: cloned.dir, label: shown, reportTarget: shown, roots: [...new Set([cloned.dir, realPath(cloned.dir)])], dispose: cloned.dispose };
  }
  const folder = resolve(target);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw new UsageError(`${target} is not a folder. Pass a folder or a git URL.`);
  }
  return { folder, label: folder, reportTarget: basename(folder) || folder, roots: [...new Set([folder, realPath(folder)])] };
}

/**
 * `--skill review` is a built-in skill and `--skill extension/pack/review` a full id: both pass through. Any other bare
 * name is looked up once, here, among the skills you installed (extensions, personal folders), never among folders of
 * the scanned code. The scan thread then loads that full id, so a later name collision cannot change which skill runs.
 */
export function resolveSkillId(skill: string): string {
  if (skill.includes("/") || getSkillById(skill)) return skill;
  const found = resolveAgentSkillName(discoverAgentSkills({}).skills, skill);
  if (!found) return skill;
  if ("ambiguous" in found) throw new UsageError(`Several skills are named ${skill}: ${found.ambiguous.join(", ")}. Pass one of these ids to --skill.`);
  return found.id;
}

function validate(target: string | undefined, options: ScanOptions): void {
  if (options.localModel && (!options.computer && !options.engineUrl)) throw new UsageError("--local-model requires --computer or --engine-url.");
  const fallbackProblem = refusalFallbackProblem(options);
  if (fallbackProblem) throw new UsageError(fallbackProblem);
  if (options.plan) {
    if (options.resume !== undefined || options.coverage !== undefined) throw new UsageError("--plan lists what a scan would do; drop --resume and --coverage.");
    if (options.format !== "md" && options.format !== "json") throw new UsageError("--plan prints text, or JSON with --format json.");
    if (options.output) throw new UsageError("--plan prints to the terminal; drop -o.");
  }
  checkProposeMatchersFlags(options, target, GIT_TARGET); try { parseMinCoverage(options.minCoverage); } catch (error) { throw new UsageError((error as Error).message); } validateTriageFlags(options);
  if (!target?.trim() && !options.plan && !options.proposeMatchers) throw new UsageError("Supply a folder or a git URL to scan.");
  if (options.overwriteSheet && !options.evaluationSheet) throw new UsageError("--overwrite-sheet needs --evaluation-sheet <folder>.");
  if (options.evaluationSheet !== undefined) {
    if (options.plan || options.coverage !== undefined) throw new UsageError("--evaluation-sheet records a scan; drop --plan and --coverage.");
    // Before anything costs money: a folder that cannot be written fails now, not after the scan.
    checkSheetFolder(options.evaluationSheet, Boolean(options.overwriteSheet));
  }
  if (!/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/.test(options.skill) || options.skill.length > 128) throw new UsageError("--skill must be a skill id such as scan.");
  if (!(FORMATS as readonly string[]).includes(options.format)) throw new UsageError(`--format must be one of: ${FORMATS.join(", ")}.`);
  if (options.format === "pdf" && !options.output) throw new UsageError("PDF is binary; supply -o <file>.");
  if (options.prepass !== undefined && options.prepass !== "auto" && options.prepass !== "off") throw new UsageError("--prepass must be auto or off.");
  if (options.diff !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._\/~^@{}:-]{0,199}$/.test(options.diff) || options.diff.includes("..."))) throw new UsageError("--diff must be a git ref such as origin/main or HEAD~1.");
  if (options.rules?.length) { try { resolveRulePaths(options.rules); checkRulesScanners(options.scanner, options.prepass); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); } }
  try { parseScannerList(options.scanner); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  if ((options.policy?.length || options.orgPolicy?.length) && options.skill !== "scan" && options.skill !== POLICY_SKILL) throw new UsageError(`--policy and --org-policy run the ${POLICY_SKILL} skill; drop --skill ${options.skill}.`);
  const budget = Number(options.budget);
  if (!Number.isFinite(budget) || budget <= 0 || budget > 1000) throw new UsageError("--budget must be a positive USD amount up to 1000.");
  const passes = Number(options.passes);
  if (!Number.isInteger(passes) || passes < 1 || passes > MAX_PASSES) throw new UsageError(`--passes must be a whole number from 1 to ${MAX_PASSES}.`);
  if (options.batches !== undefined && !BATCH_MODES.includes(options.batches)) throw new UsageError("--batches must be auto, on or off.");
  const batchSize = Number(options.batchSize ?? DEFAULT_BATCH_SIZE);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) throw new UsageError(`--batch-size must be a whole number from 1 to ${MAX_BATCH_SIZE}.`);
  const concurrency = Number(options.concurrency ?? 1);
  const concurrencyLimit = maxBatchConcurrency();
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > concurrencyLimit) throw new UsageError(`--concurrency must be a whole number from 1 to ${concurrencyLimit}${concurrencyLimit < BATCH_CONCURRENCY_CEILING ? `; set ZERO_SCAN_MAX_CONCURRENCY (up to ${BATCH_CONCURRENCY_CEILING}) to allow more` : ""}.`);
  validateServeLedgerOptions(options, passes);
  if ((options.batches === "on" || options.resume !== undefined) && passes > 1) throw new UsageError("--passes cannot be combined with batches or --resume; run the scan again to get another pass.");
  if (options.onlyNew && !options.known?.length) throw new UsageError("--only-new needs --known <sarif>.");
  if (options.known?.length && (options.policy?.length || options.orgPolicy?.length)) throw new UsageError("--known is for scans; it cannot be combined with --policy or --org-policy.");
  if (options.resume !== undefined) {
    if (options.batches === "off") throw new UsageError("--resume continues a batched scan; drop --batches off.");
    if (GIT_TARGET.test((target ?? "").trim())) throw new UsageError("--resume works on a folder on this machine, not a git URL.");
  }
  if (options.coverage !== undefined && GIT_TARGET.test((target ?? "").trim())) throw new UsageError("--coverage reads the ledger of a folder on this machine, not a git URL.");
  if (options.force && options.resume === undefined && options.rescan === undefined) throw new UsageError("--force only applies to --resume and --rescan."); validateRescan(options, target, GIT_TARGET); sarifOptions(options.sarifUnlocated);
  const seconds = Number(options.timeout ?? 1);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError("--timeout must be a positive number of seconds.");
  const batchSeconds = Number(options.batchTimeout ?? DEFAULT_BATCH_TIMEOUT_SECONDS);
  if (!Number.isFinite(batchSeconds) || batchSeconds <= 0) throw new UsageError("--batch-timeout must be a positive number of seconds.");
  if (options.batchCeiling !== undefined) {
    const ceiling = Number(options.batchCeiling);
    if (!Number.isFinite(ceiling) || ceiling <= 0 || ceiling > budget) throw new UsageError("--batch-ceiling must be a positive USD amount, at most --budget.");
  }
  const retries = Number(options.retries ?? DEFAULT_RETRIES);
  if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) throw new UsageError(`--retries must be a whole number from 0 to ${MAX_RETRIES}.`);
  const rounds = Number(options.coverageRounds ?? DEFAULT_COVERAGE_ROUNDS);
  if (!Number.isInteger(rounds) || rounds < 0 || rounds > MAX_COVERAGE_ROUNDS) throw new UsageError(`--coverage-rounds must be a whole number from 0 to ${MAX_COVERAGE_ROUNDS}.`);
  if (options.failOn !== undefined && !(SEVERITIES as readonly string[]).includes(options.failOn)) throw new UsageError(`--fail-on must be one of: ${SEVERITIES.join(", ")}.`);
}

export const NO_CONSOLE = /No console running/;

/** The engine to run on: the one the options name or that is already running, else a headless one started for this scan. */
export async function connect(options: ConsoleTransportOptions, deps: Pick<ScanDeps, "open" | "err" | "sleep" | "startConsole">): Promise<{ client: ConsoleClient; stop?: () => void }> {
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  try { return { client: await deps.open(options) }; }
  catch (error) { if (!NO_CONSOLE.test(message(error))) throw error; }
  deps.err("no console is running; starting one for this scan");
  const stop = await deps.startConsole(options.dbPath);
  for (let attempt = 0; attempt < 60; attempt++) {
    try { return { client: await deps.open(options), stop }; }
    catch (error) { if (!NO_CONSOLE.test(message(error))) { stop(); throw error; } }
    // A console that already died is not coming; say why now instead of waiting out the clock.
    const failure = stop.failure?.();
    if (failure) { stop(); throw new Error(`The console this scan starts for itself stopped: ${failure}. Start one with \`0security --headless\` and run the scan again.`); }
    await deps.sleep(500);
  }
  stop();
  throw new Error("Could not start a console within 30s. Start one with `0security --headless` and run the scan again.");
}

export interface PassContext { omittedPrPaths?: readonly string[]; emptyMirroredPr?: PinnedScanSource; deletedPaths?: readonly string[]; remoteOnly?: boolean; engineRulesDigest?: string; enginePolicyDigest?: string; engineReportPolicy?: import("../remote-batch-plan.js").EngineReportPolicy; sourceHead?: string; /** Frameworks detected once per scan, for the prompt. */ frameworks?: DetectedFramework[]; /** The source files a thread is expected to open (empty: no check). */ scopeFiles: readonly string[]; prePass?: PrePassLeads; scope?: string[]; known?: KnownItem[]; extras: Partial<ScanOutcome>; steering: Steering; openClient: () => Promise<ConsoleClient>; pinnedBatch?: boolean; worktreeSource?: ReviewSource; deps: ScanDeps; resolved: ResolvedTarget; options: ScanOptions; total: number; budget: number; deadline: number; timeoutSeconds: number; timeoutExplicit: boolean; interrupt?: Interrupt }
/** Never estimate missing usage as zero. Repeated coverage rounds share cumulative thread usage. */
function measuredTokens(results: readonly PassResult[]): number | undefined {
  if (!results.length) return undefined;
  let total = 0;
  for (const result of results) {
    const { inputTokens, outputTokens } = result.done.usage;
    if (typeof inputTokens !== "number" || typeof outputTokens !== "number" || !Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) return undefined;
    total += inputTokens + outputTokens;
  }
  return total;
}

export interface PassResult { threadId: string; done: FinishedThread; stored: ScanReport; budgetExhausted: boolean; timedOut: boolean; /** The batch's own time limit passed before the scan's. */ batchTimedOut: boolean; /** The operator interrupted the scan and the thread was cancelled. */ interrupted?: boolean; /** Why the thread failed, when it did and it was not the budget or a time limit. */ failure?: ScanFailure; /** What the thread's tool calls named, across every attempt (a continued thread keeps one transcript). */ toolCalls: string; /** The in-scope files this thread was to open, the ones it did not open, and the follow-up rounds sent. */ files: { expected: readonly string[]; unopened: readonly string[]; rounds: number }; /** The thread was asked to continue once after a transient failure. */ resumed?: boolean; costUsd?: number; /** Helper threads it started with spawn_agent. */ children: ScanChildThread[] }

const retryCount = (options: ScanOptions): number => Number(options.retries ?? DEFAULT_RETRIES); const retryInput = (options: ScanOptions): { retries?: number } => options.retries === undefined ? {} : { retries: Number(options.retries) }; // runBatches applies the default itself

const RESUME_TEXT = "The connection to the model failed part way. Continue the scan from where you stopped. Do not record findings again that you already recorded.";

/** Why a finished thread failed, or undefined when it did not (a budget stop and a time limit are not failures here). */
function threadFailure(done: FinishedThread, budgetExhausted: boolean, timedOut: boolean): ScanFailure | undefined {
  if (!done.failed || budgetExhausted || timedOut) return undefined;
  if (done.claimBlocked && !done.error) return { cause: "unknown", transient: false, message: "The scan's answer was not backed by its checks" };
  return classifyFailure(done.error);
}

/** One scan thread: start it, wait for it, and read what it stored. Throws when the thread cannot run or the console is lost. */
interface PassExtra { /** The files this thread is expected to open (a batch's files); default: every in-scope file. */ files?: readonly string[]; batch?: BatchPromptInfo; budget?: number; prePass?: PrePassLeads | undefined; known?: KnownItem[] }
async function runPass(ctx: PassContext, index: number, extra: PassExtra = {}): Promise<PassResult> {
  const { deps, resolved, options, total, deadline } = ctx;
  const client = await ctx.openClient();
  const budget = extra.budget ?? ctx.budget;
  const prePass = "prePass" in extra ? extra.prePass : ctx.prePass;
  const runtime = { runtime: { ...scanModelField(options), ...(options.provider ? { providerId: options.provider } : {}), ...(options.reasoning ? { reasoningEffort: options.reasoning } : {}) } };
  const part = extra.batch ? `batch ${extra.batch.index + 1} of ${extra.batch.total}` : total > 1 ? `pass ${index + 1} of ${total}` : "";
  const title = part ? `Scan ${resolved.label} (${part})` : `Scan ${resolved.label}`;
  const created = asJson(asJson(await client.request("POST", "/api/console/sessions", { ...runtime, title, costCeilingUsd: budget })).session);
  const id = String(created.id);
  const path = `/api/console/sessions/${encodeURIComponent(id)}`;
  try {
    await client.request("PATCH", `${path}/configuration`, { workspacePath: resolved.folder });
    if (eligibleAttachedSourceReview(ctx, Boolean(extra.batch), Boolean(prePass?.leads.length))) {
      const remote = await startAttachedSourcePass(client, id, ctx, budget, prePass);
      if (remote) return remote;
    }
    if (ctx.emptyMirroredPr) throw new Error("The attached engine did not admit the pinned deletion-only PR review.");
    if (options.localModel) throw new Error("The attached engine did not admit a bounded Pi review on the local model relay.");
    await client.request("POST", `${path}/messages`, { text: scanPrompt(resolved.label, options.skill, prePass, ctx.scope, ctx.steering, extra.batch, "known" in extra ? extra.known : ctx.known, ctx.frameworks) });
  } catch (error) {
    // A thread that never started is no use to anyone; do not leave it in the list.
    const removed = await client.request("POST", `${path}/delete`, {}).then(() => true, () => false);
    const reason = error instanceof Error ? error.message : String(error);
    const hint = /model/i.test(reason) && !/No provider credential found/i.test(reason) ? ` Pick another with --model (default ${scanModelLabel(options)}).` : "";
    throw new Error(`${reason}${hint}${removed ? "" : ` (thread ${id} was created; remove it with \`0security threads delete ${id} --yes\`)`}`);
  }
  deps.err(`scanning ${resolved.label} in thread ${id} (${part ? `${part}, ` : ""}budget $${Number(budget.toFixed(4))})`);

  // A batch has its own limit, so one stuck thread cannot use the time of the whole scan.
  const batchDeadline = extra.batch ? Date.now() + Number(options.batchTimeout ?? DEFAULT_BATCH_TIMEOUT_SECONDS) * 1000 : Infinity;
  const limit = Math.min(deadline, batchDeadline);
  let waited = await waitForThread(client, deps, id, limit, true, () => ctx.interrupt?.requested() === true);
  let resumed = false;
  // A thread that is not a batch has no retry loop around it. When the connection or the provider fails it once, ask it to
  // continue: its context and the findings it recorded stay.
  if (!extra.batch && retryCount(options) > 0 && !waited.timedOut) {
    const first = finishedThread(waited.snapshot);
    const firstFailure = threadFailure(first, false, false);
    if (first.failed && firstFailure?.transient && Date.now() < limit && !asJson(first.session).costCeilingExceeded) {
      deps.err(`${firstFailure.message}; asking thread ${id} to continue (the findings so far are kept)`);
      try {
        await deps.sleep(2000);
        await client.request("POST", `${path}/messages`, { text: RESUME_TEXT });
        waited = await waitForThread(client, deps, id, limit, true, () => ctx.interrupt?.requested() === true);
        resumed = true;
      } catch (error) { deps.err(`could not continue thread ${id}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }

  // Which source files the thread opened. The status polls see the end of the thread only, so read the whole transcript once.
  const transcript = async (windowed: Json): Promise<string> => {
    try { return toolCallText(asJson(asJson(await client.request("GET", path)).snapshot)); } catch { return toolCallText(windowed); }
  };
  const expected = extra.files ?? ctx.scopeFiles;
  const allowed = coverageRounds(options);
  let calls = expected.length ? await transcript(waited.snapshot) : "";
  let unopened = expected.length ? unopenedFiles(expected, calls, resolved.folder) : [];
  let rounds = 0;
  let stalled = 0;
  let lastRoundCost = 0;
  // Enforcement is not a retry: it runs only after a thread that ended normally, and never after a failure, a time limit or a budget stop.
  while (unopened.length && rounds < allowed && !waited.timedOut && !waited.interrupted) {
    const before = finishedThread(waited.snapshot);
    if (before.failed || before.claimBlocked) break;
    const spent = typeof before.usage.costUsd === "number" ? before.usage.costUsd : undefined;
    const left = spent === undefined ? budget : budget - spent;
    if (left < Math.max(ROUND_BUDGET_FLOOR_USD, budget * ROUND_BUDGET_SHARE, lastRoundCost * 1.5)) { deps.err(`thread ${id}: ${unopened.length} source file${unopened.length === 1 ? "" : "s"} not opened; no follow-up round, too little of the $${Number(budget.toFixed(4))} budget is left`); break; }
    if (Date.now() + ROUND_MIN_SECONDS * 1000 > limit) { deps.err(`thread ${id}: ${unopened.length} source file${unopened.length === 1 ? "" : "s"} not opened; no follow-up round, too little time is left`); break; }
    deps.err(`thread ${id}: opened ${expected.length - unopened.length} of ${expected.length} source files; asking it to open the other ${unopened.length} (follow-up round ${rounds + 1} of ${allowed})`);
    try { await client.request("POST", `${path}/messages`, { text: followUpText(unopened, 40, options.hotspotFollowUp ? riskyFunctionsByFile(resolved.folder, unopened.slice(0, 40)) : undefined) }); }
    catch (error) { deps.err(`could not send the follow-up to thread ${id}: ${error instanceof Error ? error.message : String(error)}`); break; }
    waited = await waitForThread(client, deps, id, limit, true, () => ctx.interrupt?.requested() === true);
    rounds++;
    const after = finishedThread(waited.snapshot);
    if (typeof after.usage.costUsd === "number" && spent !== undefined) lastRoundCost = Math.max(0, after.usage.costUsd - spent);
    calls = await transcript(waited.snapshot);
    // A file seen opened stays opened: the transcript read after a round can be shorter than the one before (a compacted or
    // windowed snapshot), and must not turn files already read back into unopened ones (that printed "opened -6 of 3 files").
    const still = unopenedFiles(expected, calls, resolved.folder).filter(file => unopened.includes(file));
    const opened = unopened.length - still.length;
    deps.err(`thread ${id}: follow-up round ${rounds} opened ${opened} of ${unopened.length} file${unopened.length === 1 ? "" : "s"}`);
    stalled = opened > 0 ? 0 : stalled + 1;
    unopened = still;
    // A model that opens nothing twice in a row is not going to; stop asking.
    if (stalled >= 2) break;
  }
  ({ waited, rounds, calls } = await runHotspotFollowUp({ enabled: options.hotspotFollowUp === true, threadId: id, folder: resolved.folder, expected, unopenedCount: unopened.length, rounds, allowed, budget, limit, calls, waited, finished: finishedThread, send: text => client.request("POST", `${path}/messages`, { text }), wait: () => waitForThread(client, deps, id, limit, true, () => ctx.interrupt?.requested() === true), transcript, err: deps.err }));
  const { snapshot, timedOut } = waited;
  const done = finishedThread(snapshot);
  const stored = await deps.loadReport(client, id);
  const costUsd = typeof done.usage.costUsd === "number" ? done.usage.costUsd : undefined;
  const budgetExhausted = asJson(done.session).costCeilingExceeded === true;
  const batchTimedOut = timedOut && limit < deadline;
  // A batch thread that stopped at its cost ceiling or failed is done for this scan, but its helper threads can keep running in the console (the thread's file was still written minutes after the batch was recorded). Cancel it so nothing runs on, and spends or holds the provider, after the batch is closed.
  if (extra.batch && (budgetExhausted || done.failed) && !timedOut && !waited.interrupted) await client.request("POST", `${path}/cancel`, {}).catch(() => undefined);
  let failure = waited.interrupted ? undefined : threadFailure(done, budgetExhausted, timedOut);
  if (!failure && !waited.interrupted && extra.batch && !done.failed && !budgetExhausted && !timedOut && !batchTimedOut) {
    failure = detectOutputRefusalFailure(lastAssistantText(snapshot), expected.length - unopened.length, stored.findings.length, { provider: scanProviderOf(options), model: scanModelLabel(options) });
  }
  return { threadId: id, done, stored, budgetExhausted, timedOut: timedOut && !batchTimedOut, batchTimedOut, ...(waited.interrupted ? { interrupted: true } : {}), toolCalls: calls || toolCallText(snapshot), files: { expected, unopened, rounds }, ...(failure ? { failure } : {}), ...(resumed ? { resumed } : {}), ...(costUsd !== undefined ? { costUsd } : {}), children: childrenOf(snapshot) };
}

export { scanCauseOfError, scanFailureCauseOf, scanOutcomeLabel, type ScanTelemetry } from "../scan-telemetry.js";
let scanTelemetry: ScanTelemetry = { started: false, errored: false, findings: 0 };

/** The kind of target the command line named. Reads only its shape, so the value never leaves the process. */
function scanTargetKind(target: string | undefined, options: ScanOptions): "folder" | "git" | "url" {
  if (options.targetUrl !== undefined || (options.scanner ?? []).some(value => value.split(",").some(id => id.trim() === "nuclei"))) return "url";
  return GIT_TARGET.test((target?.trim() ? target : ".").trim()) ? "git" : "folder";
}

function reportScanFinished(target: string | undefined, options: ScanOptions, durationMs: number): void {
  try {
    const targetKind = scanTargetKind(target, options);
    const outcome = scanOutcomeLabel(scanTelemetry, targetKind);
    if (outcome === undefined) return;
    const failureCause = outcome === "completed" ? undefined : scanFailureCauseOf(scanTelemetry);
    analyticsPipeline.recordLifecycle({ event: "scan_finished", outcome, ...(failureCause !== undefined ? { failureCause } : {}), findingCount: scanTelemetry.findings, durationMs, targetKind, provider: scanProviderOf(options) });
  } catch { /* telemetry never changes how a scan ends */ }
}

/** Format the report and write it to --output or standard output. */
async function writeReport(outcome: ScanOutcome, merged: ReturnType<typeof mergePasses>, stored: ScanReport, name: string, options: ScanOptions, deps: Pick<ScanDeps, "out" | "interactive" | "err" | "writeBytes" | "metrics" | "saveScope" | "saveBusinessContext" | "scopeHint" | "now" | "changedFiles" | "gitHead" | "scannerVersion" | "commandLine">, useSavedReport = false): Promise<void> {
  outcome = withDatabaseIntegrity(outcome, options.dbPath);
  scanTelemetry.outcome = outcome;
  scanTelemetry.findings = merged.length;
  // An empty-diff scan (thread "none") writes no line. A tier skip and a pre-pass-only run do: they are runs the operator chose.
  if (outcome.threadId !== "none" || outcome.tier?.skipped || outcome.tier?.prepassOnly) {
    const status = outcome.interrupted ? "interrupted" : outcome.failed ? "failed" : outcome.tier?.skipped ? "skipped" : outcome.tier?.prepassOnly ? "prepass_only" : outcome.timedOut ? "timeout" : outcome.budgetExhausted ? "budget" : "ok";
    deps.metrics?.({ at: outcome.startedAt, command: "scan", model: scanModelLabel(options), budgetUsd: outcome.budgetUsd, costUsd: outcome.costUsd ?? null, durationSeconds: Math.max(0, Math.round((Date.parse(outcome.completedAt) - Date.parse(outcome.startedAt)) / 1000)), findingsAttempted: null, findingsProposed: merged.length, checksPassed: null, tokens: outcome.tokens ?? null, status, findingIds: merged.map(finding => finding.id) });
  }
  if (outcome.scope) {
    const labelled = applyScope(outcome, merged).filter(finding => finding.scope);
    const out = labelled.filter(finding => finding.scope === "out-of-scope").length;
    deps.saveScope?.(labelled.flatMap(finding => [finding.id, ...(finding.mergedFindingIds ?? [])].map(id => ({ id, scope: finding.scope!, reason: finding.scopeReason ?? "", source: finding.scopeSource ?? outcome.scope!.source }))), options.dbPath);
    deps.err(`scope (${outcome.scope.source}): ${out} finding${out === 1 ? "" : "s"} outside the declared scope, listed apart and left out of the counts and --fail-on`);
  }
  if (outcome.businessContext) {
    const labels = applyBusinessContext(outcome, merged);
    deps.saveBusinessContext?.(labels.flatMap(finding => [finding.id, ...(finding.mergedFindingIds ?? [])].map(id => ({ id, context: finding.businessContext! }))), options.dbPath);
  }
  let body: Uint8Array | string;
  if (options.format === "json") body = `${JSON.stringify(scanJson(outcome, merged), null, 2)}\n`;
  else {
    const format = options.format === "md" ? "markdown" : options.format;
    if (!isReportExportFormat(format) || format === "defectdojo") throw new UsageError(`--format must be one of: ${FORMATS.join(", ")}.`);
    body = (await exportReport(useSavedReport ? stored : toScanReport(outcome, stored), format, name, sarifOptions(options.sarifUnlocated))).body;
  }
  if (options.output) {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
    deps.writeBytes(options.output, bytes);
    deps.err(`Wrote ${options.output} (${bytes.byteLength} bytes)`);
  } else {
    // The markdown export is bytes; decode it so a terminal gets the readable rendering.
    const readable = options.format === "md" && deps.interactive?.();
    deps.out(readable ? renderMarkdownForTerminal(typeof body === "string" ? body : new TextDecoder().decode(body), { color: !process.env.NO_COLOR }) : body);
  }
  const hint = deps.scopeHint?.(merged, outcome.scope?.entries ?? [], outcome.roots?.[0], options.format === "json" && !options.output);
  if (hint) deps.err(hint);
  if (options.evaluationSheet !== undefined) await writeEvaluationSheet(outcome, merged, options, deps);
}

/** `--evaluation-sheet`: the folder for judging this scan's findings by hand. Built from the findings just stored; calls no model. */
async function writeEvaluationSheet(outcome: ScanOutcome, merged: ReturnType<typeof mergePasses>, options: ScanOptions, deps: Pick<ScanDeps, "err" | "now" | "changedFiles" | "gitHead" | "scannerVersion" | "commandLine">): Promise<void> {
  const root = outcome.roots?.[0];
  const commit = root ? await (deps.gitHead ?? defaultScanDeps.gitHead!)(root) : undefined;
  const changed = root && commit ? await deps.changedFiles(root) : undefined;
  const versionOf = deps.scannerVersion ?? scannerVersion;
  const scanners = outcome.prepassTools ? await Promise.all(outcome.prepassTools.map(async id => { const version = await versionOf(id); return { id, ...(version ? { version } : {}) }; })) : outcome.threadId === "none" ? undefined : [];
  const run = sheetRunOf({
    outcome, command: deps.commandLine?.() ?? commandLineOf(process.argv.slice(2)), cliVersion: VERSION, now: deps.now(), model: outcome.usage?.model ?? outcome.sourceReview?.model ?? scanModelLabel(options),
    ...(options.reasoning ? { reasoning: options.reasoning } : {}), ...(commit ? { commit } : {}), ...(changed ? { uncommittedChanges: changed.size > 0 } : {}), ...(scanners ? { scanners } : {}),
  });
  const sheet = buildSheet(applyBusinessContext(outcome, merged), run, outcome.roots ?? []);
  const folder = writeSheet(options.evaluationSheet!, sheet, Boolean(options.overwriteSheet));
  deps.err(`Wrote the evaluation sheet (${sheet.findings.length} finding${sheet.findings.length === 1 ? "" : "s"}, list hash ${sheet.findingsSha256.slice(0, 16)}) to ${folder}. It is for human judgement, not an accuracy result.`);
}

/**
 * The batched flow: one thread per batch of units, a ledger row per unit, and a report that says how much was reviewed.
 * A unit is reviewed only when its batch's thread finished normally; everything else stays pending with the reason.
 */
async function runBatchedScan(ctx: PassContext, setup: BatchExecutionSetup, before: Set<string> | undefined, startedAt: string, budget: number): Promise<string[]> {
  const { deps, resolved, options } = ctx;
  const pinnedBatches = ctx.pinnedBatch ? pinnedBatchRunner(setup, scanModelField, scanModelLabel) : undefined;
  const { ledger, scan } = setup;
  const ran = new Map<string, PassResult>();
  const count = setup.batches.length;
  // Batch numbers are the scan's own (batch 18 of 58 in every run); run-relative counts are labelled as this run's.
  const scanTotal = new Set(ledger.units(scan.id).map(unit => unit.batch)).size;
  const batchRuns = new Map<number, { attempts: number; durationMs: number; costUsd: number | null; threadIds: string[] }>();
  const concurrency = batchConcurrency(options.concurrency, count);
  deps.err(`${setup.resumed ? `resuming scan ${scan.id}` : setup.rescanOf ? `scan ${scan.id} (rescan of ${setup.rescanOf})` : `scan ${scan.id}`}: ${setup.summaryText} ${count ? `${count} batch${count === 1 ? "" : "es"} to run in this run${scanTotal !== count ? ` (of ${scanTotal} in the scan)` : ""}; whole-scan time limit ${ctx.timeoutSeconds}s${ctx.timeoutExplicit ? " (--timeout)" : " (worked out from the batches; --timeout sets it exactly)"}; ${concurrencyText(concurrency, count)}` : "nothing is pending"}`);

  const runOneBatch = async (passCtx: PassContext, batch: Batch, totalBatches: number, batchBudget: number): Promise<BatchOutcome> => {
    // Hits of the pattern scanners that sit in this batch's files are its leads; the others belong to other batches.
    const files = new Set(batch.units.flatMap(unit => unit.files ?? [unit.path]));
    const leads = passCtx.prePass?.leads.filter(lead => lead.path !== undefined && files.has(lead.path)) ?? [];
    const prePass = passCtx.prePass && (leads.length || passCtx.worktreeSource) ? { ...passCtx.prePass, leads, total: leads.length } : undefined;
    const info: BatchPromptInfo = { index: batch.index, total: totalBatches, units: batch.units, summary: setup.summaryText, ...(batch.module ? { module: batch.module } : {}), ...(batch.owners ? { owners: batch.owners } : {}) };
    const inScope = new Set(passCtx.scopeFiles);
    const stats = batchRuns.get(batch.index) ?? { attempts: 0, durationMs: 0, costUsd: 0, threadIds: [] };
    batchRuns.set(batch.index, stats);
    stats.attempts++;
    const attemptStarted = deps.now().getTime();
    let pass: PassResult;
    try {
      const scopedFiles = [...files].filter(file => inScope.has(file)).sort();
      const pinned = await pinnedBatches?.run(passCtx, batch, batchBudget, scopedFiles, files.size, prePass);
      if (pinned) {
        if (pinned.pass) { ran.set(pinned.pass.threadId, pinned.pass); stats.threadIds.push(pinned.pass.threadId); }
        stats.costUsd = stats.costUsd === null || pinned.outcome.costUsd === undefined ? null : stats.costUsd + pinned.outcome.costUsd;
        return pinned.outcome;
      }
      pass = await runPass(passCtx, batch.index, { batch: info, budget: batchBudget, prePass, files: [...files].filter(file => inScope.has(file)).sort(), ...(passCtx.known ? { known: knownIn(passCtx.known, files) } : {}) });
    } catch (error) { stats.costUsd = null; throw error; }
    finally { stats.durationMs += Math.max(0, deps.now().getTime() - attemptStarted); }
    stats.threadIds.push(pass.threadId);
    stats.costUsd = stats.costUsd === null || pass.costUsd === undefined ? null : stats.costUsd + pass.costUsd;
    ran.set(pass.threadId, pass);
    return batchOutcomeFromPass(pass, batch, coverageRounds(options) > 0, unitEvidence(pass));
  };

  const workerMode = resolveScanWorkerMode(options);
  const serveWarning = serveFlagWarnings(workerMode, options);
  if (serveWarning) deps.err(serveWarning);
  let run = await runBatchesOrServe(workerMode, {
    batches: setup.batches, ledger, scanId: scan.id, budgetUsd: budget, deadline: ctx.deadline, concurrency: concurrency.value, total: scanTotal, shouldStop: () => ctx.interrupt?.requested() === true, ...(options.batchCeiling !== undefined ? { batchCeilingUsd: Number(options.batchCeiling) } : {}), log: deps.err, ...retryInput(options), sleep: deps.sleep, record: unitRecord(scanModelLabel(options), options, resolved.roots),
    run: (batch, batchBudget) => runOneBatch(ctx, batch, scanTotal, batchBudget),
  }, { pinnedSource: ctx.pinnedBatch, ...(scan.gitHead !== undefined ? { gitHead: scan.gitHead } : {}), batchTimeoutSeconds: Number(options.batchTimeout ?? DEFAULT_BATCH_TIMEOUT_SECONDS) });
  const firstError = run.outcomes.map(item => item.outcome.error).find(Boolean);
  if (!ctx.pinnedBatch && count && !ran.size && run.outcomes.length) throw new Error(`No batch could run${firstError ? `: ${firstError}` : "."}`);
  for (const item of run.outcomes) if (!item.outcome.reviewed && item.outcome.error && item.outcome.threadId === undefined) deps.err(`batch ${item.batch.index + 1}: ${item.outcome.error}`);

  const refusedBatchesInitial = run.failures.filter(item => item.cause === "provider_refusal").length;
  let refusedBatches = refusedBatchesInitial;
  let refusedRerun: RefusedRerunSummary | undefined;
  // A re-run is one more pass over the refused units, once. Not after an interrupt, the deadline or an exhausted budget.
  const fallback = refusedBatchesInitial > 0 && !run.interrupted && ctx.interrupt?.requested() !== true ? resolveRefusalFallback(options) : undefined;
  const remainingBudget = Math.max(0, budget - run.spentUsd);
  if (fallback && remainingBudget >= MIN_BATCH_BUDGET_USD && deps.now().getTime() < ctx.deadline) {
    const ownersOf = ownersOfFile(options.codeowners);
    const fallbackCtx: PassContext = { ...ctx, options: { ...options, model: fallback.model, ...(fallback.provider ? { provider: fallback.provider } : {}) } };
    const result = await rerunRefusedBatches({ scanId: scan.id, batchSize: scan.batchSize, ledger, remainingBudget, deadline: ctx.deadline, concurrency: concurrency.value, ...retryInput(options), sleep: deps.sleep, log: deps.err, shardOf: moduleShardOf(resolved.folder), ...(ownersOf ? { ownersOf } : {}), fallback, shouldStop: () => ctx.interrupt?.requested() === true, record: unitRecord(scanModelLabel(fallbackCtx.options), fallbackCtx.options, resolved.roots), runBatch: (batch, _runTotal, batchBudget) => runOneBatch(fallbackCtx, batch, scanTotal, batchBudget), total: scanTotal });
    if (result) {
      refusedRerun = result.refusedRerun;
      refusedBatches = result.refusedBatches;
      const merged = mergeRefusedRerunOutcomes(run, result.rerun);
      run = { ...run, ...merged, outcomes: run.outcomes.concat(result.rerun.outcomes), spentUsd: run.spentUsd + result.rerun.spentUsd, perBatch: run.perBatch.concat(result.rerun.perBatch), ceilingHits: run.ceilingHits.concat(result.rerun.ceilingHits) };
    }
  }

  // Units a thread of this run finished without opening get one more pass in fresh threads, while budget and time last.
  let unopenedRerun: UnopenedRerunSummary | undefined;
  if (!ctx.pinnedBatch && workerMode.kind === "inline" && coverageRounds(options) > 0 && !run.interrupted && !run.budgetHit && !run.timedOut && ctx.interrupt?.requested() !== true && Math.max(0, budget - run.spentUsd) >= MIN_BATCH_BUDGET_USD && deps.now().getTime() < ctx.deadline) {
    const ownersOf = ownersOfFile(options.codeowners);
    const result = await rerunUnopenedUnits({ scanId: scan.id, batchSize: scan.batchSize, ledger, threadIds: new Set(ran.keys()), remainingBudget: Math.max(0, budget - run.spentUsd), deadline: ctx.deadline, concurrency: concurrency.value, ...retryInput(options), sleep: deps.sleep, log: deps.err, shardOf: moduleShardOf(resolved.folder), ...(ownersOf ? { ownersOf } : {}), shouldStop: () => ctx.interrupt?.requested() === true, record: unitRecord(scanModelLabel(options), options, resolved.roots), runBatch: (batch, batchBudget) => runOneBatch(ctx, batch, scanTotal, batchBudget), total: scanTotal });
    if (result) { unopenedRerun = result.summary; run = mergeRerun(run, result.rerun); deps.err(`the extra pass reviewed ${result.summary.reviewedUnits} of ${result.summary.units} unit${result.summary.units === 1 ? "" : "s"} not opened before`); }
  }

  const units = ledger.units(scan.id);
  const summary = summarizeCoverage(scan.id, units);
  const fileCoverage = fileCoverageOf([...ran.values()], coverageRounds(options));
  const children = summarizeChildren([...ran.values()].map(pass => pass.children));
  // Files of a thread that finished and were never opened: their units are pending ("not opened"), and the sentence says so.
  const neverOpened = coverageRounds(options) > 0 ? neverOpenedCount([...ran.values()]) : 0;
  const omittedPrPaths = ctx.omittedPrPaths ?? [];
  const omittedNote = omittedPrPaths.length ? `; ${omittedPrPaths.length} changed file${omittedPrPaths.length === 1 ? "" : "s"} outside the reviewable scope` : "";
  const statement = `${coverageSentence(summary)}${omittedNote}${neverOpened ? `; ${neverOpened} file${neverOpened === 1 ? "" : "s"} never opened` : ""}${refusalStatementTail(refusedBatchesInitial, refusedBatches, refusedRerun)}`;
  const failures = run.failures.length ? run.failures.map(item => item.message) : run.outcomes.filter(item => !item.outcome.reviewed && item.outcome.failed && item.outcome.failure?.cause !== "provider_refusal").map(item => item.outcome.error ?? "no reason given");
  const batchIds = new Set(units.map(unit => unit.batch));
  const summaryBatches = { total: batchIds.size, reviewed: batchIds.size - new Set(units.filter(unit => unit.status === "pending" || unit.status === "claimed").map(unit => unit.batch)).size };
  const unresolvedRuns = new Set(run.outcomes.filter(item => item.outcome.durable === "pending").map(item => item.outcome.threadId));
  const reservedSourceSpend = unresolvedRuns.size > 0;
  const reservedUsd = reservedSourceSpend ? ledger.activeLeases(scan.id).filter(lease => unresolvedRuns.has(lease.pinnedRunId)).reduce((sum, lease) => sum + lease.budgetShareUsd, 0) : 0;
  const hint: ResumeHint | undefined = reservedSourceSpend ? undefined : resumeHint(resolved.label, summary, { budgetHit: run.budgetHit, budgetUsd: budget, spentUsd: run.spentUsd, ...(run.tooSmall ? { tooSmall: run.tooSmall } : {}), ceilingBatches: run.ceilingHits, batchCeilingUsd: run.batchCeilingUsd, batches: { reviewed: summaryBatches.reviewed, total: summaryBatches.total }, timedOut: run.timedOut, timeoutSeconds: ctx.timeoutSeconds, timeoutExplicit: ctx.timeoutExplicit, failures, scanSpentUsd: ledger.getScan(scan.id)?.spentUsd, failedAll: run.outcomes.length > 0 && run.outcomes.every(item => !item.outcome.reviewed && item.outcome.failed && !item.outcome.interrupted), ...(run.interrupted ? { interrupted: true, signal: ctx.interrupt?.signal() ?? "an interrupt signal" } : {}), ...(setup.resumed ? { resumed: true } : {}), ...(setup.resumed || count !== summaryBatches.total ? { run: runBatchTally(setup.batches, units) } : {}), unreached: units.filter(unit => unit.status === "pending" || unit.status === "claimed").map(unit => ({ kind: unit.kind, path: unit.path, ...(unit.startLine !== undefined ? { startLine: unit.startLine } : {}), ...(unit.name ? { name: unit.name } : {}), ...(unit.files ? { files: unit.files } : {}), batch: unit.batch + 1, ...(unit.reason ? { reason: unit.reason } : {}) })) }, attachedResumeArgs(options, ctx.pinnedBatch));
  const unitResults = ledger.unitResults(scan.id).map(row => ({
    unitId: row.unitId, attempt: row.attempt, outcome: row.outcome, model: row.model, settingsHash: row.settingsHash, findingIds: row.findingIds,
    ...(row.costUsd !== undefined ? { costUsd: row.costUsd } : {}), ...(row.failureCause ? { failureCause: row.failureCause } : {}), ...(row.error ? { error: row.error } : {}),
    ...(row.threadId ? { threadId: row.threadId } : {}), startedAt: row.startedAt, finishedAt: row.finishedAt,
  }));
  const coverage = { ...coverageReport(summary, statement, units, { retried: run.retried, failures: run.failures, retriesAllowed: run.retriesAllowed, budget: { totalUsd: budget, spentUsd: reservedSourceSpend ? run.perBatch.reduce((sum, batch) => sum + (batch.spentUsd ?? 0), 0) : run.spentUsd, reservedUsd, batchCeilingUsd: run.batchCeilingUsd, perBatch: run.perBatch }, ...(fileCoverage ? { files: fileCoverage } : {}) }), ...(unopenedRerun ? { unopenedRerun } : {}), ...(refusedRerun ? { refusedRerun } : {}), ...(refusedBatches ? { refusedBatches } : {}), ...(hint ? { resume: hint.command, stoppedBy: hint.stoppedBy, stopStatus: hint.status } : {}),
    ...(children ? { children: childTotals(children) } : {}),
    ...(unitResults.length ? { unitResults } : {}),
    batchRuns: summarizeBatchRuns(setup.batches, batchRuns, units, id => ran.get(id)?.children.length, Boolean(children)),
  };
  // Findings of every thread of this scan, including the threads an earlier run started and partial batches.
  const threadIds = ledger.getScan(scan.id)?.threadIds ?? [...ran.keys()];
  let readThreads = 0;
  const pinnedReports = new Map<string, ScanReport>();
  if (omittedPrPaths.length) for (const [id, pass] of ran) pinnedReports.set(id, pass.stored);
  const { stored, merged } = await withHeartbeat(deps.err, () => `reading the findings of the scan's threads (${readThreads} read of ${threadIds.length})`, () => mergeScanFindings({ ledger, scan, known: ran, load: async id => {
    readThreads++;
    if (ctx.pinnedBatch) {
      try {
        const report = retainedScanSnapshot(id, options.dbPath);
        pinnedReports.set(id, report);
        return report;
      } catch { /* Older scans may live in a connected engine. */ }
    }
    const report = await deps.loadReport(await ctx.openClient(), id);
    if (ctx.pinnedBatch) pinnedReports.set(id, report);
    return report;
  }, roots: resolved.roots, dedupe: options.dedupe !== false, err: deps.err }));
  const priorPinnedCoverage = setup.resumed && ctx.pinnedBatch
    ? savedPinnedCoverage(pinnedReports, units, unitResults, coverageRounds(options)) : undefined;
  const changedError = await unexpectedChanges(deps, resolved.folder, before);
  if (changedError) deps.err(changedError);

  const partialCoverage = omittedPrPaths.length ? savedPinnedCoverage(pinnedReports, units, unitResults, coverageRounds(options),
    [...units.flatMap(unit => unit.files ?? [unit.path]), ...omittedPrPaths]) : undefined;
  const reportedCoverage = partialCoverage ?? priorPinnedCoverage ?? fileCoverage;
  const batchCoverage = { ...coverage, ...priorPinnedCoverage,
    ...(partialCoverage ? { complete: false, files: partialCoverage } : {}),
  };

  const customLeads = ctx.prePass?.leads.filter(lead => lead.ruleSource === "custom") ?? [];
  const results = [...ran.values()];
  const cost = results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0);
  const attemptsComplete = [...batchRuns.values()].every(stats => stats.attempts === stats.threadIds.length);
  const costKnown = attemptsComplete && (results.length > 0 || (ctx.pinnedBatch && count === 0))
    && results.every(result => result.costUsd !== undefined);
  const failed = (results.length > 0 && results.every(result => (result.done.failed && !result.budgetExhausted && !result.timedOut && !result.interrupted) || (result.done.claimBlocked && !result.interrupted))) || changedError !== undefined
    || (ctx.pinnedBatch === true && run.outcomes.length > 0 && run.outcomes.every(item => item.outcome.failed && !item.outcome.interrupted));
  const lead = results.reduce<PassResult | undefined>((best, result) => (!best || result.stored.findings.length > best.stored.findings.length ? result : best), undefined);
  const hardError = results.map(result => (!result.budgetExhausted && !result.timedOut && !result.interrupted ? result.done.error : undefined)).find(Boolean);
  const failure = scanFailure({ failed, changedError, budgetExhausted: run.budgetHit, timedOut: run.timedOut, batchFailures: run.failures, hardError, ceilingHits: run.ceilingHits });
  for (const item of run.retried) if (!item.recovered) deps.err(`batch ${item.batch}: still failing after ${item.attempts - 1} ${item.attempts === 2 ? "retry" : "retries"}`);
  const receiptModel = results[0]?.stored.sourceReview?.model;
  const measuredModel = receiptModel && results.every(result => result.stored.sourceReview?.model === receiptModel) ? receiptModel : undefined;
  const usage = usageOf(results, measuredModel ?? scanModelLabel(options), ledger.getScan(scan.id)?.spentUsd, batchTally(units), attemptsComplete);
  if (ctx.pinnedBatch && count === 0) { usage.costComplete = true; usage.tokensComplete = true; }
  const outcome: ScanOutcome = {
    target: resolved.reportTarget, roots: resolved.roots, threadId: threadIds[0] ?? "none", startedAt, completedAt: deps.now().toISOString(), budgetUsd: budget,
    ...(costKnown ? { costUsd: cost } : {}), usage, ...(attemptsComplete && measuredTokens(results) !== undefined ? { tokens: measuredTokens(results) } : {}), budgetExhausted: run.budgetHit, ...(run.timedOut ? { timedOut: true } : {}), ...(run.interrupted ? { interrupted: true } : {}), failed, ...(options.allowPartial ? { allowPartial: true } : {}),
    ...(changedError ? { error: changedError } : failed && hardError ? { error: hardError } : {}), ...(failure ? { failure } : {}),
    // The thread's own summary can say it covered everything; the ledger's account comes first.
    summary: `Coverage: ${statement}.${hint ? ` ${hint.sentence}` : ""}${lead?.done.reply ? `\n\n${lead.done.reply}` : ""}`,
    coverage: { ...batchCoverage, ...(ctx.worktreeSource?.worktreeDigest ? { pinnedWorktree: { head: ctx.worktreeSource.head, digest: ctx.worktreeSource.worktreeDigest } } : {}), ...(scan.gitBase && scan.gitHead ? { pinnedDiff: { base: scan.gitBase, head: scan.gitHead } } : {}), ...batchPrepass(stored), ...batchPolicy(stored, ctx.pinnedBatch ? ctx.steering.policies : [], batchCoverage) }, ...(children ? { children } : {}), ...(threadIds.length > 1 ? { threadIds } : {}),
    ...(customLeads.length ? { customLeads } : {}),
    ...ctx.extras,
  };
  const base = stored[0] ?? emptyStoredReport(startedAt);
  await writeReport(outcome, merged, { ...base, findings: merged }, `0-scan-${threadIds[0] ?? scan.id}`, options, deps);
  noteKnown(outcome, merged, deps);
  if (failure && !failure.cause.startsWith("budget") && failure.cause !== "timeout" && failure.cause !== "batch_ceiling") deps.err(`scan ${failed ? "failed" : "stopped early"}: ${failure.message}`);
  if (reportedCoverage) deps.err(`opened ${reportedCoverage.opened} of ${reportedCoverage.inScope} source files${reportedCoverage.rounds.used ? ` after ${reportedCoverage.rounds.used} follow-up round${reportedCoverage.rounds.used === 1 ? "" : "s"}` : ""}`);
  deps.err(`${totalsLine(scanTotals(outcome, merged))}; ${statement}${hint ? `\n${hint.text}` : ""}\nUsage: ${count} batch${count === 1 ? "" : "es"} in this run, cost ${costKnown ? `$${cost.toFixed(4)}` : "unknown"}${childLine(children)}`);
  const code = scanExitCode(outcome, merged, options.failOn as typeof SEVERITIES[number] | undefined);
  if (code !== 0) process.exitCode = code;
  if (reservedSourceSpend) deps.err("A committed-source batch has unresolved spend. Its budget reservation remains held.");
  else deps.err(spendLine({ commandUsd: run.spentUsd, budgetUsd: budget, scanUsd: ledger.getScan(scan.id)?.spentUsd, reviewed: summaryBatches.reviewed, total: summaryBatches.total, elapsedSeconds: (deps.now().getTime() - Date.parse(startedAt)) / 1000, exit: exitMeaning({ code: run.interrupted ? 0 : code, signal: run.interrupted ? ctx.interrupt?.signal() : undefined, notReviewed: summaryBatches.total - summaryBatches.reviewed, total: summaryBatches.total }) }));
  const status = stopStatusOf({ complete: summary.complete, interrupted: run.interrupted, budgetHit: run.budgetHit, tooSmall: run.tooSmall !== undefined, timedOut: run.timedOut, ceilingBatches: run.ceilingHits, failures });
  try { ledger.setStatus(scan.id, status); } catch { /* the ledger status is a label; the report already carries it */ }
  // Last line of the run, printed once the console is gone: what happened and the exact next command.
  if (run.interrupted) return [interruptLine({ reviewed: summaryBatches.reviewed, total: summaryBatches.total, spentUsd: run.spentUsd, budgetUsd: budget, command: resumeCommand(resolved.label, scan.id, attachedResumeArgs(options, ctx.pinnedBatch)) })];
  return hint ? [hint.command] : [];
}

/** The part of a resolved tier the report carries. */
const tierInfo = ({ settings: _settings, file: _file, ...info }: ResolvedTier) => info;

/** On stderr: how many findings are new, already known and confirmed independently. */
function noteKnown(outcome: ScanOutcome, merged: Parameters<typeof markKnown>[1], deps: Pick<ScanDeps, "err">): void {
  const { summary } = markKnown(outcome, merged);
  if (!summary) return;
  const { new: fresh, alreadyKnown, confirmedIndependently } = summary.findings;
  deps.err(`known findings: ${fresh} new, ${alreadyKnown} already known (${confirmedIndependently} confirmed independently)${summary.hidden ? `; ${summary.hidden} hidden by --only-new` : ""}`);
}

/** The tier map for this target: which tier applies, or undefined when no tier map exists. Says on stderr which tier applied and why. */
async function pickTier(resolved: ResolvedTarget, target: string, options: ScanOptions, deps: ScanDeps): Promise<ResolvedTier | undefined> {
  const map = loadTierMap(options.tiers, homeStateDir());
  if (!map) return undefined;
  const isUrl = GIT_TARGET.test(target.trim());
  const remote = isUrl ? target.trim() : await (deps.gitRemote ?? defaultScanDeps.gitRemote!)(resolved.folder);
  const repo = repoIdentifier(remote);
  const path = isUrl ? undefined : realPath(resolved.folder).replace(/\\/g, "/");
  // A tier file that sits inside the scanned folder can be edited by the change under review.
  if (options.tiers && !isUrl) {
    const root = `${realPath(resolved.folder).replace(/\\/g, "/").replace(/\/+$/, "")}/`;
    if (realPath(resolve(options.tiers)).replace(/\\/g, "/").startsWith(root)) deps.err(`warning: --tiers ${options.tiers} is inside the folder being scanned. Whoever can change that folder can change its tier. In CI read the tier file from the base branch or a separate checkout.`);
  }
  return resolveTier(map, { ...(repo ? { repo } : {}), ...(path ? { path } : {}) });
}

/** The pre-pass as the main scan runs it: main's isolation arguments, and the warning when --repo-ignores lets the folder's own ignore files in. */
async function runPrePassFor(deps: ScanDeps, folder: string, options: ScanOptions, skipped?: PrePassSkip[], signal?: AbortSignal): Promise<PrePassLeads | undefined> {
  if (options.repoIgnores) deps.err("warning: --repo-ignores makes the pre-pass scanners read configuration and ignore files from the scanned folder (.foxguard.yml, .semgrepignore, .gitleaks.toml, .gitleaksignore, .trivyignore, osv-scanner.toml, .checkov.yaml). A change under review can use them to hide findings. Inline suppressions such as gitleaks:allow, nosemgrep and trivy:ignore apply with or without this flag.");
  const scanners = parseScannerList(options.scanner);
  const rules = resolveRulePaths(options.rules);
  const extra = signal ? { ...prePassExtras(options, skipped), signal } : prePassExtras(options, skipped);
  return extra ? deps.prePass(folder, scanners, rules, extra) : rules.length ? deps.prePass(folder, scanners, rules) : deps.prePass(folder, scanners);
}

/** A tier that runs the pattern scanners only: no console, no model. The leads become findings that say so. */
export async function runPrePassOnly(resolved: ResolvedTarget, options: ScanOptions, deps: ScanDeps, scope: string[] | undefined, extras: Partial<ScanOutcome>, startedAt: string, noModel = false): Promise<number | undefined> {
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
  const code = scanExitCode(outcome, findings, options.failOn as typeof SEVERITIES[number] | undefined);
  if (code !== 0) process.exitCode = code;
  return undefined;
}

/** Flags that only make sense for a folder or repository scan; a target scan refuses them rather than ignore them. */
const FOLDER_ONLY = ["codeowners", "diff", "onlyFiles", "rules", "policy", "orgPolicy", "context", "businessContext", "known", "tiers", "resume", "rescan", "rescanUnits", "coverage", "plan", "minCoverage", "triage", "triageBudget", "triageSkipHighRisk"] as const;

function validateTargetScan(target: string | undefined, options: ScanOptions): void {
  if (options.targetUrl === undefined) throw new UsageError("--scanner nuclei tests a running app: add --target-url <url>.");
  if ((options.scanner ?? []).flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean).join() !== "nuclei") throw new UsageError("--target-url needs --scanner nuclei, and no other scanner.");
  if (target?.trim()) throw new UsageError("--target-url replaces the folder or git URL: give one or the other.");
  if (!options.scopeFile && options.acknowledgeHost === undefined) throw new UsageError("Name what you may test: pass --scope-file <file> (one host per line) or --acknowledge-host <host>.");
  const given = FOLDER_ONLY.filter(name => { const value = (options as unknown as Record<string, unknown>)[name]; return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false; });
  if (given.length) throw new UsageError(`--target-url does not take ${given.map(name => `--${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`).join(", ")}.`);
  if (!(FORMATS as readonly string[]).includes(options.format)) throw new UsageError(`--format must be one of: ${FORMATS.join(", ")}.`);
  if (options.format === "pdf" && !options.output) throw new UsageError("PDF is binary; supply -o <file>.");
}

/** `--scanner nuclei --target-url`: Nuclei, run by you against one named target. No model, no request from 0 itself. */
async function runTargetScan(target: string | undefined, options: ScanOptions, deps: ScanDeps): Promise<void> {
  validateTargetScan(target, options);
  scanTelemetry.started = true;
  const startedAt = deps.now().toISOString();
  const typedConcurrency = options.explicit?.includes("concurrency") || (options.concurrency !== undefined && options.concurrency !== "1");
  const timeout = Number(options.timeout ?? DEFAULT_TIMEOUT_SECONDS);
  let run: NucleiTargetRun;
  try {
    run = await (deps.nucleiTarget ?? defaultScanDeps.nucleiTarget!)({
      targetUrl: options.targetUrl!, ...(options.scopeFile ? { scopeFile: options.scopeFile } : {}), ...(options.acknowledgeHost !== undefined ? { acknowledgeHost: options.acknowledgeHost } : {}),
      ...(wholeNumber(options.rateLimit, "--rate-limit") !== undefined ? { rateLimit: wholeNumber(options.rateLimit, "--rate-limit")! } : {}),
      ...(typedConcurrency ? { concurrency: wholeNumber(options.concurrency, "--concurrency")! } : {}),
      ...(options.templates ? { templates: options.templates } : {}), ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutSeconds: timeout } : {}),
    });
  } catch (error) {
    if (error instanceof UsageError) throw error;
    // A refused target, a missing Nuclei and a bad template path are all things the person fixes on the command line.
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const at = deps.now();
  const excluded = "intrusive, dos and fuzz templates excluded";
  const summary = `Nuclei ${run.version ?? ""} run by you against ${run.target.url}: ${run.findings.length} result${run.findings.length === 1 ? "" : "s"}. Scope: ${run.scope}. ${run.rateLimit} requests per second, ${run.concurrency} templates at once, ${excluded}, no out-of-band callbacks. 0 sent no request itself and no model reviewed the results.`.replace("Nuclei  run", "Nuclei run");
  const base = { target: `nuclei:${run.target.host}`, threadId: "none", startedAt, completedAt: at.toISOString(), budgetUsd: 0, budgetExhausted: false, failed: false, summary };
  const outcome: ScanOutcome = base;
  const findings = leadsToFindings(run.findings, at);
  await writeReport(outcome, findings, { ...emptyStoredReport(startedAt), findings }, "0-scan-nuclei", options, deps);
  if (run.jsonl.trim()) {
    try {
      const saved = (deps.saveTargetFindings ?? defaultScanDeps.saveTargetFindings!)(run.jsonl, options.dbPath);
      deps.err(`${saved.findings} finding${saved.findings === 1 ? "" : "s"} saved for triage (unverified imports, scan ${saved.scanId.slice(0, 18)}).`);
    } catch (error) {
      const file = `nuclei-results-${at.toISOString().replace(/[:.]/g, "-")}.jsonl`;
      deps.writeBytes(file, new TextEncoder().encode(run.jsonl));
      deps.err(`warning: the findings were not saved (${error instanceof Error ? error.message : String(error)}). Nuclei's results are in ${file}; import them with: 0security findings import ${file}`);
    }
  }
  deps.err(`${findings.length} finding${findings.length === 1 ? "" : "s"} from Nuclei, not reviewed by a model`);
  const code = scanExitCode(outcome, findings, options.failOn as typeof SEVERITIES[number] | undefined);
  if (code !== 0) process.exitCode = code;
}

export async function runScan(target: string | undefined, options: ScanOptions, deps: ScanDeps = defaultScanDeps): Promise<void> {
  const startedAt = Date.now();
  scanTelemetry = { started: false, errored: false, findings: 0 };
  try { await runScanCore(target, options, deps); }
  finally { reportScanFinished(target, options, Date.now() - startedAt); }
}

async function runScanCore(target: string | undefined, options: ScanOptions, deps: ScanDeps): Promise<void> {
  if (options.targetUrl !== undefined || (options.scanner ?? []).some(value => value.split(",").some(id => id.trim() === "nuclei"))) {
    try { await runTargetScan(target, options, deps); }
    catch (error) { scanTelemetry.errored = true; scanTelemetry.cause = scanCauseOfError(error); finishWithError(error, { err: deps.err }, options.format === "json"); }
    return;
  }
  let resolved: ResolvedTarget | undefined;
  let client: ConsoleClient | undefined;
  let stopConsole: (() => void) | undefined;
  let batched: BatchedSetup | undefined;
  let interrupt: Interrupt | undefined;
  let tail: string[] = [];
  try {
    validate(target, options);
    // Opt in to the executed PoC: the flag or the setting becomes ZERO_POC_IMAGE, which the console this scan starts inherits.
    const pocImage = applyPocImage(options.pocImage, loadSettings().executedPocImage);
    if (pocImage) deps.err("Executed PoC is on: high and critical findings get their proof of concept run in a container with the network off.");
    if (options.useEngineRules && !remoteWorkspacePath(target, options)) throw new UsageError("--use-engine-rules is for an engine-only checkout.");
    const remoteWorkspace = !GIT_TARGET.test(target?.trim() ?? "") && remoteWorkspacePath(target, options); if (remoteWorkspace) { await scanRemoteWorkspace(remoteWorkspace, options, deps, scanModelField(options), writeReport, runBatchedScan); return; }
    resolved = await resolveScanTarget(target?.trim() ? target : ".", deps);
    const recovered = resumeStandalonePiReview(resolved, options);
    if (recovered) {
      const { outcome, merged, report } = recovered;
      await writeReport(outcome, merged, report, `0-scan-${outcome.threadId}`, options, deps, true);
      const code = scanExitCode(outcome, merged, options.failOn as typeof SEVERITIES[number] | undefined);
      if (code !== 0) process.exitCode = code;
      return;
    }
    // The operator's tier map decides budget, batches and skill unless a flag was typed, and may skip the scan.
    let tier: ResolvedTier | undefined;
    if (options.coverage === undefined && !options.proposeMatchers) {
      tier = await pickTier(resolved, target?.trim() || ".", options, deps);
      if (tier) {
        const applied = applyTierSettings(options, tier, explicitFlags(options));
        options = options.centralGuard ? options.centralGuard(applied.options) : applied.options;
        deps.err(`${tierSentence(tier)}: ${settingsSentence(tier)}`);
        for (const note of applied.notes) deps.err(note);
        if (tier.prepassOnly && options.prepass === "off") throw new UsageError(`tier ${tier.name} runs the pattern scanners only; drop --prepass off.`);
      }
    }
    if (options.evaluationSheet !== undefined) {
      // A sheet written into the scanned folder would change the code it describes.
      const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };
      const sheet = real(options.evaluationSheet), root = real(resolved.folder);
      if (sheet === root || sheet.startsWith(`${root}/`) || sheet.startsWith(`${root}\\`)) throw new UsageError("Choose an evaluation sheet folder outside the scanned folder.");
    }
    if (options.proposeMatchers) { await runProposeMatchers(resolved.folder, deps.proposeMatchers, deps.err); return; }
    if (options.plan) { await printPlan(resolved, options, deps, tier ? tierInfo(tier) : undefined); return; }
    if (options.coverage !== undefined) { await printCoverage(resolved, options, deps, deps.openLedger ?? defaultScanDeps.openLedger!); return; }
    const known: KnownSet | undefined = options.known?.length ? loadKnown(options.known, resolved.roots) : undefined;
    if (known) deps.err(`known: ${known.items.length} item${known.items.length === 1 ? "" : "s"} from ${known.tools.join(", ") || "the given files"}; the scan is told to look for what they missed`);
    // Read before any model starts, so a bad file stops the scan before it costs anything. A file named with --business-context
    // wins over the findingsContext setting; rules for specific repositories match --repository or the folder's git remote.
    const loadedContext = await loadContextFor({ ...(options.businessContext !== undefined ? { context: options.businessContext } : {}), ...(options.repository ? { repository: options.repository } : {}) }, { folder: resolved.folder, detect: async folder => repoIdentifier(await (deps.gitRemote ?? defaultScanDeps.gitRemote!)(folder)) });
    const businessContext = loadedContext?.context;
    const declaredScope = loadScope(resolved.folder, options, deps.err);
    const declaredSuppressions = loadSuppressions(resolved.folder, options, deps.err);
    if (declaredSuppressions) deps.err(`suppressions: ${declaredSuppressions.entries.length} entr${declaredSuppressions.entries.length === 1 ? "y" : "ies"} from ${declaredSuppressions.source}; findings an active entry covers stay in the report with the reason and are left out of the counts and --fail-on`);
    const extras: Partial<ScanOutcome> = {
      ...(declaredSuppressions ? { suppressions: declaredSuppressions } : {}),
      ...(businessContext ? { businessContext, ...(loadedContext?.repository ? { businessRepository: loadedContext.repository } : {}) } : {}),
      ...(declaredScope ? { scope: declaredScope, ...(options.scopeSarif === "suppress" ? { scopeSarifSuppress: true } : {}) } : {}),
      ...(tier ? { tier: tierInfo(tier), ...(options.failOnSkip ? { failOnSkip: true } : {}) } : {}),
      ...(known ? { known: { items: known.items, tools: known.tools, ...(options.onlyNew ? { onlyNew: true } : {}) } } : {}),
    };
    if (tier?.skipped) {
      // A scan that did not run says so, in every format, and exits 0 unless --fail-on-skip.
      const at = deps.now().toISOString();
      deps.err(`skipped by tier ${tier.name}${tier.reason ? `: ${tier.reason}` : ""}`);
      const outcome: ScanOutcome = { target: resolved.reportTarget, roots: resolved.roots, threadId: "none", startedAt: at, completedAt: at, budgetUsd: Number(options.budget), budgetExhausted: false, failed: false, summary: `skipped by tier ${tier.name}${tier.reason ? `: ${tier.reason}` : ""}`, ...extras };
      await writeReport(outcome, [], emptyStoredReport(at), "0-scan-skipped", options, deps);
      const code = scanExitCode(outcome, [], undefined);
      if (code !== 0) process.exitCode = code;
      return;
    }
    const steering = loadSteering(resolved.folder, options, deps.err);
    checkMatchers(resolved.folder, options, deps.err);
    if (businessContext) steering.context.push(businessContextSteering(businessContext, loadedContext?.repository));
    if (steering.policies.length && options.skill === "scan") options = { ...options, skill: POLICY_SKILL };
    if (deps.resolveSkill) options = { ...options, skill: deps.resolveSkill(options.skill) };
    const budget = Number(options.budget);
    const total = Number(options.passes);
    const startedAt = deps.now().toISOString();
    const before = await deps.changedFiles(resolved.folder);
    const scope = await scanScope(resolved.folder, resolved.label, options, deps.diffFiles);
    let connecting: Promise<ConsoleClient> | undefined;
    const openClient = () => connecting ??= connect(options, deps).then(result => { client = result.client; stopConsole = result.stop; return client; });
    const selectBatchSource = () => selectPinnedBatchSource(resolved!.folder, options, scope, before?.size, steering, deps, total === 1 && !pocImage, () => supportsAttachedPrDeletionBatches(openClient));
    const emptyBatch = options.diff && scope?.length === 0 && options.batches === "on" ? await selectBatchSource() : undefined;
    const emptyMirroredPr = scope?.length === 0 && !pocImage && !tier?.prepassOnly
      ? await captureEmptyMirroredPr(resolved.folder, options, openClient) : undefined;
    if (options.diff && scope?.length === 0 && options.resume === undefined && !emptyMirroredPr && !(emptyBatch?.preferPinnedBatches && emptyBatch.localDiff?.deletedPaths.length)) {
      if (options.skill === "pr-diff-review" && before !== undefined && options.prepass !== "only" && !tier?.prepassOnly) {
        const bounded = await tryPiSourceReview({
          options, deps, resolved, model: scanModelField(options).model, budget, startedAt, extras, scope, steering,
          eligible: true, directoryEligible: false, allowUnrelatedChanges: before.size > 0,
          runPrePass: (folder, signal) => runPrePassFor(deps, folder, options, undefined, signal),
        });
        if (bounded.review) {
          const { outcome, merged, report } = bounded.review;
          scanTelemetry.started = true;
          await writeReport(outcome, merged, report, `0-scan-${outcome.threadId}`, options, deps);
          deps.err(`${outcome.summary} ${totalsLine(scanTotals(outcome, merged))}`);
          const code = bounded.interruptExitCode ?? scanExitCode(outcome, merged, options.failOn as typeof SEVERITIES[number] | undefined);
          if (code !== 0) process.exitCode = code;
          return;
        }
      }
      const outcome = await emptyDiffScanOutcome(resolved, options.diff, options.skill, startedAt, budget, deps.err);
      if (options.allowPartial) outcome.allowPartial = true;
      await writeReport(outcome, [], emptyStoredReport(startedAt), "0-scan-empty", options, deps);
      const code = scanExitCode(outcome, [], undefined);
      if (code !== 0) process.exitCode = code;
      return;
    }
    if (tier?.prepassOnly) { await runPrePassOnly(resolved, options, deps, scope, extras, startedAt); return; }
    if (refuseBelowMinCoverage(resolved.folder, scope, options.minCoverage, deps.err, matcherFlags(options))) { process.exitCode = 1; return; } // --min-coverage: before any model call; --plan prints the facts without it.
    // An empty pinned PR and a settled resume need no model.
    if (options.resume === undefined && await noModelAndNoConsole(options, deps)) {
      if (options.skill === "pr-diff-review" && options.allowPartial && !pocImage && options.prepass !== "only") {
        const bounded = await tryPiSourceReview({
          options, deps, resolved, budget, startedAt, extras, scope, steering, modelFreeOnly: true,
          eligible: before !== undefined, allowUnrelatedChanges: Boolean(before?.size),
          runPrePass: (folder, signal) => runPrePassFor(deps, folder, options, undefined, signal),
        });
        if (bounded.review) {
          const { outcome, merged, report } = bounded.review;
          scanTelemetry.started = true;
          await writeReport(outcome, merged, report, "0-scan-empty", options, deps);
          deps.err(outcome.summary ?? "No reviewable files in the pinned PR.");
          return;
        }
      }
      await runNoModel({ resolved, options, deps, scope, extras, startedAt, telemetry: scanTelemetry, prePassOnly: runPrePassOnly });
      return;
    }
    // A folder with more entry points than one thread takes is reviewed in batches, each with a ledger row (docs: Large repositories).
    const { workbenchSource, localDiff, pinnedBase, sourceHead: batchSourceHead, worktreeBatch, preferPinnedBatches } =
      emptyBatch ?? await selectBatchSource();
    const sourceHead = emptyMirroredPr?.head ?? batchSourceHead;
    const localDeletions = preferPinnedBatches ? localDiff?.deletedPaths : undefined;
    const omittedPrPaths = preferPinnedBatches ? workbenchSource?.omittedPaths ?? localDiff?.omittedPaths : undefined;
    const omitted = new Set(omittedPrPaths);
    const batchScope = localDeletions?.length || omitted.size
      ? [...scope!.filter(path => !omitted.has(path)), ...(localDeletions ?? [])] : scope;
    const manifestHead = workbenchSource?.head ?? (localDeletions?.length ? localDiff?.head : undefined);
    const batchSettingsKey = () => pinnedBatchSettings(steering, options, batchScope, Boolean(workbenchSource), worktreeBatch, known, omittedPrPaths);
    batched = await planBatchedScan({
      pinnedSource: preferPinnedBatches, pinnedBase, pinnedSettingsKey: batchSettingsKey(), ...(preferPinnedBatches && options.resume !== undefined && (options.computer || options.engineUrl) ? { recoverAttached: setup => recoverAttachedBatchReceipts({ options, resolved: resolved!, deps, openClient, deadline: Date.now() + scanTimeout({ timeout: options.timeout, batches: 1 }).seconds * 1000 }, setup) } : {}),
      folder: resolved.folder, ...(options.codeowners ? { codeowners: options.codeowners } : {}), label: resolved.label, mode: options.batches ?? "auto", batchSize: Number(options.batchSize ?? DEFAULT_BATCH_SIZE), ...(options.resume !== undefined ? { resume: options.resume } : {}), ...rescanPlan(options, scanModelLabel(options)),
      ...(options.force ? { force: true } : {}), budgetUsd: budget, passes: total, singleThread: !preferPinnedBatches && keepsOneThread(options.skill), matchers: matcherFlags(options), ...(batchScope ? { scope: batchScope } : {}), ...(options.dbPath ? { dbPath: options.dbPath } : {}),
      openLedger: deps.openLedger ?? defaultScanDeps.openLedger!, gitHead: manifestHead ? async () => manifestHead : deps.gitHead ?? defaultScanDeps.gitHead!, pinnedManifestPaths: workbenchSource?.paths ?? worktreeBatch?.files.map(file => file.path) ?? (localDiff?.sizes && preferPinnedBatches ? batchScope : undefined), worktreeSource: worktreeBatch, pinnedManifestSizes: workbenchSource?.sizes ?? (localDeletions?.length ? localDiff?.sizes : undefined), pinnedDeletedPaths: workbenchSource?.deletedPaths ?? localDeletions, err: deps.err,
    });
    const canReadSettledBatchReceipts = batched?.scan.executionMode === "pinned-source" && batched.batches.length === 0;
    if (options.resume !== undefined && !canReadSettledBatchReceipts && await noModelAndNoConsole(options, deps)) {
      await runNoModel({ resolved, options, deps, scope, extras, startedAt, telemetry: scanTelemetry, prePassOnly: runPrePassOnly });
      return;
    }
    const scopedDirtySource = !!before?.size;
    const bounded = await tryPiSourceReview({
      options, deps, resolved, model: scanModelField(options).model, budget, startedAt, extras, scope, steering,
      eligible: !batched && !pocImage && (!options.diff || before !== undefined), directoryEligible: before === undefined && !options.diff, allowUnrelatedChanges: scopedDirtySource, workbenchEligible: resolved.folder === "/workspace" && !batched && !pocImage,
      runPrePass: (folder, signal) => runPrePassFor(deps, folder, options, undefined, signal),
    });
    if (bounded.review) {
      if (options.triage !== undefined) deps.err(UNBATCHED_TRIAGE_NOTICE);
      const { outcome, merged, report } = bounded.review;
      scanTelemetry.started = true;
      await writeReport(outcome, merged, report, `0-scan-${outcome.threadId}`, options, deps);
      deps.err(`${outcome.summary} ${totalsLine(scanTotals(outcome, merged))}`);
      const code = bounded.interruptExitCode ?? scanExitCode(outcome, merged, options.failOn as typeof SEVERITIES[number] | undefined);
      if (code !== 0) process.exitCode = code;
      return;
    }
    if (bounded.fallbackReason) deps.err(`Using console PR review because ${bounded.fallbackReason}.`);
    // A skill that is not a source review method keeps one thread. When that costs the batches, the report says so.
    const unbatched = !batched && keepsOneThread(options.skill) && (options.batches ?? "auto") === "auto" && total === 1 && options.resume === undefined
      ? unbatchedNote({ folder: resolved.folder, skill: options.skill, batchSize: Number(options.batchSize ?? DEFAULT_BATCH_SIZE), matchers: matcherFlags(options), ...(scope ? { scope } : {}) })
      : undefined;
    if (unbatched) deps.err(unbatched);
    // From here a SIGINT or SIGTERM winds the scan down: threads are cancelled, the partial report is written, and the last line says how to resume.
    const triageCancellation = batched && options.triage !== undefined ? new AbortController() : undefined;
    if (batched || options.engineUrl || options.computer || sourceHead) interrupt = trapInterrupts(undefined, () => triageCancellation?.abort());
    const pinnedBatch = batched?.scan.executionMode === "pinned-source";
    if (pinnedBatch && !preferPinnedBatches) throw new UsageError("Resume this committed-source scan with its clean checkout and compatible local scan settings.");
    if (!pinnedBatch) await openClient();
    scanTelemetry.started = true; announceProvider(options, deps, defaultScanModel(options));
    const worktreeSource = pinnedBatch ? worktreeBatch : undefined;
    if (worktreeSource) await assertWorktreeBatchUnchanged(resolved.folder, worktreeSource);
    let prePass = bounded.prePass ? bounded.prePass.result : canReadSettledBatchReceipts || options.prepass === "off" ? undefined : worktreeSource
      ? await runWorktreeBatchPrepass(resolved.folder, worktreeSource, Boolean(options.repoIgnores), folder => runPrePassFor(deps, folder, options)) : await runPrePassFor(deps, resolved.folder, options);
    if (!canReadSettledBatchReceipts && batched && pinnedBatch && localDiff && (localDeletions?.length || options.prepass !== "off") && !interrupt?.requested()) {
      await assertPinnedBatchDiffUnchanged(resolved.folder, options, scope, batched.scan);
    }
    if (pinnedBatch && options.rules?.length
      && batched?.scan.attachedSelectionKey !== batchSettingsKey()) {
      throw new UsageError("The custom rules changed during scan preparation. Retry with the original rule files.");
    }
    if (prePass) extras.prepassTools = prePass.tools;
    const customLeads = prePass?.leads.filter(lead => lead.ruleSource === "custom");
    if (prePass && scope) {
      const inScope = new Set(scope);
      const leads = prePass.leads.filter(lead => lead.path !== undefined && inScope.has(lead.path));
      prePass = leads.length || options.scanner?.length || options.rules?.length ? { ...prePass, leads, total: leads.length } : undefined;
    }
    if (prePass) deps.err(`${prePass.tools.join(", ")} pre-pass: ${prePass.total} lead${prePass.total === 1 ? "" : "s"} for the scan to check`);
    const scopeFiles = pinnedBatch || !keepsOneThread(options.skill) || (sourceHead && (options.skill === "pr-diff-review" || options.skill === "policy-check")) ? reviewScopeFiles(resolved.folder, scope, matcherFlags(options)) : [];
    const timeout = scanTimeout({ timeout: options.timeout, batches: batched ? batched.batches.length : 1 });
    if (pinnedBatch) scopeFiles.push(...(workbenchSource?.deletedPaths ?? localDeletions ?? []));
    const ctx: PassContext = { omittedPrPaths, emptyMirroredPr, deletedPaths: localDeletions, ...(sourceHead ? { sourceHead } : {}), scopeFiles, extras, ...(options.skill === "policy-check" ? {} : { frameworks: detectFrameworks(resolved.folder) }), ...(known ? { known: known.items } : {}), steering, ...(prePass ? { prePass } : {}), ...(batchScope ? { scope: batchScope } : {}), openClient, pinnedBatch, worktreeSource, deps, resolved, options, total, budget: budget / total, deadline: Date.now() + timeout.seconds * 1000, timeoutSeconds: timeout.seconds, timeoutExplicit: timeout.explicit, ...(interrupt ? { interrupt } : {}) };
    await runTriageStage({ options, setup: batched, folder: resolved.folder, prePass, deps, scanModel: scanModelField(options), scanLabel: scanModelLabel(options), deadline: ctx.deadline, signal: triageCancellation?.signal, worktreeSource, head: pinnedBatch ? batched?.scan.gitHead : undefined, workbench: pinnedBatch && workbenchSource ? { ...workbenchSource, ref: options.diff } : undefined });
    if (batched) { tail = await runBatchedScan(ctx, batched, before, startedAt, budget); return; }

    const passErrors: string[] = [];
    const results = (await inPool(total, MAX_PARALLEL_PASSES, async (index): Promise<PassResult | undefined> => {
        if (index > 0 && Date.now() > ctx.deadline) { passErrors.push(`pass ${index + 1} did not start before the time limit`); return undefined; }
      try { return await runPass(ctx, index); }
      catch (error) {
        // One scan has nothing else to fall back on. With several, the others still count.
        if (total === 1) throw error;
        passErrors.push(`pass ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    })).filter((result): result is PassResult => result !== undefined);
    if (!results.length) throw new Error(`No scan pass finished. ${passErrors.join(" ")}`);
    for (const message of passErrors) deps.err(message);

    const pinnedPasses = total > 1 ? results.filter(result => result.stored.sourceReview?.runner === "pi") : [];
    const completedPasses = pinnedPasses.length ? pinnedPasses.filter(result => !result.done.failed && !result.interrupted && !result.timedOut && !result.budgetExhausted && result.stored.sourceReview?.reviewed === result.stored.sourceReview?.files).length : results.length;
    const failedPasses = total - completedPasses;
    const merged = mergePasses(results.map(result => result.stored.findings), resolved.roots, { dedupe: options.dedupe !== false });
    // The thread has the same tools as any thread, so it could edit the code it reads. Say so if it did.
    const changedError = await unexpectedChanges(deps, resolved.folder, before);
    if (changedError) deps.err(changedError);

    const budgetExhausted = results.some(result => result.budgetExhausted);
    const timedOut = results.some(result => result.timedOut);
    const cost = results.reduce((sum, result) => sum + (result.costUsd ?? 0), 0);
    const costKnown = results.length > 0 && results.every(result => result.costUsd !== undefined);
    const reportPasses = pinnedPasses.length ? pinnedPasses : results;
    const lead = reportPasses.reduce((best, result) => (result.stored.findings.length > best.stored.findings.length ? result : best), reportPasses[0]!);
    const failed = results.every(result => (result.done.failed && !result.budgetExhausted && !result.timedOut) || result.done.claimBlocked) || changedError !== undefined;
    const firstError = results.map(result => (!result.budgetExhausted && !result.timedOut ? result.done.error : undefined)).find(Boolean);
    const partialFailure = results.map(result => result.failure).find(Boolean);
    const failure = scanFailure({ failed, changedError, budgetExhausted, timedOut, batchFailures: partialFailure ? [{ batch: 1, cause: partialFailure.cause, message: partialFailure.message }] : [], hardError: firstError });
    // A scan that found nothing and never named most of the source files has not shown the code is clean: say which files it did not open.
    const shallow = !lead.stored.sourceReview && merged.length === 0 && !failure && !failed && !budgetExhausted && !timedOut && !results.some(result => result.batchTimedOut) && !keepsOneThread(options.skill)
      ? shallowReviewWarning(reviewDepth(resolved.folder, results.map(result => result.toolCalls).join("\n"), scope))
      : undefined;
    const fileCoverage = lead.stored.sourceReview ? lead.stored.fileCoverage : fileCoverageOf(results, coverageRounds(options));
    if (lead.stored.sourceReview?.partialPr) deps.err("This PR review covers only the selected changed files.");
    const children = summarizeChildren(results.map(result => result.children));
    const outcome: ScanOutcome = {
      target: resolved.reportTarget, roots: resolved.roots, threadId: results[0]!.threadId, startedAt, completedAt: deps.now().toISOString(), budgetUsd: budget,
      ...(costKnown ? { costUsd: cost } : {}), usage: usageOf(results, lead.stored.sourceReview?.model ?? scanModelLabel(options), undefined, { reviewed: !failed && !budgetExhausted && !timedOut ? 1 : 0, total: 1 }), ...(measuredTokens(results) !== undefined ? { tokens: measuredTokens(results) } : {}), budgetExhausted, ...(timedOut ? { timedOut } : {}), ...(interrupt?.requested() || results.some(result => result.interrupted) ? { interrupted: true } : {}), failed, ...(options.allowPartial ? { allowPartial: true } : {}),
      ...(changedError ? { error: changedError } : failed && firstError ? { error: firstError } : {}), ...(failure ? { failure } : {}), ...(lead.done.reply ? { summary: lead.done.reply } : {}),
      ...(customLeads?.length ? { customLeads } : {}),
      ...(lead.stored.sourceReview ? { sourceReview: lead.stored.sourceReview } : {}),
      ...(shallow ? { shallowReview: shallow } : {}),
      ...(fileCoverage ? { fileCoverage } : {}),
      ...(children ? { children } : {}),
      ...(unbatched ? { unbatched } : {}),
      ...(total > 1 ? { passes: { requested: total, completed: completedPasses, failed: failedPasses }, threadIds: results.map(result => result.threadId) } : {}),
      ...ctx.extras,
    };

    await writeReport(outcome, merged, { ...results[0]!.stored, findings: merged }, `0-scan-${results[0]!.threadId}`, options, deps);
    noteKnown(outcome, merged, deps);
    const usage = (results.length === 1 ? usageLine(results[0]!.done.usage) : `Usage: ${results.length} passes, cost ${costKnown ? `$${cost.toFixed(4)}` : "unknown"}`) + childLine(children);
    if (failure && failure.cause !== "budget" && failure.cause !== "timeout") deps.err(`scan ${failed ? "failed" : "stopped early"}: ${failure.message}${merged.length ? `. The ${merged.length} finding${merged.length === 1 ? "" : "s"} recorded so far ${merged.length === 1 ? "is" : "are"} in the report` : ""}`);
    if (fileCoverage) deps.err(`opened ${fileCoverage.opened} of ${fileCoverage.inScope} source files${fileCoverage.rounds.used ? ` after ${fileCoverage.rounds.used} follow-up round${fileCoverage.rounds.used === 1 ? "" : "s"}` : ""}`);
    deps.err(`${totalsLine(scanTotals(outcome, merged))}${total > 1 ? ` from ${results.length} of ${total} passes` : ""}${failure?.cause === "provider_refusal" ? ", not reviewed: the model provider refused the request, so this is not a clean result" : ""}${budgetExhausted ? `, stopped at the $${budget} budget (partial)` : timedOut ? `, stopped at the ${ctx.timeoutSeconds}s time limit (partial)` : ""}\n${usage}`);
    const code = scanExitCode(outcome, merged, options.failOn as typeof SEVERITIES[number] | undefined);
    if (code !== 0) process.exitCode = code;
  } catch (error) {
    scanTelemetry.errored = true;
    scanTelemetry.cause = scanCauseOfError(error);
    finishWithError(error, deps, false);
  } finally {
    await client?.dispose();
    stopConsole?.();
    batched?.ledger.close();
    resolved?.dispose?.();
    // The console and its threads are gone: now the last lines, ending with the exact next command.
    for (const line of tail) deps.err(line);
    if (interrupt?.requested()) process.exitCode = interrupt.exitCode()!;
    interrupt?.dispose();
  }
}

export function registerScanCommand(program: Command, deps: ScanDeps = defaultScanDeps): void {
  consoleTransportOptions(program.command("scan [target]")
    .description("Scan a folder or git repository for security bugs; prints the findings as a report")
    .option("--local-model", "Use a local Responses connection for bounded attached review (OpenAI by default)")
    .option("--budget <usd>", "Stop when the estimated spend reaches this many USD; partial findings are kept. The budget is for this command only: a --resume command gets its own", String(DEFAULT_BUDGET_USD))
    .option("--format <format>", `Report format: ${FORMATS.join(", ")}`, "md")
    .option("-o, --output <file>", "Write the report to a file instead of stdout")
    .option("--fail-on <severity>", "Exit 1 when a finding is at or above this severity (critical, high, medium, low, info)")
    .option("--passes <n>", `Scan this many times and merge the findings (a scan misses some issues that another run finds); the budget is split between them, up to ${MAX_PASSES}`, "1")
    .option("--diff <ref>", "Review only the files that differ from this git ref (for example origin/main), and what they connect to; an empty diff scans nothing")
    .option("--only-files <list>", "Review only the files named in this list (one path per line, relative to the folder) and what they connect to, like --diff but without git. Read from your own file, never from the scanned folder; repeat the same list when resuming a pinned batch, and do not combine it with --diff")
    .option("--prepass-timeout <seconds>", "Longest each pattern scanner may run before it is stopped and skipped (default: 120, more for some scanners; ZERO_PREPASS_TIMEOUT_SECONDS sets it too). --timeout limits the whole scan")
    .option("--use-engine-rules", "Use the engine operator’s configured rule pack with an explicit Semgrep or OpenGrep scanner on an engine-only checkout")
    .option("--prepass <mode>", "auto runs the pattern scanners first when they are installed and gives their hits to the scan as leads; off skips them", "auto")
    .option("--scanner <id>", `Scanner for the pre-pass (${SCANNERS.map(scanner => scanner.id).join(", ")}); nuclei is only for --target-url; repeat or separate with commas to use several (default: foxguard). gitleaks, trivy and osv-scanner must be installed; secret values are redacted`, (value: string, previous: string[] = []) => [...previous, value])
    .option("--target-url <url>", "With --scanner nuclei: test this running app with Nuclei, which you installed. Needs --scope-file or --acknowledge-host. 0 sends no request itself; link-local and cloud metadata addresses are always refused")
    .option("--scope-file <file>", "With --target-url: a file listing the hosts you may test, one host or host:port per line")
    .option("--acknowledge-host <host>", "With --target-url: type the exact host being tested. A public host is refused without it")
    .option("--rate-limit <n>", `With --target-url: Nuclei requests per second (1 to 150)`, "10")
    .option("--templates <path>", "With --target-url: a Nuclei template file or folder to run instead of the templates Nuclei has installed. 0 never downloads templates")
    .option("--rules <file-or-folder>", "Semgrep or OpenGrep rules for the pre-pass (a file or a folder); repeat for several. Replaces the default rules and needs --scanner semgrep or opengrep. Rules are never read from the scanned folder unless you name them", (value: string, previous: string[] = []) => [...previous, value])
    .option("--business-context <file>", "Operator-owned JSON tags and notes for investigation and work ordering; keeps technical severity unchanged")
    .option("--repository <name>", "Repository name the business context rules are matched against (default: the git remote of the scanned folder)")
    .option("--context <file>", "Give the scan this file (a threat model, notes on who may do what) as lower-priority background; repeat for several. It can steer what the scan weighs but cannot change how it works", (value: string, previous: string[] = []) => [...previous, value])
    .option("--policy <file-or-folder>", "Check the code against these Markdown policies (a file or a folder of .md files) and report pass or fail for each; repeat for several. Runs the policy-check skill", (value: string, previous: string[] = []) => [...previous, value])
    .option("--org-policy <folder>", "An organisation's policy folder: evaluated first, and wins when a --policy says otherwise or uses the same id; repeat for several", (value: string, previous: string[] = []) => [...previous, value])
    .option("--scope <file>", "Read the declared scope from the '## Scope' section of this Markdown file (usually SECURITY.md). Findings that match a vector it lists as out of scope are labelled, listed apart and left out of the counts, --fail-on and the exit code; none are removed. In CI pass the base branch's copy")
    .option("--matchers <file>", "Add entry-point matchers from this YAML or JSON file to the built-in ones (see Entry-point matchers under Large repositories). The file's patterns are checked for unsafe constructs, every matcher needs examples that must hold, and a file's matchers are capped in total units, line length and time. A webhook name pattern adds to the built-in one")
    .option("--repo-matchers", "Also read .0/matchers.yaml (or .yml, .json) from the scanned folder as extra entry-point matchers. Off by default: a change under review can edit that file and decide which code the scan looks at; in CI keep the file outside the checkout and pass it with --matchers")
    .option("--propose-matchers", PROPOSE_MATCHERS_OPTION)
    .option("--suppressions <file>", "Read committed suppressions (accepted risks with a reason, approver and expiry of at most 90 days) from this YAML file. Covered findings stay in the report with their reason and are left out of the counts, --fail-on and the exit code. In CI pass the base branch's copy")
    .option("--suppressions-ref <ref>", "Read .0security/suppressions.yaml at this git ref of the scanned folder instead, for example origin/main. Never read from the working tree: a change under review could edit it")
    .option("--repo-scope", "Read SECURITY.md from the scanned folder as the declared scope. Off by default: a change under review can edit that file; in CI pass the base branch's copy with --scope instead")
    .option("--scope-sarif <mode>", "With --scope: label (default) writes the scope as result properties; suppress also marks out-of-scope results suppressed, which GitHub code scanning then dismisses", "label")
    .option("--repo-context", "Also read .0/threat-model.md from the scanned folder as context. Off by default: a change under review can edit that file; in CI pass the base branch's copy with --context instead")
    .option("--no-overview", "With --repo-context: do not read .0/overview.md (the short repository overview from 0security threat-model). It is read under the same opt-in and trust as .0/threat-model.md")
    .option("--repo-ignores", "Also let the pre-pass scanners read their configuration and ignore files from the scanned folder (.foxguard.yml, .semgrepignore, .gitleaks.toml, .gitleaksignore, .trivyignore, osv-scanner.toml, .checkov.yaml). Off by default: a change under review can use them to hide findings. Inline suppressions such as nosemgrep always apply")
    .option("--evaluation-sheet <folder>", "After the scan, write a folder for judging the findings by hand: review.csv with blank true positive, false positive, unsure and notes columns, the findings with verdict, fix explanation and business-context rank, the cost, time, model, scanner versions and coverage, the exact command and CLI version, and a README that says it is not an accuracy result. Refuses a non-empty folder")
    .option("--overwrite-sheet", "With --evaluation-sheet: replace the sheet files in a folder that already has files (other files are left alone)")
    .option("--poc-image <image>", "Run the proof of concept of each high or critical finding in this container image, network off, and label the finding script-matched, script-unmatched or static-only. Must be pinned by digest (name@sha256:...). Default: the ZERO_POC_IMAGE variable or `0security config set executedPocImage`; otherwise off. Needs Docker or podman")
    .option("--skill <id>", "Skill that holds the scan method", "scan")
    .option("--model <model>", `Model for the scan thread (default: ${DEFAULT_SCAN_MODEL_HELP})`)
    .option("--provider <id>", "Explicit model provider for this scan (its default model unless --model is given)")
    .option("--fallback-model <model>", "Opt in: re-run the batches the model provider refused, once, on this model (provider:model, split at the first colon, or a bare model on the scan's provider). The provider needs credentials configured. Spends only the remaining --budget")
    .option("--rerun-refused", "Opt in: re-run the refused batches, once, on the first entry of ZERO_LLM_FALLBACK, within the remaining --budget. Without this or --fallback-model, 0 never switches models")
    .option("--reasoning <effort>", "Reasoning effort for a model that supports it")
    .option("--batches <mode>", "auto reviews a large folder in batches, one thread per group of entry points, and records what each batch covered; on always does; off keeps one thread", "auto")
    .option("--codeowners <file>", "Group batches by an operator-provided CODEOWNERS file as well as build module; reads no ownership file automatically and never skips unowned code")
    .option("--batch-size <n>", `Entry points one batch reviews (1 to ${MAX_BATCH_SIZE}); a folder with more than this many is split under --batches auto`, String(DEFAULT_BATCH_SIZE))
    .option("--retries <n>", `Run a batch again when it fails for a reason that may pass: a dropped connection, a provider timeout, rate limit or server error (0 to ${MAX_RETRIES}; 0 turns it off). A thread that is not a batch is asked once to continue. The cost of every attempt counts against --budget`, String(DEFAULT_RETRIES))
    .option("--coverage-rounds <n>", `After a thread ends, send it a follow-up that names the source files it never opened, up to this many times (0 to ${MAX_COVERAGE_ROUNDS}; 0 turns it off). Each round counts against --budget`, String(DEFAULT_COVERAGE_ROUNDS))
    .option("--hotspot-follow-up", "Opt in: when every source file was opened but only skimmed in bulk, send the thread one more targeted follow-up naming the risky functions it never read closely, and add (hotspots: fn:line) hints to the open-the-files follow-up. Costs one extra model message and its latency; counts against --budget. Needs --coverage-rounds above 0, which alone does not enable it")
    .option("--batch-ceiling <usd>", "The most one batch may spend. Batches draw from the shared --budget as they need it, so this only guards against one runaway batch (default: half of --budget, less with higher --concurrency)")
    .option("--batch-timeout <seconds>", `Longest one batch may run before it is cancelled and left pending (the scan goes on with the next batch); --timeout limits the whole scan`, String(DEFAULT_BATCH_TIMEOUT_SECONDS))
    .option("--concurrency <n>", `Batches that run at the same time (1 to ${DEFAULT_MAX_BATCH_CONCURRENCY}; ZERO_SCAN_MAX_CONCURRENCY allows up to ${BATCH_CONCURRENCY_CEILING}). Default: ${AUTO_BATCH_CONCURRENCY} for a scan of more than ${AUTO_CONCURRENCY_MIN_BATCHES} batches, else 1. With --target-url: Nuclei templates that run at once (1 to 25, default 5)`)
    .option("--serve-ledger", "Own the coverage ledger for multi-worker batches (claim/lease/result); workers never open the database")
    .option("--workers <n>", `In-process claim workers (1 to ${BATCH_CONCURRENCY_CEILING}); implies --serve-ledger. Default without the flag: runBatches`)
    .option("--resume <scan>", "Continue the units an earlier batched scan of this folder did not reach (a scan id from its report, or latest); pinned scans require the original git HEAD")
    .option("--rescan <scan>", "Queue the units of an earlier batched scan of this folder again as a new scan linked to it (a scan id, or latest), with whatever --model and settings you give now. The earlier scan and its results are kept; the report merges the findings of both and says which scans found each")
    .option("--rescan-units <ids|glob>", "With --rescan: only the units whose id, path or path:line matches one of these comma-separated names or globs (default: all units)")
    .option("--force", "Allow a changed git HEAD for --rescan or an unpinned --resume")
    .option("--coverage [scan]", "Print the coverage ledger of a batched scan of this folder (the latest, or the id given) and exit; --format json for JSON. Batch numbers start at 1, as in the scan's own lines")
    .option("--allow-partial", "Exit by the findings alone (0, or 1 with --fail-on) when the scan stops before it reviews everything; the report still says it is partial") .option("--no-dedupe", "Keep every finding: do not merge findings that look like the same flaw reported twice") .option("--sarif-unlocated <mode>", "SARIF for a finding that cites no file: skip (default; counted in the run properties) or repo-root (anchored at README.md line 1, marked synthetic)", "skip")
    .option("--plan", "List the entry points, the batches and a rough cost range for the folder, then exit; calls no model and writes nothing")
    .option("--min-coverage <percent>", "Refuse to start (exit 1, before any model call or spend) when fewer than this share (0 to 100) of the source files are covered by units: files too large, past the unit limit or unreadable do not count. Default: off. Narrow with --scope or raise the limits. --plan shows the same facts and the verdict")
    .option("--tiers <file>", "An operator's tier map (YAML or JSON) that sets the budget, batches and skill for this repository, or skips it. Default: scan-tiers.yaml|yml|json in the 0 state folder. Never read from the scanned folder on its own; in CI read it from the base branch")
    .option("--fail-on-skip", "Exit 1 when the tier map skips this scan (default: exit 0, with the skip stated in the report)")
    .option("--known <sarif>", "SARIF from other tools: the scan is told what is already known and looks for what they missed; findings are labelled new or already-known (confirmedIndependently when the scan analysed it itself). Repeat for several", (value: string, previous: string[] = []) => [...previous, value])
    .option("--only-new", "With --known: leave findings that match a known item out of the report")
    .option("--timeout <seconds>", "Maximum seconds for the whole scan, used exactly as given; what it reviewed so far is reported as partial (timed_out) with the command that continues it. Default: one hour, or more for a scan of many batches (three minutes per batch, counted as if they ran one at a time). --batch-timeout limits each batch") .option("--triage [model]", TRIAGE_FLAG_HELP.triage) .option("--triage-min <n>", TRIAGE_FLAG_HELP.min) .option("--triage-budget <usd>", TRIAGE_FLAG_HELP.budget) .option("--triage-skip-high-risk", TRIAGE_FLAG_HELP.skipHighRisk))
    .addHelpText("after", "\nExit codes: 0 done, 1 findings at or above --fail-on, the scan failed or the model provider refused a batch (policy or safety block), 2 usage error, 3 partial: the scan did not fail but stopped before it reviewed every batch (budget, a batch ceiling, time limit, or entry points not reached), so findings cover only the reviewed part; continue with --resume; --allow-partial exits 0 or 1 instead.\nFollow interactive scan threads with `0security threads list`. Use the retained scan ID to export findings.")
    .action(async (target: string, options: ScanOptions, command: Command) => {
      // Precedence: a flag you typed (or set in the environment) > the tier map > the operator's workflow defaults > the built-in default.
      // Workflow defaults fill budget and model here; runScan lets a tier replace them unless the flag was typed.
      const typed = ["budget", "batches", "skill", "concurrency"].filter(name => ["cli", "env"].includes(String(command.getOptionValueSource(name))));
      await runScan(target, await (await import("../central-policy/apply.js")).applyCentralPolicyToScan(target, { ...applyWorkflowDefaults("scan", { ...options, ...(command.getOptionValueSource("retries") === "default" ? { retries: undefined } : {}), ...(command.getOptionValueSource("coverageRounds") === "default" ? { coverageRounds: undefined } : {}) }, command), explicit: typed }, deps), deps);
    });
}
