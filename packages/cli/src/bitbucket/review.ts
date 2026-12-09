/**
 * Review one Bitbucket pull request: scan what it changes, publish a Code Insights report for the head commit, keep one
 * summary comment up to date and put at most a few inline comments on the lines the pull request changed.
 *
 * Re-running is safe. A pull request whose head commit was already reviewed is skipped. Comments carry a marker, so a
 * second run edits the summary, leaves unchanged inline comments alone and removes the ones whose finding is gone.
 * Nothing the scan produced is copied into a comment without removing links, markup and @mentions first.
 */
import { createHash } from "node:crypto";
import { buildCodeInsights, readInsightFindings, readScanState, scanCompletion, DEFAULT_REPORT_ID, type InsightFinding, type ScanState } from "../code-insights.js";
import { withoutOutOfScope } from "../commands/findings-upload.js";
import { oneLine } from "../web/pr-review.js";
import type { BitbucketClient, PullRequest, PullRequestComment } from "./client.js";
import { parseDiff } from "./diff.js";

/** What the checkout step hands back: the exact commit that was scanned and the scan's JSON report. */
export interface ScanResult {
  /** All 40 characters of the head commit that was scanned. */
  sha: string;
  /** Text of `0security scan --format json`. */
  json: string;
  /** Exit code of the scan: 0 done, 1 finding at the fail level or failure, 3 stopped early. */
  exitCode: number;
}
/** Thrown when a review must stop because it is paused (for example the license lapsed). Not a failed review: nothing is remembered, so it is retried when the pause ends. */
export class ReviewPausedError extends Error {
  constructor(readonly reason: string) { super(reason); this.name = "ReviewPausedError"; }
}

export interface ReviewRunner { scan(pr: PullRequest): Promise<ScanResult> }

/** Remembers which head commit of each pull request was reviewed. */
export interface ReviewState { get(key: string): string | undefined; set(key: string, sha: string): void }

export interface ReviewOptions {
  reportId?: string;
  maxFiles?: number;
  maxInline?: number;
  comments?: boolean;
  insights?: boolean;
}

export type ReviewOutcome =
  | { status: "skipped"; reason: "closed" | "draft" | "fork" | "unchanged" }
  | { status: "too-large"; files: number }
  | { status: "reviewed"; sha: string; total: number; inlinePosted: number; inlineRemoved: number; partial: boolean; warnings: string[]; costUsd?: number };

/** What the scan says it spent, from its JSON report. Undefined when the report has no cost. */
function scanCost(json: string): number | undefined {
  try { const cost = (JSON.parse(json) as { costUsd?: unknown }).costUsd; return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined; } catch { return undefined; }
}

export const prKey = (pr: Pick<PullRequest, "platform" | "owner" | "repo" | "id">): string => `${pr.platform}:${pr.owner}/${pr.repo}#${pr.id}`;
const sameCommit = (a: string, b: string): boolean => a.slice(0, 12) === b.slice(0, 12);

const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"];
const bySeverity = (a: InsightFinding, b: InsightFinding) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);

const marker = (reportId: string, key: string) => `[0-review:${reportId}:${key}]`;
export const findingKey = (finding: InsightFinding): string => createHash("sha256").update(`${finding.path ?? ""}\n${finding.line}\n${finding.cwe ?? finding.ruleId}`).digest("hex").slice(0, 12);

const FENCE_LANGUAGE: Record<string, string> = { java: "java", kt: "kotlin", py: "python", js: "javascript", ts: "typescript", tsx: "tsx", jsx: "jsx", go: "go", rb: "ruby", php: "php", cs: "csharp", rs: "rust", xml: "xml", yml: "yaml", yaml: "yaml", sql: "sql", sh: "bash" };
const MAX_FIX_CHARS = 1200;

/** The suggested code in a fence the code itself cannot close early. Markdown inside a fence is shown as text, so it is not rewritten. */
function fixBlock(fix: string, path?: string): string {
  const code = fix.replace(/^Suggested replacement:\s*/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!code.trim()) return "";
  const clipped = code.length > MAX_FIX_CHARS ? `${code.slice(0, MAX_FIX_CHARS).replace(/\n[^\n]*$/, "")}\n...` : code;
  const fence = "`".repeat(Math.max(3, ...(clipped.match(/`+/g) ?? []).map(run => run.length + 1)));
  const language = FENCE_LANGUAGE[(path?.split(".").pop() ?? "").toLowerCase()] ?? "";
  return `${fence}${language}\n${clipped}\n${fence}`;
}

/**
 * One inline comment: what is wrong and why, how to fix it in words, then the code change in a fence. Bitbucket Cloud and
 * Data Center both render fenced code in comments. The marker and the "Reported by 0" line stay last, as the update and
 * removal logic find the comment by that marker.
 */
function inlineBody(reportId: string, finding: InsightFinding): string {
  const lines = [`**${finding.severity.toUpperCase()}**: ${oneLine(finding.title, 160)}`];
  const meta = [oneLine(finding.ruleId, 80), finding.cwe].filter(Boolean).join(", ");
  if (meta) lines.push(`Rule: ${meta}`);
  if (finding.verdict) lines.push(`Verdict: ${oneLine(finding.verdict, 80)}`);
  const description = oneLine(finding.description ?? "", 500);
  const rationale = oneLine(finding.rationale ?? "", 600);
  const why = [description, rationale && rationale !== description ? rationale : ""].filter(Boolean).join(" ");
  if (why) lines.push(`**What and why:** ${why}`);
  const block = finding.fix ? fixBlock(finding.fix, finding.path) : "";
  const explanation = oneLine(finding.fixExplanation ?? "", 600);
  if (explanation) lines.push(`**How to fix:** ${explanation}`, ...(block ? ["Suggested change:", block] : []));
  else if (block) lines.push("**How to fix:** replace the flagged code with the change below, adapt it to the surrounding code, then run the review again to confirm the finding is gone.", block);
  lines.push("", `Reported by 0. Review it before you act on it. ${marker(reportId, findingKey(finding))}`);
  return lines.join("\n\n").replace(/\n\n\n/g, "\n\n");
}

function summaryBody(reportId: string, pr: PullRequest, sha: string, findings: InsightFinding[], extra: { partial: boolean; filesScanned: number; outside: number; inline: number; scan?: ScanState }): string {
  const count = (level: string) => findings.filter(finding => finding.severity === level).length;
  const failed = scanCompletion(extra.scan) === "failed";
  const lines = [failed
    ? `0 could not finish the review of ${extra.filesScanned} changed file${extra.filesScanned === 1 ? "" : "s"} at commit ${sha.slice(0, 7)}: the scan ${extra.scan!.status === "interrupted" ? "was interrupted" : "failed"}${extra.scan!.message ? ` (${oneLine(extra.scan!.message, 300)})` : ""}. This is not a clean result.`
    : `0 reviewed ${extra.filesScanned} changed file${extra.filesScanned === 1 ? "" : "s"} at commit ${sha.slice(0, 7)}.`];
  lines.push(findings.length
    ? `Found ${findings.length} issue${findings.length === 1 ? "" : "s"}: ${SEVERITY_ORDER.map(level => [level, count(level)] as const).filter(([, n]) => n).map(([level, n]) => `${n} ${level}`).join(", ")}.`
    : failed ? "No findings were reported before the scan stopped." : "No findings. This does not mean the code is safe; the scan covered only these files.");
  for (const finding of findings.slice(0, 10)) lines.push(`- ${finding.severity}: ${oneLine(finding.title, 120)}${finding.path ? ` (${oneLine(finding.path, 120)}${finding.line ? `:${finding.line}` : ""})` : ""}`);
  if (findings.length > 10) lines.push(`- and ${findings.length - 10} more in the Code Insights report`);
  if (extra.inline) lines.push(`${extra.inline} inline comment${extra.inline === 1 ? "" : "s"} on the changed lines.`);
  if (extra.outside) lines.push(`${extra.outside} finding${extra.outside === 1 ? " was" : "s were"} outside the changed files and left out.`);
  if (extra.partial) lines.push("The scan stopped before it reviewed everything (budget or time limit), so the result is partial.");
  lines.push("", `${marker(reportId, "summary")} Pull request ${pr.id}.`);
  return lines.join("\n");
}

/** Review one pull request and report the result. Throws when the scan or a required Bitbucket call fails. */
export async function reviewPullRequest(pr: PullRequest, deps: { client: BitbucketClient; runner: ReviewRunner; state: ReviewState; /** Checked before every write to Bitbucket (comment, report). A string stops the review with a ReviewPausedError. License-agnostic. */ pausedReason?: () => string | null }, options: ReviewOptions = {}): Promise<ReviewOutcome> {
  const reportId = options.reportId ?? DEFAULT_REPORT_ID;
  const { client } = deps;
  if (!pr.open) return { status: "skipped", reason: "closed" };
  if (pr.draft) return { status: "skipped", reason: "draft" };
  if (pr.fork) return { status: "skipped", reason: "fork" };
  const seen = deps.state.get(prKey(pr));
  if (seen && sameCommit(seen, pr.headSha)) return { status: "skipped", reason: "unchanged" };

  const guard = (): void => { const reason = deps.pausedReason?.(); if (reason) throw new ReviewPausedError(reason); };
  const comments = options.comments !== false;
  const summaryMarker = marker(reportId, "summary");
  const upsertSummary = async (body: string) => {
    if (!comments) return;
    guard();
    const existing = (await client.findComments(pr, summaryMarker))[0];
    guard();
    if (existing) await client.updateComment(pr, existing, body); else await client.addComment(pr, body);
  };

  const diff = await client.diff(pr);
  const files = parseDiff(diff.text);
  const maxFiles = options.maxFiles ?? 50;
  if (diff.truncated || files.length > maxFiles) {
    await upsertSummary([`0 did not review this pull request: it changes ${diff.truncated ? "too much" : `${files.length} files, more than the limit of ${maxFiles}`}.`, "", `${summaryMarker} Pull request ${pr.id}.`].join("\n"));
    deps.state.set(prKey(pr), pr.headSha);
    return { status: "too-large", files: files.length };
  }
  const changed = new Map(files.map(file => [file.path, file]));

  const result = await deps.runner.scan(pr);
  const warnings: string[] = [];
  const all = readInsightFindings(withoutOutOfScope(result.json).text);
  const inScope = all.filter(finding => finding.path !== undefined && changed.has(finding.path));
  const findings = inScope.slice().sort(bySeverity);
  const scan = readScanState(result.json);
  const partial = result.exitCode === 3 || scanCompletion(scan) === "incomplete";

  if (options.insights !== false) {
    guard();
    try { await client.publishInsights(buildCodeInsights(findings, client.platform, { reportId, ...(scan ? { scan } : {}) }), { owner: pr.owner, repo: pr.repo, commit: result.sha }); }
    catch (error) { warnings.push(`Code Insights: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400)); }
  }

  let inlinePosted = 0;
  let inlineRemoved = 0;
  if (comments) {
    const prefix = `[0-review:${reportId}:`;
    const existing = new Map<string, PullRequestComment>();
    for (const comment of await client.findComments(pr, prefix)) {
      const key = new RegExp(`\\[0-review:${reportId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:([0-9a-f]{12})\\]`).exec(comment.text)?.[1];
      if (key) existing.set(key, comment);
    }
    const wanted = new Map<string, { finding: InsightFinding; kind: "ADDED" | "CONTEXT" }>();
    for (const finding of findings) {
      const kind = changed.get(finding.path!)?.lines.get(finding.line);
      if (!kind) continue;
      const key = findingKey(finding);
      if (!wanted.has(key) && wanted.size < (options.maxInline ?? 10)) wanted.set(key, { finding, kind });
    }
    for (const [key, { finding, kind }] of wanted) {
      if (existing.has(key)) continue;
      guard();
      try { await client.addComment(pr, inlineBody(reportId, finding), { path: finding.path!, line: finding.line, kind }); inlinePosted++; }
      catch (error) { warnings.push(`Inline comment: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400)); }
    }
    for (const [key, comment] of existing) {
      if (wanted.has(key)) continue;
      guard();
      try { await client.deleteComment(pr, comment); inlineRemoved++; } catch { /* Not ours to remove, or already gone. */ }
    }
    await upsertSummary(summaryBody(reportId, pr, result.sha, findings, { partial, filesScanned: files.length, outside: all.length - inScope.length, inline: wanted.size, ...(scan ? { scan } : {}) }));
  }
  deps.state.set(prKey(pr), result.sha);
  return { status: "reviewed", sha: result.sha, total: findings.length, inlinePosted, inlineRemoved, partial, warnings, ...(scanCost(result.json) !== undefined ? { costUsd: scanCost(result.json)! } : {}) };
}
