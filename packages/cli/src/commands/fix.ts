import { recordedPiSourceReview } from "./recorded-pi-source.js";
import { importedSourceCitation } from "./imported-source-citation.js";
import { isJavaBuildFile } from "./review-source-paths.js";
import { REMOTE_PI_VERIFICATION_SESSION } from "../remote-pi-verification.js";
import { proposeFixOnAttachedPi } from "./fix-remote-pi.js";
import { selectedWorkbenchFix } from "../workbench-fix-protocol.js";
import { proposePiFix, solePiFixSource, supportsPiSourceFix } from "./fix-pi.js";
import { readFolderFile } from "../folder-files.js";
import { workspaceGitEnv } from "../workspace-git-env.js";
import { metricPullRequest } from "../metric-pr.js";
/**
 * `0 fix <finding>`: a thread that follows the `fix-finding` skill in an isolated git work tree, then a pull request.
 *
 * The thread makes the smallest change it can. This command does the rest, the same way every time: it runs the
 * checks you name, commits on a branch of its own and opens or updates one pull request, a draft when a check
 * fails. It never pushes to the default branch and never merges; a person reviews and merges.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { Option, type Command } from "commander";
import { assessResolvedVersion, assertSmolvmLinuxReady, bumpJavaDependency, parseDependencyFinding, parseResolutionOutput, planResolutionCheck, realpathLoose, resolutionCheckCommand, smolvmLinuxConfigFromEnv, untrustedGitActionConfig, untrustedGitEnv, writeRefreshedLockfiles, type BuildTool } from "@0/engine";
import { fixPrompt, type FixPolicy, type FixPromptFinding, type RootCause } from "@0/engine/shared";
import { loadPolicyBundle } from "../policy-bundle/index.js";
import { loadFixPolicyFile, parseFixPolicyDocument, type FixPolicyOptions, type LoadedFixPolicy } from "./fix-policy.js";
import { compareManifestCheck, type ManifestCheckReport } from "./fix-manifest.js";
import { osecDB, resolveOsecDbPath } from "@0/engine/storage";
import { consoleTransportOptions, type ConsoleClient, type ConsoleTransportOptions } from "../console-client.js";
import { VariantBudget, defaultVariantStore, DEFAULT_VARIANT_BUDGET_USD, huntVariants, rescanSummary, rescanVariants, type VariantParent, type VariantStore } from "./variants.js";
import { connect, DEFAULT_SCAN_MODEL_HELP, scanModelField, scanModelLabel, defaultScanDeps, type ScanDeps } from "./scan.js";
import { configureThreadWorkspace, waitForThread } from "./scan-wait.js";
import { spawnOwned, stopTree } from "../child-lifecycle.js";
import { trapInterrupts } from "../scan-interrupt.js";
import { threadErrorText, threadRefusal } from "../scan-failure.js";
import type { ProviderRefusalRecord } from "@0/engine/shared";
import { resolveFindingId, shortFindingId } from "../finding-id.js";
import type { Host, VerifiedFixPush } from "../host/index.js";
import type { FindingRecord } from "./burndown.js";
import { selectFixHost } from "../host/fix-host.js";
import { MAX_REVIEWERS, commitSubject, footerText, isDraft, linkedTitle, needsTicket, parseTicket, pullRequestTitle, TICKET_PATTERN, renderBodyTemplate, resolveBranchPrefix, withCliConventions, type PullRequestConventions } from "./fix-conventions.js";
import { CODEOWNERS_PATHS, reviewersFromCodeowners } from "./fix-codeowners.js";
import { finishWithError, UsageError } from "./output.js";
import { applySandboxProfile, validateMavenSettingsFile, isPinnedImage, makeSandboxCache, NETWORK_CANARY, runInSandbox, sandboxLabel, validateSandboxImage, type SandboxSpec } from "./fix-sandbox.js";
import { appendRunMetric, type RunMetric } from "../run-metrics.js";
import { applyWorkflowDefaults } from "../workflow-defaults.js";

export { DEFAULT_FIX_POLICY_FILES, parseFixPolicy, loadFixPolicyFile } from "./fix-policy.js";
import { asJson, finishedThread } from "./thread-output.js";

const exec = promisify(execFile);
const DEFAULT_BUDGET_USD = 3;
const DEFAULT_TIMEOUT_SECONDS = 1800;
const CHECK_TIMEOUT_MS = 10 * 60 * 1000;
export const BRANCH_PREFIX = "0/fix-";

export interface CheckResult { command: string; code: number; output: string; /** Set when the command ran in a container: "<image>, network off". */ sandbox?: string }
export interface FindingToFix extends FixPromptFinding {
  fingerprint: string;
  scanTarget?: string;
  scanRelativePath?: true;
  piSourceReview?: true;
  importCitation?: Pick<FindingToFix, "path" | "startLine">;
  verifiedSource?: { path: string; head: string };
  fixExplanation?: string;
  /** Where the finding is stored and which scan it belongs to; variants found after the fix are stored there. Absent: no variant hunt. */
  dbPath?: string; scanId?: string; rootCause?: RootCause; variantOf?: string;
}

export interface FixDeps extends Pick<ScanDeps, "open" | "err" | "sleep" | "startConsole"> {
  out(text: string): void;
  proposePiFix?: typeof proposePiFix;
  git(cwd: string, args: string[]): Promise<string>;
  gh(cwd: string, args: string[], input?: string): Promise<string>;
  /** Run one check command in the work tree through the shell, or in a container with `sandbox`. Never throws on a failing command. */
  check(cwd: string, command: string, sandbox?: SandboxSpec, signal?: AbortSignal): Promise<CheckResult>;
  loadFinding(id: string, dbPath: string | undefined): FindingToFix;
  loadFixRecord?(repo: string, fingerprint: string): Promise<FindingRecord | undefined>;
  loadPolicy(repoRoot: string, options: FixPolicyOptions): LoadedFixPolicy | undefined;
  makeTemp(): string;
  removeTemp(path: string): void;
  writeFile(path: string, text: string): void;
  /** Record one run in the metrics file (counts and ids only). Absent in tests, so they write nothing. */
  metrics?(record: Omit<RunMetric, "version" | "ci">): void;
  /** Remember what a standalone fix did, so `findings export-fixes` can report it. Not set for burndown, which keeps its own record. */
  record?(entry: { repo: string; fingerprint: string; outcome: FixOutcome }): void | Promise<void>;
  /** Where root causes and variants are stored. Absent in tests that do not hunt, so they write nothing. */
  variants?: VariantStore;
}

function recordedScanPath(target: string | undefined, repo: string, tree: string): { path: string; directory: boolean } | undefined {
  if (!target || !isAbsolute(target)) return undefined;
  const outsideRepo = (path: string) => isAbsolute(path) || path.split(sep)[0] === "..";
  try {
    const root = realpathSync(repo);
    let path = relative(root, target);
    if (outsideRepo(path)) {
      if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
      path = relative(root, realpathLoose(target));
      if (outsideRepo(path)) return undefined;
    }
    // The operator's checkout can be on a different branch from the fix base.
    // Resolve the saved location within the worktree that will receive the edit.
    const file = resolve(realpathSync(tree), path);
    const location = lstatSync(file);
    if (realpathSync(file) !== file || (!location.isDirectory() && !location.isFile())) return undefined;
    return { path: path.split(sep).join("/"), directory: location.isDirectory() };
  } catch {
    return undefined;
  }
}

async function scanRelativeFixSource(finding: FindingToFix, repo: string, tree: string, git: FixDeps["git"]) {
  if (!finding.path) return;
  if (isAbsolute(finding.path) || !supportsPiSourceFix(finding)) {
    if (finding.scanRelativePath) throw new UsageError("The source path in the recorded Pi scan folder is unsupported.");
    return;
  }
  const scanPath = recordedScanPath(finding.scanTarget, repo, tree);
  if (!scanPath?.directory) {
    if (finding.scanRelativePath) throw new UsageError("The recorded Pi scan folder is unavailable inside this fix worktree.");
    return;
  }
  if (!scanPath.path) return;
  const path = `${scanPath.path}/${finding.path}`;
  if (!supportsPiSourceFix({ ...finding, path })) {
    if (finding.scanRelativePath) throw new UsageError("The source path in the recorded Pi scan folder is unsupported.");
    return;
  }
  const head = (await git(tree, ["rev-parse", "--verify", "HEAD"])).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) return;
  const lookup = (literalPath: string) => git(tree, ["--literal-pathspecs", "ls-tree", "-z", head, "--", literalPath]);
  // Only historical findings can use an ambiguous repository-relative citation.
  if (!finding.scanRelativePath && await lookup(finding.path)) return;
  const entry = await lookup(path);
  const blob = /^100(?:644|755) blob [a-f0-9]{40,64}\t/.exec(entry);
  if (blob && entry.slice(blob[0].length) === `${path}\0`) return { path, head };
  if (finding.scanRelativePath) throw new UsageError("The cited file is missing from the recorded Pi scan folder.");
}

function resolveRow(rows: Array<Record<string, unknown>>, id: string): Record<string, unknown> {
  try {
    const row = resolveFindingId(rows as Array<{ id: string } & Record<string, unknown>>, id);
    if (row) return row;
  } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  throw new UsageError(`Finding '${id}' not found.`);
}

const readWorkspaceGitConfig = (args: string[]): string => execFileSync("git", args, {
  encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  env: { ...workspaceGitEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
});

const defaults: FixDeps = {
  proposePiFix,
  open: defaultScanDeps.open, err: defaultScanDeps.err, sleep: defaultScanDeps.sleep, startConsole: defaultScanDeps.startConsole,
  out: text => process.stdout.write(`${text}\n`),
  async git(cwd, args) { return (await exec("git", ["-C", cwd, ...untrustedGitActionConfig(cwd, readWorkspaceGitConfig), ...args], { env: workspaceGitEnv(), maxBuffer: 32 * 1024 * 1024 })).stdout; },
  async gh(cwd, args, input) {
    const running = exec("gh", args, { cwd, env: untrustedGitEnv(cwd, workspaceGitEnv(), readWorkspaceGitConfig), maxBuffer: 32 * 1024 * 1024 });
    running.child.stdin?.end(input ?? "");
    return (await running).stdout;
  },
  async check(cwd, command, sandbox, signal) {
    if (signal?.aborted) return { command, code: 130, output: "Check cancelled." };
    if (sandbox) return runInSandbox(cwd, command, sandbox, { signal });
    return new Promise<CheckResult>(resolveCheck => {
      const child = spawnOwned("/bin/sh", ["-c", command], { cwd, env: workspaceGitEnv(), stdio: ["ignore", "pipe", "pipe"] });
      const output: Buffer[] = [];
      let bytes = 0;
      let forcedCode: number | undefined;
      const stop = (code: number) => { forcedCode ??= code; stopTree(child); };
      const cancel = () => stop(130);
      const timer = setTimeout(() => stop(124), CHECK_TIMEOUT_MS);
      signal?.addEventListener("abort", cancel, { once: true });
      const collect = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) stop(1);
        else output.push(chunk);
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      child.once("error", error => { output.push(Buffer.from(error.message)); });
      child.once("close", code => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolveCheck({ command, code: forcedCode ?? code ?? 1, output: Buffer.concat(output).toString("utf8") });
      });
    });
  },
  loadFinding(id, dbPath) {
    const db = new osecDB(resolveOsecDbPath(dbPath));
    try {
      const row = resolveRow(db.listFindings({ limit: 5000 }) as unknown as Array<Record<string, unknown>>, id);
      const annotation = db.getFindingReviewFields(String(row.id)).reviewAnnotation;
      if (annotation?.baseRevision) throw new UsageError("This finding cites a deleted file in the PR base. Review the removal before applying a fix.");
      const scan = typeof row.scanId === "string" ? db.getScan(row.scanId) : undefined;
      const sourceReview = recordedPiSourceReview(scan?.summary);
      const importCitation = annotation ? undefined : importedSourceCitation(scan?.summary, row.evidenceRequest, row.evidenceAnalysis);
      const scanTarget = sourceReview?.folder ?? scan?.target;
      const verification = annotation ? undefined : db.getFindingModelVerification(String(row.id));
      return {
        id: String(row.id), title: String(row.title), severity: String(row.severity), category: String(row.category),
        tool: typeof row.tool === "string" ? row.tool : null, description: String(row.description ?? ""),
        fingerprint: String(row.fingerprint ?? row.id),
        dbPath: resolveOsecDbPath(dbPath), scanId: String(row.scanId),
        ...(typeof scanTarget === "string" ? { scanTarget } : {}),
        ...(sourceReview?.relativePaths ? { scanRelativePath: true as const } : {}),
        ...(sourceReview ? { piSourceReview: true as const } : {}),
        ...(db.getFindingRootCause(String(row.id)) ? { rootCause: db.getFindingRootCause(String(row.id)) } : {}),
        ...(typeof row.variantOf === "string" && row.variantOf ? { variantOf: row.variantOf } : {}),
        ...(annotation ? { path: annotation.path, startLine: annotation.startLine, ...(annotation.endLine ? { endLine: annotation.endLine } : {}), ...(annotation.fixExplanation ? { fixExplanation: annotation.fixExplanation } : {}) } : {}),
        ...(importCitation && supportsPiSourceFix(importCitation) ? { importCitation } : {}),
        ...(verification?.sourceRepositoryPath && verification.sourceHead ? {
          verifiedSource: { path: verification.sourceRepositoryPath, head: verification.sourceHead },
        } : {}),
        ...(typeof row.evidenceResponse === "string" && row.evidenceResponse ? { snippet: row.evidenceResponse } : {}),
      };
    } finally { db.close(); }
  },
  loadPolicy: (repoRoot, options) => loadFixPolicyFile(repoRoot, options),
  // Workbench snapshots cannot mount macOS system temporary directories.
  makeTemp: () => mkdtempSync(join(selectedWorkbenchFix() ? "/tmp" : tmpdir(), "0-fix-")),
  removeTemp: path => rmSync(path, { recursive: true, force: true }),
  writeFile: (path, text) => writeFileSync(path, text, { mode: 0o600 }),
  metrics: record => appendRunMetric(record),
  variants: defaultVariantStore(),
  async loadFixRecord(repo, fingerprint) { const { fileStore } = await import("./burndown.js"); return fileStore().load().findings[`${repo}\0${fingerprint}`]; },
  async record(entry) { const { recordStandaloneFix } = await import("./burndown.js"); recordStandaloneFix(entry.repo, entry.fingerprint, entry.outcome); },
};

export const defaultFixDeps: FixDeps = defaults;

/** The same finding always gets the same branch, so a second run updates the same pull request. */
export function fixBranchName(fingerprint: string, prefix: string = BRANCH_PREFIX): string {
  return `${prefix}${createHash("sha256").update(fingerprint).digest("hex").slice(0, 12)}`;
}

/** Report text goes into a pull request body: stop it from notifying people or referencing other issues. */
const inert = (text: string): string => text.replace(/@/g, "@\u200b").replace(/(^|\s)#(\d)/g, "$1#\u200b$2");

/** Text for a table cell or an HTML element: no markup, no pipes, one line. */
const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cell = (text: string): string => inert(escapeHtml(text.replace(/\s+/g, " ").trim())).replace(/\|/g, "\\|").replace(/`/g, "'");

/** The model's own words can claim anything about the checks; leave out any line that is headed "Checks" so the real table stays the only one. */
const withoutCheckHeadings = (text: string): string => {
  let skipping = false;
  return text.split("\n").filter(line => {
    if (/^\s*(?:(?:#{1,6}|[*_]{1,3})\s*checks?\b|checks?\s*:?\s*$)/i.test(line)) { skipping = true; return false; }
    if (skipping && (!line.trim() || /^\s*#{1,6}\s/.test(line))) skipping = false;
    return !skipping;
  }).join("\n").trim();
};

/** Words that claim a check, CI or verification outcome. Deliberately broad: a false hit only drops a sentence of prose. */
const RESULT_CLAIM = [
  /\b(?:tests?|test suite|checks?|builds?|lint|linting|ci|pipeline|type-?checks?)\b.{0,50}\b(?:pass(?:es|ed|ing)?|green|succe\w+|clean|ok|okay|work(?:s|ed)?)\b/i,
  /\ball (?:tests|checks)\b/i, /\bverified\b/i, /\bCI\b/, /\bno regressions?\b/i, /\b(?:tests?|checks?) (?:were|was|are|is) (?:run|ran|green)\b/i,
  /\b(?:i|we) (?:ran|tested|verified|checked|confirmed)\b/i, /\b(?:has|have|was|were) been (?:tested|verified|confirmed)\b/i,
];
const claimsResult = (sentence: string): boolean => RESULT_CLAIM.some(pattern => pattern.test(sentence));
/** 0 commits, pushes and opens the pull request; the model must not narrate or deny it. Needs a negation or a first-person claim, so "changes the commit parser" stays. */
const GIT_WORD = String.raw`(?:commit(?:s|ted)?|publish(?:ed|es)?|publication|push(?:ed|es)?|pull requests?|branch(?:es)?|open(?:ed)?|creat(?:e|ed))`;
const NEGATION = String.raw`(?:no|not|never|without|nothing|none|neither|nor|cannot|can't|couldn't|unable|\w+n't)`;
const GIT_CLAIM = [
  new RegExp(String.raw`\b${NEGATION}\b.{0,40}\b${GIT_WORD}\b`, "i"),
  new RegExp(String.raw`\b${GIT_WORD}\b.{0,25}\b${NEGATION}\b`, "i"),
  /\b(?:i|we)(?:'ve| have)?\s+(?:\w+\s+)?(?:committed|pushed|published|opened|created|open|push|commit|publish)\b/i,
  /\b(?:pushed|committed|published) (?:the|this|a|my|these|those) (?:branch|changes?|fix|commit|work)\b/i,
  /\b(?:opened|created) (?:a|the|this) (?:pull request|pr|branch|commit)\b/i,
];
const claimsGit = (sentence: string): boolean => GIT_CLAIM.some(pattern => pattern.test(sentence));
const claimsCi = (sentence: string): boolean => /\bCI\b|continuous integration|\bpipeline\b/i.test(sentence) && claimsResult(sentence);

/**
 * The model cannot state a check result. 0 never records CI, so a CI claim always goes. A test or verification claim
 * stays only when 0 recorded checks and every one passed. Sentences about what was committed, pushed or published always go. Dropped sentences are counted so the body can say so.
 */
export function withoutResultClaims(text: string, checks: CheckResult[]): { text: string; dropped: number } {
  const allPassed = checks.length > 0 && checks.every(check => check.code === 0);
  let dropped = 0;
  const kept = text.split("\n").map(line => line.split(/(?<=[.!?])\s+/).filter(sentence => {
    if (!claimsGit(sentence) && (allPassed ? !claimsCi(sentence) : !claimsResult(sentence))) return true;
    dropped++;
    return false;
  }).join(" "));
  return { text: kept.join("\n").replace(/\n{3,}/g, "\n\n").trim(), dropped };
}

/** One line of what 0 recorded: that it opened this pull request from a branch it committed and pushed, and the checks. */
export function recordedResultLine(checks: CheckResult[], manifestCompared = false): string {
  const opened = " This pull request was opened by 0 from a branch it committed and pushed.";
  return recordedChecksLine(checks, manifestCompared) + opened;
}
function recordedChecksLine(checks: CheckResult[], manifestCompared: boolean): string {
  if (!checks.length) return manifestCompared
    ? "Recorded by 0: No commands ran. Only the stated manifest fields were compared. CI state was not recorded."
    : "Recorded by 0: No checks were run. Nothing was verified. CI state was not recorded.";
  const failed = checks.filter(check => check.code !== 0);
  return failed.length
    ? `Recorded by 0: ${failed.length} of ${checks.length} check${checks.length === 1 ? "" : "s"} failed. The change is not verified. CI state was not recorded.`
    : `Recorded by 0: ${checks.length} check${checks.length === 1 ? "" : "s"} passed on the machine that ran 0. CI state was not recorded.`;
}

/** The sandbox line is written only when every check ran in a container and passed. */
export interface SandboxNotes { /** A setup step ran first with the network on. */ setup: boolean; pinned: boolean }
export function sandboxVerifiedLine(checks: CheckResult[], notes?: SandboxNotes): string | undefined {
  if (!checks.length || checks.some(check => check.code !== 0 || !check.sandbox)) return undefined;
  const labels = [...new Set(checks.map(check => check.sandbox!))];
  if (labels.length !== 1) return undefined;
  const setup = notes?.setup ? " Dependencies were downloaded first in a separate setup step with the network on; the checks ran with the network off, and a canary confirmed it." : "";
  const pinned = notes ? (notes.pinned ? " The image is pinned by digest." : " The image is not pinned by digest, so the tag can change.") : "";
  return `Verified in a sandbox: ${cell(labels[0]!)}.${setup}${pinned}`;
}

export function pullRequestBody(finding: FindingToFix, summary: string | undefined, checks: CheckResult[], footer?: string, draftUnchecked = false, layout?: { template: string; ticket?: string }, direct = false, sandboxNotes?: SandboxNotes, manifestCheck?: ManifestCheckReport): string {
  const where = finding.path ? `\`${finding.path.replace(/`/g, "'")}${finding.startLine ? `:${finding.startLine}` : ""}\`` : "not given";
  const rows = checks.length ? checks.map(check => `| \`${escapeHtml(check.command.replace(/`/g, "'").replace(/\s+/g, " ")).replace(/\|/g, "\\|")}\` | ${check.code === 0 ? "passed" : `failed (exit ${check.code})`} |`).join("\n") : "| none were run | |";
  const failed = checks.filter(check => check.code !== 0);
  const tails = failed.map(check => `<details><summary>${inert(escapeHtml(check.command.replace(/\s+/g, " ")))}</summary>\n\n\`\`\`\n${check.output.slice(-2000).replace(/```/g, "'''")}\n\`\`\`\n</details>`).join("\n");
  const claims = withoutResultClaims(withoutCheckHeadings((summary ?? "").slice(0, 5000)), checks);
  const modelText = claims.text;
  const manifestLine = manifestCheck?.verdict === "PASS" && (!layout || layout.template.includes("{checks}"))
    ? `Manifest target \`${manifestCheck.targetId}\` failed on base \`${manifestCheck.baseCommit}\` and passed on candidate \`${manifestCheck.candidateCommit}\`, with ${manifestCheck.controlCount} required control${manifestCheck.controlCount === 1 ? "" : "s"} passing on both commits (manifest fields only).`
    : undefined;
  const blocks = {
    finding: `Fixes finding ${shortFindingId(finding.id)}: ${inert(finding.title)}`,
    details: `| Severity | Category | Reported by | Where |\n| --- | --- | --- | --- |\n| ${cell(finding.severity)} | ${cell(finding.category)} | ${cell(finding.tool ?? "0")} | ${where} |`,
    checks: [
      "### Checks",
      `| Command | Result |\n| --- | --- |\n${rows}`,
      ...(manifestLine ? ["", manifestLine] : []),
      ...(sandboxVerifiedLine(checks, sandboxNotes) ? ["", sandboxVerifiedLine(checks, sandboxNotes)!] : checks.some(check => check.sandbox) ? ["", "Not verified in a sandbox: a sandboxed check failed."] : checks.length ? ["", "These checks ran on the machine that ran 0, not in a sandbox."] : []),
      ...(tails ? ["", tails] : []),
    ].join("\n"),
    summary: [
      "### What changed",
      recordedResultLine(checks, manifestLine !== undefined),
      "",
      direct ? "Written by 0 from the edit it made. It is not a check result; the Checks section is what 0 ran." : "Summary written by the model (not verified). It is an explanation, not a check result; the Checks section is what 0 ran.",
      "",
      inert(modelText || "The change is in the diff."),
      ...(claims.dropped ? ["", `${claims.dropped} sentence${claims.dropped === 1 ? "" : "s"} of the model's text that claimed a test, CI, verification or commit result ${claims.dropped === 1 ? "was" : "were"} removed. Only the recorded result above counts.`] : []),
      "",
      failed.length ? "Opened as a draft because a check failed. Review it before it is marked ready."
        : draftUnchecked ? `Opened as a draft because no ${manifestLine ? "command" : "check"} ran. Review it before it is marked ready.`
        : "A person should review this before merging; 0 does not merge.",
    ].join("\n"),
  };
  const text = layout
    ? renderBodyTemplate(layout.template, { id: finding.id, title: finding.title, severity: finding.severity, category: finding.category, ...(finding.path ? { path: finding.path } : {}), ...(layout.ticket ? { ticket: layout.ticket } : {}) }, blocks)
    : [blocks.finding, "", blocks.details, "", blocks.checks, "", blocks.summary].join("\n");
  return [text, ...(footer ? ["", footer] : [])].join("\n");
}

export interface FixOptions extends ConsoleTransportOptions {
  host?: string; bitbucketUrl?: string; centralPolicyDigest?: string; attachedPolicyEnvelope?: string;
  retryPublication?: boolean; pi?: boolean; engineWorkspace?: string; engineReceipt?: string; provider?: string; reasoning?: string; sourceFile?: string; includeFile?: string[]; signal?: AbortSignal;
  repo?: string; base?: string; test?: string[]; ready?: boolean; budget: string; model?: string; timeout: string; pr: boolean; format?: string; policy?: string; policyBundle?: string; policyBundleKey?: string[]; policyBundleKeyFile?: string[]; repoPolicy?: boolean; centralFixPolicy?: (local: FixPolicy | undefined) => FixPolicy; sandbox?: string; sandboxImage?: string; sandboxNetwork?: boolean; variants?: boolean; variantBudget?: string; sandboxSetup?: string[]; sandboxProfile?: string; sandboxMavenSettings?: string; ticket?: string;
  reviewer?: string[]; codeowners?: boolean; draft?: boolean; linkIssue?: string;
}

export interface FixPublicationReceipt {
  destinationId: string;
  base: string;
  parent: string;
  expectedRemoteHead: string;
}

export interface FixOutcome {
  publicationReceipt?: FixPublicationReceipt;
  manifestCheck?: ManifestCheckReport;
  finding: string; branch: string; commit?: string; cancelled?: true; costUnknown?: true; proposalError?: string; changed: boolean; committed: boolean; checks: CheckResult[]; verified: boolean;
  /** Set when the model provider refused the request: nothing was reviewed or changed, and that is not a clean result. */
  refusal?: ProviderRefusalRecord;
  /** The variant hunt that followed the fix: sites recorded, and the earlier variants checked again in the fixed tree. */
  variants?: { created: number; rescanned: { fixed: number; open: number; unchecked: number }; error?: string };
  pullRequest?: { url: string; created: boolean; draft: boolean }; threadId?: string; costUsd?: number; tokens?: number; budgetExhausted?: boolean; timedOut?: boolean; summary?: string;
  /** Written when a Java dependency finding could not be fixed: what is vulnerable, where it is declared, why nothing changed and what to do. */
  advisory?: string;
}

/** The metrics record of one fix run; `outcome` is undefined when the run failed before it had one. */
export function fixMetric(outcome: FixOutcome | undefined, options: Pick<FixOptions, "model" | "budget">, startedAt: number, endedAt: number): Omit<RunMetric, "version" | "ci"> {
  const status = !outcome || outcome.publicationReceipt ? "failed" : outcome.timedOut ? "timeout" : outcome.budgetExhausted ? "budget" : outcome.committed ? "ok" : "failed";
  return {
    ...(metricPullRequest(outcome?.pullRequest?.url) ?? {}),
    at: new Date(startedAt).toISOString(), command: "fix", model: scanModelLabel(options), budgetUsd: Number(options.budget), costUsd: outcome?.costUsd ?? null,
    ...(outcome?.costUnknown ? { costUnknown: true as const } : {}),
    durationSeconds: Math.max(0, Math.round((endedAt - startedAt) / 1000)), findingsAttempted: 1, findingsProposed: outcome?.committed ? 1 : 0, checksPassed: outcome?.committed && outcome.verified ? 1 : 0,
    tokens: outcome?.tokens ?? null, status, findingIds: outcome ? [outcome.finding] : [],
  };
}

async function defaultBase(deps: FixDeps, repo: string, requested?: string): Promise<{ ref: string; name: string }> {
  if (requested) {
    try { await deps.git(repo, ["rev-parse", "--verify", "--quiet", `${requested}^{commit}`]); }
    catch { throw new UsageError(`--base ${requested} does not exist in this repository. Pass a branch you have locally or as origin/<branch>.`); }
    return { ref: requested, name: requested.replace(/^origin\//, "") };
  }
  try {
    const head = (await deps.git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
    if (head) return { ref: head, name: head.replace(/^origin\//, "") };
  } catch { /* no remote HEAD */ }
  const current = (await deps.git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  return { ref: "HEAD", name: current === "HEAD" ? "main" : current };
}

/** Check the sandbox flags together. Without --sandbox the checks run on this machine with your privileges. */
export function sandboxSpec(options: FixOptions, env: NodeJS.ProcessEnv = process.env): SandboxSpec | undefined {
  try { options = applySandboxProfile(options); } catch (error) { throw new UsageError((error as Error).message); }
  if (options.sandboxMavenSettings && !options.sandboxSetup?.length) throw new UsageError("--sandbox-maven-settings requires an online --sandbox-setup or --sandbox-profile java.");
  if (!options.sandbox) {
    if (options.sandboxImage || options.sandboxNetwork || options.sandboxSetup?.length) throw new UsageError("--sandbox-image, --sandbox-network and --sandbox-setup need --sandbox docker.");
    return undefined;
  }
  if (options.sandbox === "smolvm") {
    if (options.sandboxImage || options.sandboxNetwork || options.sandboxSetup?.length || options.sandboxMavenSettings) throw new UsageError("--sandbox smolvm is offline and uses the operator-approved image (ZERO_SMOLVM_IMAGE); it does not take --sandbox-image, --sandbox-network, --sandbox-setup or --sandbox-maven-settings.");
    if (process.platform !== "linux") throw new UsageError("--sandbox smolvm needs a Linux host with KVM. On macOS use the workbench; elsewhere use --sandbox docker.");
    if (!options.test?.length) throw new UsageError("--sandbox runs your --test commands in the guest; give at least one --test.");
    return { image: `smolvm:${smolvmLinuxConfigFromEnv(env).imageDigest ?? "unconfigured"}`, network: false, backend: "smolvm" };
  }
  if (options.sandbox !== "docker") throw new UsageError("--sandbox must be docker or smolvm.");
  if (!options.sandboxImage) throw new UsageError("--sandbox docker needs --sandbox-image, for example maven:3-eclipse-temurin-21.");
  if (!options.test?.length) throw new UsageError("--sandbox runs your --test commands in the container; give at least one --test.");
  let image: string;
  try { image = validateSandboxImage(options.sandboxImage); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  if (options.sandboxNetwork && options.sandboxSetup?.length) throw new UsageError("--sandbox-setup downloads with the network on and then runs the checks with it off; do not combine it with --sandbox-network.");
  return { image, network: Boolean(options.sandboxNetwork) };
}

export class PiFixExecutionError extends Error {
  constructor(
    cause: unknown,
    readonly accounting: Pick<FixOutcome, "costUsd" | "tokens" | "costUnknown">,
    readonly committedFix?: FixOutcome,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export async function runFix(id: string, options: FixOptions, deps: FixDeps): Promise<FixOutcome | undefined> {
  const started = Date.now();
  try {
    const outcome = await runFixFlow(id, options, deps);
    deps.metrics?.(fixMetric(outcome, options, started, Date.now()));
    return outcome;
  } catch (error) {
    // A usage error is a mistyped command, not a run.
    if (!(error instanceof UsageError)) {
      const metric = fixMetric(undefined, options, started, Date.now());
      if (error instanceof PiFixExecutionError) {
        metric.costUsd = error.accounting.costUsd ?? null;
        if (error.accounting.tokens !== undefined) metric.tokens = error.accounting.tokens;
        if (error.accounting.costUnknown) metric.costUnknown = true;
      }
      deps.metrics?.(metric);
    }
    throw error;
  }
}

async function runFixFlow(id: string, options: FixOptions, deps: FixDeps): Promise<FixOutcome | undefined> {
  let stopConsole: (() => void) | undefined;
  let temp: string | undefined;
  let repo = "";
  let tree = "";
  let madeBranch: { repo: string; branch: string; previous?: string; resetHead?: string } | undefined;
  let committedBranch = false;
  let cache: string | undefined;
  let fixClient: ConsoleClient | undefined;
  let setupTree: string | undefined;
  let proposal: Awaited<ReturnType<typeof proposePiFix>> | undefined;
  let committedFix: FixOutcome | undefined;
  let pendingPublication: FixOutcome | undefined;
  try {
    const workbenchFix = selectedWorkbenchFix();
    if (workbenchFix && (options.sandbox || options.sandboxProfile)) {
      throw new UsageError("Workbench Pi remediation uses its own sandbox for checks.");
    }
    if (workbenchFix?.kind === "publication-retry" && !options.retryPublication) {
      throw new UsageError("This workbench invocation can only retry the saved fix publication.");
    }
    try { options = applySandboxProfile(options); } catch (error) { throw new UsageError((error as Error).message); }
    const budget = Number(options.budget);
    if (!Number.isFinite(budget) || budget <= 0) throw new UsageError("--budget must be a positive number of USD.");
    if (!Number.isFinite(Number(options.timeout)) || Number(options.timeout) <= 0) throw new UsageError("--timeout must be a positive number of seconds.");
    const variantCap = Number(options.variantBudget ?? DEFAULT_VARIANT_BUDGET_USD);
    if (!Number.isFinite(variantCap) || variantCap <= 0) throw new UsageError("--variant-budget must be a positive number of USD.");
    if (options.retryPublication && (!options.pr || options.test?.length || options.sandbox || options.sourceFile ||
        options.includeFile?.length || options.reasoning || options.ready || options.variants || options.engineReceipt)) {
      throw new UsageError("--retry-publication republishes the saved fix as a draft. Drop options that change the fix or its checks.");
    }
    const sandbox = sandboxSpec({ ...options, sandboxProfile: undefined });
    // Fail closed before any model spend: a missing KVM or a wrong image digest never falls back to the host.
    if (sandbox?.backend === "smolvm") await assertSmolvmLinuxReady(smolvmLinuxConfigFromEnv());
    const attached = Boolean(options.computer || options.engineUrl);
    if (options.localModel && !attached) throw new UsageError("--local-model requires --computer or --engine-url.");
    if (options.engineWorkspace && (!attached || !isAbsolute(options.engineWorkspace))) {
      throw new UsageError("--engine-workspace requires an attached engine and an absolute path on that engine.");
    }
    if (options.engineReceipt !== undefined && (!attached || !REMOTE_PI_VERIFICATION_SESSION.safeParse(options.engineReceipt).success)) {
      throw new UsageError("--engine-receipt requires an attached engine and a valid saved session ID.");
    }
    const requirePi = attached || Boolean(workbenchFix) || options.pi || Boolean(options.provider || options.reasoning || options.sourceFile || options.includeFile?.length);
    const storedFinding = deps.loadFinding(id, options.dbPath);
    if (options.sourceFile && storedFinding.path) throw new UsageError("--source-file is for findings without a recorded source path.");
    let finding = options.sourceFile ? { ...storedFinding, path: options.sourceFile }
      : storedFinding.importCitation ? { ...storedFinding, ...storedFinding.importCitation } : storedFinding;
    const remember = async (outcome: FixOutcome): Promise<void> => {
      try { await deps.record?.({ repo, fingerprint: finding.fingerprint, outcome }); } catch (error) { deps.err(`warning: could not record this fix for export-fixes (${error instanceof Error ? error.message.split("\n")[0]!.slice(0, 120) : "unknown error"})`); }
    };
    try { repo = (await deps.git(resolve(options.repo ?? process.cwd()), ["rev-parse", "--show-toplevel"])).trim(); }
    catch { throw new UsageError("Run this inside the git repository the finding is in, or pass --repo."); }
    if (workbenchFix && realpathSync(repo) !== workbenchFix.workspace) {
      throw new UsageError("Workbench remediation must use the granted repository.");
    }
    if (finding.path && isAbsolute(finding.path)) {
      const path = relative(repo, finding.path);
      if (!isAbsolute(path) && !path.split(sep).includes("..") && path) finding = { ...finding, path: path.split(sep).join("/") };
    }
    if (options.sandboxMavenSettings) validateMavenSettingsFile(options.sandboxMavenSettings, repo);
    // Resolve the target and require credentials before starting work or pushing a fix.
    const host = options.pr ? await selectFixHost({ host: options.host, bitbucketUrl: options.bitbucketUrl, run: (args, input) => deps.gh(tree || repo, args, input), git: args => deps.git(tree || repo, args) }) : undefined;
    // A wrong token or an unreachable repository costs seconds here, not a finished fix thread.
    if (host?.preflight && !options.retryPublication) {
      try { await host.preflight(); }
      catch (error) { throw new Error(`${firstLine(error)} No fix was started and no pull request was opened; fix the access, then run this again.`); }
    }
    const base = await defaultBase(deps, repo, options.base);
    // The policy is read before anything is created: a bad pull request setting stops the run first.
    if (options.policyBundle && options.policy) throw new UsageError("Pass either --policy or --policy-bundle, not both.");
    const bundle = await loadPolicyBundle({ ...options, scanRoots: [repo, ...(options.repo ? [resolve(options.repo)] : [])] });
    const loaded: LoadedFixPolicy | undefined = bundle
      ? { ...parseFixPolicyDocument(bundle.policyText, "the policy bundle", !options.retryPublication), source: `signed policy bundle ${bundle.source} (version ${bundle.version})`, fromRepo: false }
      : deps.loadPolicy(repo, options);
    if (loaded?.ignoredManifestChecks) {
      deps.err(options.retryPublication ? "ignoring manifestChecks: publication retry"
        : "ignoring manifestChecks: the policy file is inside the repository");
    }
    const policyConventions: PullRequestConventions | undefined = loaded && !loaded.fromRepo ? loaded.conventions : undefined;
    const conventions = withCliConventions(policyConventions, options);
    if (options.linkIssue && options.ticket && options.linkIssue.toUpperCase() !== options.ticket.toUpperCase()) throw new UsageError("--link-issue and --ticket name different keys; pass one key.");
    if (options.linkIssue !== undefined && !TICKET_PATTERN.test(options.linkIssue)) throw new UsageError("--link-issue must look like SEC-123: letters, a dash and digits.");
    const ticket = parseTicket(options.ticket ?? options.linkIssue);
    const linkIssue = options.linkIssue !== undefined ? ticket : undefined;
    if (needsTicket(conventions) && !ticket) throw new UsageError("The pull request settings in your policy use {ticket}. Pass --ticket with a key such as SEC-123.");
    const prefix = resolveBranchPrefix(conventions?.branchPrefix ?? BRANCH_PREFIX, ticket);
    const named = { ...finding, ...(ticket ? { ticket } : {}) };
    const branch = fixBranchName(finding.fingerprint, prefix);
    if (branch === base.name || !branch.startsWith(prefix)) throw new Error("Refusing to work on the base branch.");

    const publish = async (body: string, draft: boolean, verified?: VerifiedFixPush): Promise<NonNullable<FixOutcome["pullRequest"]>> => {
      if (!host) throw new Error("No pull request host was selected.");
      const existing = await host.findOpenPullRequest(branch, base.name);
      options.signal?.throwIfAborted();
      await host.pushBranch(branch, verified);
      if (pendingPublication?.publicationReceipt && verified) {
        pendingPublication = { ...pendingPublication, publicationReceipt: { ...pendingPublication.publicationReceipt, expectedRemoteHead: verified.commit } };
        await deps.record?.({ repo, fingerprint: finding.fingerprint, outcome: pendingPublication });
      }
      options.signal?.throwIfAborted();
      const bodyFile = join(temp!, "body.md");
      deps.writeFile(bodyFile, body);
      const reviewers = conventions ? await chooseReviewers(deps, repo, base.ref, conventions, finding.path) : [];
      let url: string;
      if (existing) {
        url = existing.url;
        await host.updatePullRequestBody(existing.number, bodyFile);
        if (existing.isDraft !== draft) await host.setPullRequestReady(existing.number, !draft);
      } else {
        url = await host.createPullRequest({ base: base.name, head: branch, title: linkedTitle(pullRequestTitle(named, conventions), linkIssue), bodyFile, draft, ...(reviewers.length ? { reviewers } : {}) });
      }
      if (conventions && (conventions.labels?.length || reviewers.length)) await decoratePullRequest(host, url, { ...conventions, reviewers }, deps.err);
      return { url, created: !existing, draft };
    };

    if (options.retryPublication) {
      const saved = await deps.loadFixRecord?.(repo, finding.fingerprint);
      const receipt = saved?.publicationReceipt;
      const commit = saved?.commit;
      if (!saved || !receipt || !commit || !FIX_OBJECT_ID.test(commit) || saved.finding !== finding.id) {
        throw new UsageError("No retryable Pi fix publication was recorded for this finding.");
      }
      if (!host || receipt.destinationId !== host.destinationId || receipt.base !== base.name || saved.branch !== branch
          || !FIX_OBJECT_ID.test(receipt.parent) || (receipt.expectedRemoteHead && !FIX_OBJECT_ID.test(receipt.expectedRemoteHead))) {
        throw new UsageError("The publication destination, base, or branch differs from the saved fix.");
      }
      const branchTip = (await deps.git(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]).catch(() => "")).trim();
      const checkedBase = (await deps.git(repo, ["rev-parse", "--verify", "--end-of-options", `${base.ref}^{commit}`]).catch(() => "")).trim();
      const parents = (await deps.git(repo, ["rev-list", "--parents", "-n", "1", commit]).catch(() => "")).trim();
      if (branchTip !== commit || checkedBase !== receipt.parent || parents !== `${commit} ${receipt.parent}`) {
        throw new UsageError("The saved commit or its base changed. Start a new fix to publish a different revision.");
      }
      const outcome: FixOutcome = { finding: finding.id, branch, commit, changed: true, committed: true, checks: [],
        verified: saved.checksPassing === true, costUsd: 0, tokens: 0 };
      const usage = { costUsd: saved.costUsd, costUnknown: saved.costUnknown, tokens: saved.tokens };
      pendingPublication = { ...outcome, ...usage, publicationReceipt: receipt };
      temp = deps.makeTemp();
      const body = `Fixes finding ${shortFindingId(finding.id)}: ${inert(finding.title)}\n\nRepublishes the saved fix commit \`${commit}\` for review.\n`;
      const pullRequest = await publish(body, true, { commit, expectedRemoteHead: receipt.expectedRemoteHead });
      const result = { ...outcome, pullRequest };
      await remember({ ...result, ...usage });
      return result;
    }

    const trackingRef = `refs/remotes/origin/${branch}`;
    const trackingRefs = options.pr
      ? await deps.git(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "--", trackingRef]) : "";
    const expectedRemoteHead = trackingRefs.split("\n")
      .find(row => row.startsWith(trackingRef + " "))?.slice(trackingRef.length + 1).trim() ?? "";

    temp = deps.makeTemp();
    tree = join(temp, "tree");
    const previous = (await deps.git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).catch(() => "")).trim();
    await deps.git(repo, ["worktree", "add", "--quiet", "-B", branch, tree, base.ref]);
    madeBranch = { repo, branch, ...(FIX_OBJECT_ID.test(previous) ? { previous } : {}) };
    if (madeBranch.previous) madeBranch.resetHead = (await deps.git(tree, ["rev-parse", "HEAD"])).trim();
    deps.err(`fixing ${finding.title} on branch ${branch} (isolated work tree, base ${base.name})`);

    let inferredSource: Awaited<ReturnType<typeof solePiFixSource>>;
    let usedScanFile = false;
    if (requirePi || deps.proposePiFix) {
      // Resolve scan-relative citations once, before both the edit and the policy lookup.
      if (finding.path && finding.scanTarget && !options.sourceFile && !isAbsolute(finding.path)) {
        const path = finding.path.split(sep).join("/").replace(/^(?:\.\/)+/, "");
        if (path !== finding.path && supportsPiSourceFix({ ...finding, path })) finding = { ...finding, path };
      }
      inferredSource = options.sourceFile ? undefined : await scanRelativeFixSource(finding, repo, tree, deps.git);
      if (inferredSource) {
        finding = { ...finding, path: inferredSource.path };
        deps.err("resolved the finding path inside its recorded scan directory");
      }
    }
    if (!finding.path && finding.verifiedSource && (requirePi || deps.proposePiFix)) {
      const { path, head } = finding.verifiedSource;
      if (supportsPiSourceFix({ path }) && (await deps.git(tree, ["rev-parse", "--verify", "HEAD"])).trim() === head) {
        inferredSource = { path, head };
        finding = { ...finding, path };
        deps.err("using the file pinned by the saved verification");
      }
    }
    if (!finding.path && finding.startLine === undefined && finding.endLine === undefined && (requirePi || deps.proposePiFix)) {
      const explicitScope = !finding.scanTarget && options.repo ? resolve(options.repo) : undefined;
      const scanPath = recordedScanPath(finding.scanTarget || explicitScope, repo, tree);
      if (scanPath?.directory) {
        inferredSource = await solePiFixSource(tree, deps.git, scanPath.path).catch(() => undefined);
        if (inferredSource) {
          finding = { ...finding, path: inferredSource.path };
          deps.err(explicitScope
            ? "using the sole eligible committed source file under --repo"
            : "using the sole eligible committed source file from the finding’s scan directory");
        }
      } else if (scanPath && supportsPiSourceFix({ ...finding, path: scanPath.path })) {
        finding = { ...finding, path: scanPath.path };
        usedScanFile = true;
        deps.err("using the source file recorded as the finding’s scan target");
      }
    }

    const policy = options.centralFixPolicy ? options.centralFixPolicy(loaded?.policy) : loaded?.policy;
    if (loaded) {
      const libs = loaded.policy.approvedLibraries?.length ?? 0;
      const rules = loaded.policy.rules?.length ?? 0;
      deps.err(`applying fix policy from ${loaded.source} (${libs} approved ${libs === 1 ? "library" : "libraries"}, ${rules} ${rules === 1 ? "rule" : "rules"})`);
      if (loaded.fromRepo) deps.err("warning: this policy comes from the repository being fixed, which is untrusted; it is guidance for the model, not a safety control, and its pull request settings are ignored");
      if (conventions) deps.err("applying pull request conventions from the policy");
    }
    const outcomeBase = { finding: finding.id, branch };
    // A Maven or Gradle dependency finding with a fixed version is a version edit: make it directly, with no model call, and
    // leave the cases it cannot decide (a parent or BOM outside the repository, a variable, a range) to the model.
    const direct = workbenchFix || options.engineReceipt || inferredSource || usedScanFile || options.sourceFile || options.includeFile?.length
      ? { applied: false as const, reason: undefined, advisoryOnly: undefined } : directJavaBump(tree, finding);
    if (!direct.applied && !finding.path && finding.startLine === undefined && finding.endLine === undefined
        && (requirePi || deps.proposePiFix) && dependencyHead(`${finding.title}\n${finding.description}`)) {
      const target = finding.scanTarget || (options.repo ? resolve(options.repo) : undefined);
      const scope = recordedScanPath(target, repo, tree);
      if (scope?.directory) {
        inferredSource = await solePiFixSource(tree, deps.git, scope.path, isJavaBuildFile);
        if (inferredSource) {
          finding = { ...finding, path: inferredSource.path };
          deps.err("using the sole committed Java build file in the fix scope");
        }
      }
    }
    if (!direct.applied && direct.advisoryOnly) {
      // No fixed version: there is nothing safe to change, so no model is asked and no pull request is opened.
      deps.err("the advisory names no fixed version; writing an advisory note instead of a change (no model call)");
      const advisory = javaAdvisoryNote(finding, "the advisory names no fixed version, so there is no safe version to change to");
      const unchanged: FixOutcome = { ...outcomeBase, changed: false, committed: false, checks: [], verified: false, costUsd: 0, tokens: 0, ...(advisory ? { advisory } : {}) };
      await remember(unchanged);
      return unchanged;
    }
    if (!direct.applied && finding.piSourceReview && !finding.path) {
      throw new UsageError("Select a committed file for this uncited Pi finding with --source-file <path>.");
    }
    let thread: ThreadOutcome;
    // The build tool confirms a direct bump where the operator's checks run: a sandbox, or this machine when --test was given.
    const resolution = direct.applied && !workbenchFix && (sandbox || options.test?.length) ? planResolutionCheck(tree, direct.tool) : undefined;
    if (direct.applied) {
      deps.err(direct.log);
      const unchecked = resolution ? "" : "\n\nThe resolved version was not checked: no --test or --sandbox ran, so 0 did not run the build tool. Run `mvn dependency:tree` or `gradle dependencies` to confirm it.";
      thread = { costUsd: 0, tokens: 0, reply: `${direct.summary}${unchecked}`, failed: false, timedOut: false, budgetExhausted: false };
    } else if (requirePi || finding.piSourceReview || (deps.proposePiFix && supportsPiSourceFix(finding))) {
      deps.err("requesting a bounded Pi source edit");
      const piInput: Parameters<typeof proposePiFix>[0] = {
        folder: tree, finding, ...scanModelField(options), provider: options.provider, reasoning: options.reasoning, budget,
        timeoutMs: Number(options.timeout) * 1000, git: deps.git, signal: options.signal, policy,
        includeFile: options.includeFile, expectedHead: inferredSource?.head,
      };
      if (workbenchFix?.kind === "proposal") piInput.requestProposal = workbenchFix.requestProposal;
      if (attached) piInput.requestProposal = (head, digest, signal, request) => proposeFixOnAttachedPi(
        () => deps.open(options), options.engineWorkspace ?? repo, { ...piInput, timeoutMs: request.timeoutMs, centralPolicyDigest: options.centralPolicyDigest, attachedPolicyEnvelope: options.attachedPolicyEnvelope }, head, digest, signal, options.engineReceipt,
      );
      proposal = await (deps.proposePiFix ?? proposePiFix)(piInput);
      thread = proposal;
    } else {
      if (direct.reason) deps.err(`not changed directly (${direct.reason}); asking the model`);
      const { client, stop } = await connect(options, deps);
      stopConsole = stop;
      fixClient = client;
      thread = await runThread(client, deps, tree, finding, options, budget, policy, Boolean(sandbox));
    }
    const status = (await deps.git(tree, ["status", "--porcelain", "--untracked-files=all"])).trim();
    const common = { ...outcomeBase, ...(options.signal?.aborted ? { cancelled: true as const } : {}), ...(thread.costUnknown ? { costUnknown: true as const } : {}), ...(thread.id ? { threadId: thread.id } : {}), ...(thread.costUsd !== undefined ? { costUsd: thread.costUsd } : {}), ...(thread.tokens !== undefined ? { tokens: thread.tokens } : {}), ...(thread.budgetExhausted ? { budgetExhausted: true } : {}), ...(thread.timedOut ? { timedOut: true } : {}), ...(thread.reply ? { summary: thread.reply } : {}), ...(threadRefusal(thread.error) ? { refusal: threadRefusal(thread.error)! } : {}) };
    if (!status || thread.failed || thread.timedOut || thread.budgetExhausted || options.signal?.aborted) {
      deps.err(threadErrorText(thread.error) ?? (status ? "Remediation ended before completing the fix." : "The thread made no change; no pull request was opened."));
      const advisory = thread.failed || thread.timedOut || thread.budgetExhausted || !isJavaDependencyFinding(finding) ? undefined : javaAdvisoryNote(finding, direct.applied ? "" : (direct.reason ?? ""));
      const unchanged: FixOutcome = { ...common, changed: false, committed: false, checks: [], verified: false, ...(advisory ? { advisory } : {}), ...(proposal?.error ? { proposalError: proposal.error } : {}) };
      await remember(unchanged);
      return unchanged;
    }

    const readBoundedPatch = async () => {
      const allowed = new Set([finding.path!, ...(options.includeFile ?? [])]);
      const entries = (await deps.git(tree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]))
        .split("\0").filter(Boolean);
      const primary = entries.find(entry => entry === ` M ${finding.path}`);
      if (!primary || entries.some(entry => !entry.startsWith(" M ") || !allowed.has(entry.slice(3)))) {
        throw new Error("The disposable worktree contains changes outside the approved Pi fix scope.");
      }
      return {
        primaryPath: primary.slice(3),
        paths: entries.map(entry => entry.slice(3)),
        head: (await deps.git(tree, ["rev-parse", "HEAD"])).trim(),
        patch: await deps.git(tree, ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--"]),
      };
    };
    const proposedPatch = proposal ? await readBoundedPatch() : undefined;
    if (proposal?.sourceHead && proposedPatch?.head !== proposal.sourceHead) {
      throw new Error("The disposable worktree no longer matches the Git base reviewed by Pi.");
    }
    const checks: CheckResult[] = [];
    let sandboxNotes: SandboxNotes | undefined;
    /** Ask the build tool which version it resolves after a direct bump; refresh Gradle lockfiles. False when it still resolves an old version. */
    let blocked: string | undefined;
    const checkResolution = async (spec: SandboxSpec | undefined, offline: boolean): Promise<void> => {
      if (!resolution || !direct.applied) return;
      const label = `resolution check: ${direct.name} at ${direct.fixedVersion} or newer (${resolution.tool === "maven" ? "mvn dependency:tree" : "gradle dependencies"})`;
      deps.err(`running ${label}${spec ? ` in a sandbox (${sandboxLabel(spec)})` : ""}`);
      const ran = await deps.check(tree, resolutionCheckCommand(resolution, { offline }), spec, options.signal);
      const parsed = ran.code === 0 ? parseResolutionOutput(ran.output, resolution) : undefined;
      if (!parsed?.complete) { checks.push({ ...ran, command: label, code: ran.code || 1 }); return; }
      const refreshed = writeRefreshedLockfiles(tree, parsed.lockfiles);
      if (refreshed.length) deps.err(`refreshed ${refreshed.join(", ")}`);
      const verdict = assessResolvedVersion(parsed.components, direct.name, direct.fixedVersion);
      const output = verdict.ok
        ? `The build resolves ${direct.name} ${verdict.versions.join(", ")}.${refreshed.length ? ` Refreshed ${refreshed.join(", ")}.` : ""}`
        : `The bump did not take effect: ${verdict.reason}`;
      checks.push({ command: label, code: verdict.ok ? 0 : 1, output, ...(ran.sandbox ? { sandbox: ran.sandbox } : {}) });
      if (!verdict.ok) blocked = verdict.reason;
    };
    if (workbenchFix?.kind === "proposal") {
      if (options.test?.length && proposedPatch) {
        const files = Object.fromEntries(proposedPatch.paths.map(path => {
          const content = readFolderFile(tree, path, { maxBytes: 1024 * 1024 });
          if (content === undefined) throw new Error("The approved Pi fix could not be read before isolated checks.");
          return [path, createHash("sha256").update(content).digest("hex")];
        }));
        const current = await readBoundedPatch();
        if (current.head !== proposedPatch.head || current.patch !== proposedPatch.patch) {
          throw new Error("The approved Pi fix changed before starting isolated checks.");
        }
        deps.err("running fix checks in an offline workbench");
        checks.push(...await workbenchFix.check(tree, options.test, files, options.signal));
      }
    } else if (sandbox && options.sandboxSetup?.length) {
      // Setup downloads dependencies into a cache folder with the network on. The checks then reuse that cache with the network off.
      cache = makeSandboxCache();
      const online = { ...sandbox, network: true, cache, ...(options.sandboxMavenSettings ? { mavenSettingsFile: options.sandboxMavenSettings } : {}) };
      const offline = { ...sandbox, network: false, cache };
      sandboxNotes = { setup: true, pinned: isPinnedImage(sandbox.image) };
      if (proposedPatch) {
        setupTree = join(temp, "setup");
        await deps.git(repo, ["worktree", "add", "--quiet", "--detach", setupTree, proposedPatch.head]);
      }
      let ready = true;
      if (resolution) {
        // Online first, before the operator's setup: download the dependency plugin and the new version, and refresh lockfiles
        // so the setup and the offline checks see the bumped build. The offline resolution check below reads the result.
        const prefetch = resolutionCheckCommand(resolution, options.sandboxMavenSettings && resolution.tool === "maven" ? { mavenSettings: "/run/secrets/maven-settings.xml" } : {});
        deps.err(`setup in a sandbox (${sandboxLabel(online)}): resolve the bumped dependencies`);
        const result = await deps.check(tree, prefetch, online, options.signal);
        if (result.code !== 0) { checks.push({ ...result, command: "setup: resolve the bumped dependencies" }); ready = false; }
        else writeRefreshedLockfiles(tree, parseResolutionOutput(result.output, resolution).lockfiles);
      }
      if (ready) for (const command of options.sandboxSetup) {
        if (options.signal?.aborted) { ready = false; break; }
        deps.err(`setup in a sandbox (${sandboxLabel(online)}): ${command}`);
        const result = await deps.check(setupTree ?? tree, command, online, options.signal);
        if (result.code !== 0) { checks.push({ ...result, command: `setup: ${command}` }); ready = false; break; }
      }
      if (ready && !options.signal?.aborted) {
        deps.err("checking that the sandbox has no network");
        const canary = await deps.check(tree, NETWORK_CANARY, offline, options.signal);
        checks.push({ ...canary, command: "network-off canary" });
        ready = canary.code === 0;
      }
      if (ready) await checkResolution(offline, true);
      if (ready && !blocked) for (const command of options.test ?? []) { if (options.signal?.aborted) break; deps.err(`running in a sandbox (${sandboxLabel(offline)}): ${command}`); checks.push(await deps.check(tree, command, offline, options.signal)); }
    } else {
      if (sandbox) sandboxNotes = { setup: false, pinned: isPinnedImage(sandbox.image) };
      if (!options.signal?.aborted) await checkResolution(sandbox, Boolean(sandbox && (sandbox.backend === "smolvm" || !sandbox.network)));
      if (!blocked) for (const command of options.test ?? []) { if (options.signal?.aborted) break; deps.err(`running${sandbox ? ` in a sandbox (${sandboxLabel(sandbox)})` : ""}: ${command}`); checks.push(await deps.check(tree, command, sandbox, options.signal)); }
    }
    const cancelledBeforeCommit = async (): Promise<FixOutcome> => {
      const outcome: FixOutcome = { ...common, cancelled: true, changed: false, committed: false, verified: false, checks };
      await remember(outcome);
      return outcome;
    };
    if (options.signal?.aborted) return cancelledBeforeCommit();
    if (blocked) {
      // The edit is in the build files but the build still resolves the vulnerable version: a pull request would claim a fix
      // that is not there. Nothing is committed; the advisory says what to change instead.
      deps.err(`the bump did not take effect (${blocked.replace(/\.$/, "")}); no commit and no pull request`);
      const advisory = javaAdvisoryNote(finding, `0 changed the build files, but ${blocked}`);
      const outcome: FixOutcome = { ...common, changed: false, committed: false, verified: false, checks, ...(advisory ? { advisory } : {}) };
      await remember(outcome);
      return outcome;
    }
    const verified = checks.every(check => check.code === 0) && !thread.failed;

    if (proposedPatch && checks.length) {
      const checkedPatch = await readBoundedPatch();
      if (checkedPatch.head !== proposedPatch.head || checkedPatch.patch !== proposedPatch.patch) {
        throw new Error("Checks changed the approved Pi fix. No commit was created.");
      }
    }
    await deps.git(tree, proposedPatch ? ["--literal-pathspecs", "add", "--", ...proposedPatch.paths] : ["add", "-A"]);
    // A clean machine or an Actions runner has no git identity; use a neutral one rather than fail the commit.
    const configured = (await deps.git(tree, ["config", "user.email"]).catch(() => "")).trim();
    const identity = configured ? [] : ["-c", "user.name=0", "-c", "user.email=noreply@0.security"];
    if (proposedPatch) {
      const currentBranch = (await deps.git(tree, ["symbolic-ref", "HEAD"])).trim();
      const stagedHead = (await deps.git(tree, ["rev-parse", "HEAD"])).trim();
      const stagedPatch = await deps.git(tree, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--"]);
      if (currentBranch !== `refs/heads/${branch}` || stagedHead !== proposedPatch.head || stagedPatch !== proposedPatch.patch) {
        throw new Error("The staged change differs from the approved Pi fix. No commit was created.");
      }
    }
    if (options.signal?.aborted) return cancelledBeforeCommit();
    await deps.git(tree, [...identity, ...(proposedPatch ? ["-c", "core.hooksPath=/dev/null"] : []), "commit", "--quiet", "-m", `${commitSubject(named, conventions)}\n\nFinding ${finding.id}`]);
    let verifiedCommit: string | undefined;
    let verifiedParent: string | undefined;
    if (proposedPatch) {
      const [commit, parent, extraParent] = (await deps.git(tree, ["rev-list", "--parents", "-n", "1", "HEAD"])).trim().split(" ");
      const branchHead = (await deps.git(tree, ["rev-parse", "--verify", `refs/heads/${branch}`])).trim();
      if (!commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || branchHead !== commit || extraParent || parent !== proposedPatch.head) {
        throw new Error("The Pi fix commit does not have the approved base and branch. No pull request was opened.");
      }
      if (madeBranch?.previous) madeBranch.resetHead = commit;
      const committedPatch = await deps.git(tree, ["diff", "--binary", "--no-ext-diff", "--no-textconv", parent, commit, "--"]);
      if (committedPatch !== proposedPatch.patch) {
        throw new Error("The committed change differs from the approved Pi fix. No pull request was opened.");
      }
      verifiedCommit = commit;
      verifiedParent = parent;
    }
    committedBranch = true;
    const manifestRule = proposedPatch && !loaded?.fromRepo ? loaded?.manifestChecks?.find(rule =>
      rule.fingerprint === finding.fingerprint && rule.path === proposedPatch.primaryPath) : undefined;
    const manifestCheck = manifestRule && verifiedCommit && verifiedParent
      ? await compareManifestCheck(repo, manifestRule, verifiedParent, verifiedCommit) : undefined;
    if (manifestCheck) {
      const failures = manifestCheck.failingIds.length ? ` (${manifestCheck.failingIds.join(", ")})` : "";
      deps.err(`manifest check ${manifestCheck.verdict} ${manifestCheck.reasons.join(", ")}${failures}`);
    }
    const reportedCommit = verifiedCommit ?? (await deps.git(tree, ["rev-parse", "--verify", "HEAD"]).catch(() => "")).trim();
    const outcome: FixOutcome = { ...common, changed: true, committed: true, checks, verified,
      ...(FIX_OBJECT_ID.test(reportedCommit) ? { commit: reportedCommit } : {}) };
    // The fix is the other trigger for a variant hunt: the tree now holds the fix, so a site that still has the bug stands out.
    const followUp = async (done: FixOutcome): Promise<FixOutcome> => {
      // A version bump has no code pattern to hunt for: no variant thread, no model spend.
      if (proposal || direct.applied || !deps.variants || options.variants === false || !finding.dbPath || !finding.scanId || finding.variantOf) return done;
      const parent: VariantParent = {
        id: finding.id, dbPath: finding.dbPath, scanId: finding.scanId, title: finding.title, category: finding.category, severity: finding.severity, description: finding.description,
        ...(finding.path ? { path: finding.path } : {}), ...(finding.startLine ? { startLine: finding.startLine } : {}), ...(finding.endLine ? { endLine: finding.endLine } : {}), ...(finding.rootCause ? { rootCause: finding.rootCause } : {}),
      };
      const gate = new VariantBudget(budget);
      gate.record(done.costUsd);
      let totalTokens = done.tokens ?? 0;
      let tokensKnown = done.tokens !== undefined;
      const recordChild = (child: { costUsd?: number; tokens?: number }) => {
        gate.record(child.costUsd);
        if (child.tokens === undefined) tokensKnown = false;
        else totalTokens += child.tokens;
      };
      const run = () => ({ timeout: options.timeout, budget: String(gate.allowance(variantCap)), signal: options.signal,
        ...scanModelField(options), provider: options.provider, reasoning: options.reasoning });
      const result = (details: NonNullable<FixOutcome["variants"]>): FixOutcome => {
        const { costUsd: _cost, tokens: _tokens, ...rest } = done;
        return { ...rest, ...(tokensKnown ? { tokens: totalTokens } : {}), ...(gate.known ? { costUsd: gate.spent } : {}), variants: details };
      };
      const empty = { created: 0, rescanned: { fixed: 0, open: 0, unchecked: 0 } };
      if (gate.allowance(variantCap) <= 0) {
        deps.err(`variants skipped: ${gate.stoppedReason}`);
        return result({ ...empty, error: gate.stoppedReason });
      }
      try {
        if (!fixClient) { const connection = await connect(options, deps); fixClient = connection.client; stopConsole ??= connection.stop; }
        const store = { store: deps.variants, err: deps.err, sleep: deps.sleep };
        const folder = tree;
        const rescanned = await rescanVariants(fixClient, store, folder, parent, run());
        // No pending sites means no rescan thread and no spend.
        if (rescanned.threadId || rescanned.error) recordChild(rescanned);
        if (gate.allowance(variantCap) <= 0) {
          deps.err(`variant hunt skipped: ${gate.stoppedReason}`);
          return result({ created: 0, rescanned: rescanSummary(rescanned), error: gate.stoppedReason });
        }
        const commit = (await deps.git(tree, ["rev-parse", "HEAD"]).catch(() => "")).trim();
        const hunt = await huntVariants(fixClient, store, folder, parent, run(), commit ? { fixCommit: commit } : {});
        recordChild(hunt);
        const error = (!gate.known ? gate.stoppedReason : undefined) ?? hunt.error ?? rescanned.error;
        deps.err(`variants: ${hunt.created.length} recorded, ${rescanned.items.length} checked again${error ? ` (${error})` : ""}`);
        return result({ created: hunt.created.length, rescanned: rescanSummary(rescanned), ...(error ? { error } : {}) });
      } catch (error) {
        const message = error instanceof Error ? error.message.split("\n")[0]! : String(error);
        deps.err(`warning: the variant hunt did not run (${message})`);
        gate.record(undefined);
        tokensKnown = false;
        return result({ ...empty, error: message });
      }
    };
    if (!options.pr) {
      deps.err(`committed on ${branch}; not pushed (--no-pr).`);
      const done = await followUp(outcome);
      await remember(done);
      return manifestCheck ? { ...done, manifestCheck } : done;
    }

    if (!host) throw new Error("No pull request host was selected.");
    if (workbenchFix && (!verifiedCommit || !verifiedParent)) throw new Error("Workbench publication requires the validated Pi fix commit.");
    let push: VerifiedFixPush | undefined;
    if (verifiedCommit && verifiedParent) {
      push = { commit: verifiedCommit, expectedRemoteHead };
      pendingPublication = { ...outcome, publicationReceipt: { destinationId: host.destinationId, base: base.name,
        parent: verifiedParent, expectedRemoteHead } };
      committedFix = pendingPublication;
      // Save the exact object and destination before the first remote write.
      await deps.record?.({ repo, fingerprint: finding.fingerprint, outcome: pendingPublication });
    }
    const draft = isDraft(verified, conventions, !checks.length && !options.ready);
    const footer = [footerText(conventions), linkIssue ? `Issue: ${linkIssue}` : undefined].filter(Boolean).join("\n\n") || undefined;
    const body = pullRequestBody(finding, thread.reply, checks, footer, draft && verified && !checks.length,
      conventions?.bodyTemplate ? { template: conventions.bodyTemplate, ...(ticket ? { ticket } : {}) } : undefined, direct.applied, sandboxNotes,
      manifestCheck?.verdict === "PASS" && push?.commit === manifestCheck.candidateCommit && verifiedParent === manifestCheck.baseCommit
        ? manifestCheck : undefined);
    let pullRequest: NonNullable<FixOutcome["pullRequest"]>;
    try { pullRequest = await publish(body, draft, push); }
    catch (error) {
      const retry = push ? "run this command with --retry-publication to retry the saved commit" : `run this command again to retry, or push it yourself with: git push origin ${branch}`;
      throw new Error(`${firstLine(error)} No pull request was opened. The fix is committed on branch ${branch} in ${repo} and kept; ${retry}`);
    }
    const opened: FixOutcome = await followUp({ ...outcome, pullRequest });
    await remember(opened);
    return manifestCheck ? { ...opened, manifestCheck } : opened;
  } catch (error) {
    if (proposal) throw new PiFixExecutionError(error, {
      costUsd: proposal.costUsd, tokens: proposal.tokens, costUnknown: proposal.costUnknown,
    }, pendingPublication ?? committedFix);
    throw error;
  } finally {
    stopConsole?.();
    if (setupTree && repo) await deps.git(repo, ["worktree", "remove", "--force", setupTree]).catch(() => undefined);
    if (tree && repo) await deps.git(repo, ["worktree", "remove", "--force", tree]).catch(() => undefined);
    // A branch this run made and never committed to is only clutter.
    if (madeBranch && !committedBranch) {
      if (madeBranch.previous && madeBranch.resetHead && FIX_OBJECT_ID.test(madeBranch.resetHead)) {
        await deps.git(madeBranch.repo, ["update-ref", `refs/heads/${madeBranch.branch}`, madeBranch.previous, madeBranch.resetHead]).catch(() => undefined);
      } else if (!madeBranch.previous) {
        await deps.git(madeBranch.repo, ["branch", "-D", madeBranch.branch]).catch(() => undefined);
      }
    }
    if (temp) deps.removeTemp(temp);
    if (cache) rmSync(cache, { recursive: true, force: true });
  }
}

const FIX_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.trim();

/** The reviewers named in the policy plus, when it asks, the CODEOWNERS owners of the file. The file is read from the base branch as committed. */
async function chooseReviewers(deps: FixDeps, repo: string, baseRef: string, conventions: PullRequestConventions, path: string | undefined): Promise<string[]> {
  const named = conventions.reviewers ?? [];
  if (!conventions.reviewersFromCodeowners || !path) return named;
  for (const file of CODEOWNERS_PATHS) {
    const text = await deps.git(repo, ["show", `${baseRef}:${file}`]).catch(() => undefined);
    if (text === undefined) continue;
    const owners = reviewersFromCodeowners(text, path);
    if (!owners.length) deps.err(`no CODEOWNERS entry covers ${path.slice(0, 80)}; no reviewer was added from it`);
    return [...new Set([...named, ...owners])].slice(0, MAX_REVIEWERS);
  }
  deps.err("reviewersFromCodeowners is on but the base branch has no CODEOWNERS file");
  return named;
}

/** Labels that exist (or can be made) and reviewers go on the pull request. A refusal is a warning: the pull request is already open. */
async function decoratePullRequest(host: Host, url: string, conventions: PullRequestConventions, warn: (text: string) => void): Promise<void> {
  const number = Number(/\/(?:pull|pull-requests)\/(\d+)$/.exec(url)?.[1]);
  if (!Number.isInteger(number) || number < 1) { warn(`could not tell the pull request number from ${url}; labels and reviewers were not added`); return; }
  try {
    let labels: string[] = [];
    if (conventions.labels?.length) {
      const repo = await host.currentRepo();
      if (!repo) warn("could not tell the repository, so the labels were skipped");
      else {
        const checked = await host.issues(repo).ensureLabels(conventions.labels);
        for (const warning of checked.warnings) warn(`warning: ${warning}`);
        labels = checked.usable;
      }
    }
    if (labels.length) await host.editPullRequest(number, { addLabels: labels });
  } catch (error) { warn(`warning: labels were not added (${error instanceof Error ? error.message.split("\n")[0]!.slice(0, 160) : "unknown error"})`); }
  if (conventions.reviewers?.length) {
    try { await host.editPullRequest(number, { addReviewers: conventions.reviewers }); }
    catch (error) { warn(`warning: reviewers were not requested (${error instanceof Error ? error.message.split("\n")[0]!.slice(0, 160) : "unknown error"})`); }
  }
}

/** A dependency finding that points at a Maven or Gradle build file. */
export function isJavaDependencyFinding(finding: Pick<FindingToFix, "title" | "description" | "path">): boolean {
  return /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/.test(finding.path ?? "") && (parseDependencyFinding(`${finding.title}\n${finding.description}`) !== undefined || dependencyHead(`${finding.title}\n${finding.description}`) !== undefined);
}

/** The package, version and advisory id a dependency finding names, with or without a fixed version. */
function dependencyHead(text: string): { name: string; currentVersion: string; advisory: string } | undefined {
  const head = /(?:^|\s)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+([0-9][0-9A-Za-z._+-]*)\s+has\s+((?:GHSA|CVE|OSV|PYSEC|GO|RUSTSEC)-[A-Za-z0-9-]+)/.exec(text);
  return head ? { name: head[1]!, currentVersion: head[2]!, advisory: head[3]! } : undefined;
}

/**
 * The advisory written when a Java dependency finding gets no change: it names the dependency, where it is declared, why
 * 0 did not change it and what a person can do. Plain text from structured fields only; no finding prose is copied, so
 * nothing from the repository ends up in a mention, link or markup.
 */
export function javaAdvisoryNote(finding: Pick<FindingToFix, "title" | "description" | "path">, reason: string): string | undefined {
  const text = `${finding.title}\n${finding.description}`;
  const head = dependencyHead(text);
  if (!head) return undefined;
  const fixed = parseDependencyFinding(text)?.fixedVersion;
  const clean = (value: string): string => value.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return [
    `Advisory (no pull request was opened): ${head.name} ${head.currentVersion} is affected by ${head.advisory}.`,
    `Declared in: ${clean(finding.path ?? "unknown")}`,
    fixed ? `Lowest fixed version from the advisory: ${fixed}` : "Fixed version: the advisory names none, so 0 did not pick one.",
    reason ? `Why nothing changed: ${clean(reason)}` : "Why nothing changed: the fix attempt produced no edit.",
    fixed
      ? `What to do: raise ${head.name} to ${fixed} or newer where your build sets it (a parent POM, a BOM or a version catalog outside this repository may own it), then run your tests.`
      : `What to do: check the advisory for a mitigation or a replacement library, exclude or remove the dependency if the affected code is unused, and watch for a fixed release.`,
  ].join("\n");
}

type ThreadOutcome = { id?: string; reply?: string; error?: string; failed: boolean; tokens?: number; timedOut: boolean; budgetExhausted: boolean; costUsd?: number; costUnknown?: true };

export type DirectJavaBump =
  | { applied: true; log: string; summary: string; tool: BuildTool; name: string; fixedVersion: string }
  | { applied: false; reason: string; /** A Java dependency finding whose advisory names no fixed version: write the advisory, change nothing. */ advisoryOnly?: true };

/**
 * Edit the version of a Maven or Gradle dependency named by a dependency finding. `reason` is empty when the finding is not
 * one. A dependency declared nowhere in the repository (transitive) is pinned with a managed entry or a Gradle constraint.
 */
export function directJavaBump(tree: string, finding: Pick<FindingToFix, "title" | "description" | "path">): DirectJavaBump {
  const text = `${finding.title}\n${finding.description}`;
  const parsed = parseDependencyFinding(text);
  if (!parsed) return isJavaDependencyFinding(finding) ? { applied: false, reason: "the advisory names no fixed version", advisoryOnly: true } : { applied: false, reason: "" };
  const head = dependencyHead(text);
  // Pin a transitive package only for a finding that came from a Maven or Gradle build file, in the build tool that file names:
  // a package of another ecosystem with a group/name shape (Composer) must never become a Maven pin.
  const java = isJavaDependencyFinding(finding);
  const prefer = /(?:^|\/)pom\.xml$/.test(finding.path ?? "") ? "maven" as const : "gradle" as const;
  const result = bumpJavaDependency(tree, { name: parsed.name, fixedVersion: parsed.fixedVersion, currentVersion: parsed.currentVersion, transitive: java, ...(java ? { prefer } : {}), ...(head ? { advisory: head.advisory } : {}) });
  if (!result.applied) return { applied: false, reason: result.reason };
  const lines = result.edits.map(edit => result.transitive ? `${edit.path}:${edit.line} ${edit.where}: ${edit.now}` : `${edit.path}:${edit.line} ${edit.where}: ${edit.was} to ${edit.now}`);
  const what = result.transitive
    ? `0 pinned ${parsed.name}, a transitive dependency at ${parsed.currentVersion}, to the lowest fixed version, ${parsed.fixedVersion}, with ${result.tool === "maven" ? "a dependencyManagement entry in the root pom.xml" : "a dependency constraint"}. It adds no direct dependency.`
    : `0 changed the version of ${parsed.name} from ${parsed.currentVersion} to the lowest fixed version, ${parsed.fixedVersion}, where the repository sets it.`;
  return {
    applied: true, tool: result.tool, name: parsed.name, fixedVersion: parsed.fixedVersion,
    log: `${result.transitive ? "pinned transitive" : "changed"} ${parsed.name} to ${parsed.fixedVersion} directly (no model call): ${lines.join("; ")}`,
    summary: `${what} The version edit used no model.\n\n${lines.map(line => `- ${line}`).join("\n")}`,
  };
}

async function runThread(client: ConsoleClient, deps: FixDeps, folder: string, finding: FindingToFix, options: FixOptions, budget: number, policy?: FixPolicy, sandboxed = false): Promise<ThreadOutcome> {
  const unspent = { failed: true, costUsd: 0, tokens: 0, timedOut: false, budgetExhausted: false };
  if (options.signal?.aborted) return unspent;
  const deadline = Date.now() + Number(options.timeout) * 1000;
  const created = asJson(asJson(await client.request("POST", "/api/console/sessions", { runtime: { ...scanModelField(options) }, title: `Fix: ${finding.title}`.slice(0, 120), costCeilingUsd: budget })).session);
  const id = String(created.id);
  const path = `/api/console/sessions/${encodeURIComponent(id)}`;
  if (!await configureThreadWorkspace(client, path, folder, deadline, options.signal)) {
    return options.signal?.aborted ? { ...unspent, id }
      : { ...unspent, id, timedOut: true, error: "Remediation timed out during session setup." };
  }
  await client.request("POST", `${path}/messages`, { text: fixPrompt(finding, { tests: options.test ?? [], policy, sandboxed, ...(isJavaDependencyFinding(finding) ? { skill: "java-dependency-fix" } : options.sandboxProfile === "java" ? { skill: "java-security-fix" } : {}) }) });
  deps.err(`working in thread ${id} (budget $${Number(budget.toFixed(4))})`);
  const { snapshot, timedOut, interrupted, unsettled } = await waitForThread(client, deps, id, deadline, false, () => options.signal?.aborted === true);
  if (unsettled) return { id, failed: true, budgetExhausted: false, timedOut, costUnknown: true,
    error: interrupted ? "Remediation cancelled before usage settled." : "Remediation timed out before usage settled." };
  const done = finishedThread(snapshot);
  const costUsd = done.usage.costUnavailable !== true && typeof done.usage.costUsd === "number" && Number.isFinite(done.usage.costUsd) && done.usage.costUsd >= 0 ? done.usage.costUsd : undefined;
  const tokens = typeof done.usage.inputTokens === "number" && typeof done.usage.outputTokens === "number" ? done.usage.inputTokens + done.usage.outputTokens : undefined;
  return { id, reply: done.reply, error: done.error, failed: done.failed && !timedOut, ...(tokens !== undefined ? { tokens } : {}), timedOut, budgetExhausted: asJson(done.session).costCeilingExceeded === true, ...(interrupted && costUsd === undefined ? { costUnknown: true as const } : {}), ...(costUsd !== undefined ? { costUsd } : {}) };
}

/** One report per failed check: exit code, command and the last 15 lines. Check output comes from the sandboxed build, so terminal control characters (escape sequences) are dropped. */
export function failedCheckReports(checks: CheckResult[]): string[] {
  const plain = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
  return checks.filter((c) => c.code !== 0).map((c) => `check failed (exit ${c.code}): ${plain(c.command).replace(/\n/g, " ")}\n${plain(c.output.trim()).split("\n").slice(-15).map((line) => `  | ${line}`).join("\n")}`);
}

export function registerFixCommand(program: Command, deps: FixDeps = defaults): void {
  const collect = (value: string, previous: string[] = []) => [...previous, value];
  consoleTransportOptions(program.command("fix <finding>")
    .description("Fix one finding in an isolated git work tree and open a pull request for review")
    .option("--host <host>", "Code host: github, bitbucket-cloud or bitbucket-dc (inferred from origin)")
    .option("--bitbucket-url <url>", "Bitbucket Data Center HTTPS base URL, including any context path (or BITBUCKET_URL)")
    .option("--repo <dir>", "Git repository the finding is in (default: the current directory)")
    .option("--local-model", "Use a local Responses connection for bounded attached remediation (OpenAI by default)")
    .option("--engine-receipt <id>", "Recover a pinned remediation proposal from an attached engine without requesting inference")
    .option("--engine-workspace <path>", "Absolute path to the pinned checkout on the attached engine")
    .option("--base <branch>", "Branch to start from and open the pull request against (default: the remote's default branch)")
    .option("--test <command>", "Check to run after the change; repeat for several. A failing check makes the pull request a draft", collect)
    .option("--ready", "Open the pull request ready for review even when no --test ran. Without it, a pull request with no checks is a draft")
    .addOption(new Option("--sandbox <mode>", "Run the --test commands in a container (docker) or an offline microVM on a Linux KVM host (smolvm) instead of on this machine").choices(["docker", "smolvm"]))
    .option("--sandbox-profile <profile>", "Use the pinned Maven/JDK 21 verifier: online dependency setup then offline verify (java)")
    .option("--sandbox-maven-settings <file>", "Owner-only short-lived Maven credentials outside the repository; read-only mount for online setup only; setup output withheld")
    .option("--sandbox-image <image>", "Image for --sandbox docker, for example maven:3-eclipse-temurin-21. It must hold the tools and dependencies the tests need")
    .option("--sandbox-network", "Give the sandbox network access (to download dependencies). Off by default")
    .option("--sandbox-setup <command>", "With --sandbox docker: run this once with the network on to download dependencies (for example mvn -q test), then run the --test checks with the network off; repeat for several", collect)
    .option("--policy <file>", "Policy file (.json or .yaml) of approved libraries and fix rules; any path you name, relative to the current directory. Default: ~/.0/fix-policy.json|yaml|yml")
    .option("--policy-bundle <file|https-url>", "Signed policy bundle to use instead of --policy; refused unless its Ed25519 signature matches a --policy-bundle-key or --policy-bundle-key-file and its version is newer than the last one accepted")
    .option("--policy-bundle-key <key>", "Ed25519 public key as inline text (PEM, base64 or hex; never a path) allowed to sign policy bundles; repeat for several. Also ZERO_POLICY_BUNDLE_KEY", collect)
    .option("--policy-bundle-key-file <path>", "File holding an Ed25519 public key allowed to sign policy bundles: an absolute path, not a symlink, outside the current folder and every repository being fixed (--repo); repeat for several. Also ZERO_POLICY_BUNDLE_KEY_FILE", collect)
    .option("--ticket <key>", "Ticket key such as SEC-123 for the {ticket} placeholder in your policy's pull request settings")
    .option("--reviewer <name>", "Ask this person or team to review the pull request (Bitbucket Cloud: the account UUID in braces); repeat or separate with commas. Adds to the policy's reviewers", collect)
    .option("--codeowners", "Also ask the CODEOWNERS owners of the changed file, read from the base branch (.github/, the root, docs/ or .bitbucket/)")
    .option("--draft", "Always open the pull request as a draft, even when every check passed")
    .option("--link-issue <key>", "Issue key such as SEC-123 to link: it goes in front of the title and in the body, where Jira's code host integrations find it, and fills {ticket}")
    .option("--repo-policy", "Also read fix-policy.* or .zero/fix-policy.* from the repository being fixed (untrusted content; off by default)")
    .option("--no-variants", "Do not rescan the recorded variants or hunt for the same bug at other sites after the fix")
    .option("--variant-budget <usd>", "Spend cap for each variant thread, in USD", String(DEFAULT_VARIANT_BUDGET_USD))
    .option("--retry-publication", "Republish the exact saved Pi fix commit as a draft without another model call")
    .option("--pi", "Require a bounded Pi proposal for a model-backed fix")
    .option("--source-file <path>", "Select a tracked source file for a finding without a recorded location")
    .option("--include-file <path>", "Approve up to two additional tracked files for the proposal", collect)
    .option("--no-pr", "Commit on the fix branch but do not push or open a pull request")
    .option("--budget <usd>", "Stop when the estimated spend reaches this many USD", String(DEFAULT_BUDGET_USD))
    .option("--provider <provider>", "API provider for bounded Pi remediation")
    .option("--reasoning <effort>", "Reasoning effort for bounded Pi remediation on a model that supports it")
    .option("--model <model>", `Model for the fix thread (default: ${DEFAULT_SCAN_MODEL_HELP})`)
    .option("--timeout <seconds>", "Maximum seconds to wait for the fix", String(DEFAULT_TIMEOUT_SECONDS))
    .addOption(new Option("--format <format>", "Output: text or json").choices(["text", "json"]))
    )
    .addHelpText("after", "\nNothing is pushed to the base branch and nothing is merged: the change goes to a branch named 0/fix-<id>, and running it again updates the same pull request.\nIn the macOS workbench, --test commands run in an offline SmolVM snapshot. Otherwise, without --sandbox they run on this machine with your privileges. With --sandbox docker they run in a container with no network, limited memory, CPU and processes, a copy of the work tree and none of your environment variables; the pull request says so only when every check passed there.\nA pull request is a draft when a check failed or when no --test ran; --ready opens it ready in the second case, --draft always opens a draft.\nExit codes: 0 a change was committed and no --test check failed (with no --test, 0 does not mean the change was checked; see the draft rule above), 1 no change, a failed check or a failed thread, 2 usage error, 3 stopped at the budget or time limit.")
    .action(async (finding: string, options: FixOptions, command: Command) => {
      const cancellation = new AbortController();
      const interrupt = trapInterrupts(undefined, () => cancellation.abort());
      try {
        const typed = (name: string): boolean => ["cli", "env"].includes(String(command.getOptionValueSource(name)));
        const outcome = await runFix(finding, await (await import("../central-policy/apply.js")).applyCentralPolicyToFix(applyWorkflowDefaults("fix", { ...options, signal: cancellation.signal }, command), { typedBudget: typed("budget"), typedTimeout: typed("timeout"), git: deps.git, err: deps.err }), deps);
        if (!outcome) return;
        if (options.format !== "json") for (const text of failedCheckReports(outcome.checks)) deps.err(text);
        if (options.format === "json") deps.out(JSON.stringify(outcome, null, 2));
        else if (outcome.pullRequest) deps.out(`${outcome.pullRequest.created ? "Opened" : "Updated"} ${outcome.pullRequest.draft ? "draft " : ""}pull request: ${outcome.pullRequest.url}`);
        else if (outcome.committed) deps.out(`Committed on ${outcome.branch}.`);
        else deps.out(outcome.advisory ? `No change was made.\n\n${outcome.advisory}` : "No change was made.");
        process.exitCode = outcome.budgetExhausted || outcome.timedOut ? 3 : outcome.changed && outcome.verified ? 0 : 1;
      } catch (error) { finishWithError(error, { err: deps.err }, options.format === "json"); }
      finally {
        if (interrupt.requested()) process.exitCode = interrupt.exitCode();
        interrupt.dispose();
      }
    });
}
