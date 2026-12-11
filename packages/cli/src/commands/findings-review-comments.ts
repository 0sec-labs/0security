/**
 * `0 findings review-comments <sarif>`: one pull request review with an inline comment per new finding on a changed line.
 *
 * The findings come from a SARIF file (`0 scan --format sarif`). Only findings that sit on a line the pull request adds
 * get a comment; suppressed, out-of-scope and already-known ones never do. Everything a model wrote (title, message, fix)
 * is untrusted: it is cut to length and neutralised so it cannot mention people, reference issues, link, embed images or
 * inject HTML; replacement code goes in a fence longer than any backtick run inside it.
 *
 * Posting is idempotent: the review carries a hidden marker with its key and a digest of its comments. The same comments again post
 * nothing; new ones post a new review, then the bot's earlier reviews lose their comments and say they were superseded.
 * Fork pull requests and `pull_request_target` are refused. Without --pr the planned review is printed as JSON.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";
import type { Command } from "commander";
import { UNTRUSTED_GIT_BASE_CONFIG } from "@0/engine";
import { looksLikeSarif, repoRelativePath } from "@0/engine/shared";
import { runGh } from "../host/gh.js";
import { neutralise } from "./findings-issues.js";
import { finishWithError, UsageError } from "./output.js";

const exec = promisify(execFile);
export const REVIEW_MARKER = "<!-- 0security-review";
const KEY = /^[A-Za-z0-9._\/-]{1,64}$/;
/** The marker of one kind of review (`--key`): two scans in one workflow keep a review each. */
const markerOf = (key: string): string => `${REVIEW_MARKER} key=${key} `;
const supersededOf = (key: string): string => `${markerOf(key)}superseded -->`;
export const DEFAULT_MAX_COMMENTS = 20;
const MAX_COMMENTS_LIMIT = 50;
const MAX_SARIF_BYTES = 20 * 1024 * 1024;
const MAX_PAGES = 30;
const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
type Severity = typeof SEVERITIES[number];
const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
const REF = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}:-]{0,199}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

export interface ReviewFinding {
  path: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  title: string;
  ruleId: string;
  cwe?: string;
  description: string;
  fixExplanation?: string;
  fixCode?: string;
}

export interface ReviewComment { path: string; line: number; side: "RIGHT"; body: string }
export interface ReviewPlan { body: string; comments: ReviewComment[]; digest: string; considered: number; outsideDiff: number; overCap: number }

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);

function severityOf(result: Json): Severity {
  const properties = isObject(result.properties) ? result.properties : {};
  const named = str(properties.severity).toLowerCase();
  if ((SEVERITIES as readonly string[]).includes(named)) return named as Severity;
  const score = Number(properties["security-severity"]);
  if (Number.isFinite(score) && score > 0) return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "medium" : "low";
  return result.level === "error" ? "high" : result.level === "note" ? "low" : result.level === "none" ? "info" : "medium";
}

/** A path prefix (the scanned folder, relative to the repository root), or "" for the root. */
export function normalisePrefix(prefix: string | undefined): string {
  const value = (prefix ?? "").replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (value === "" || value === ".") return "";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.split("/").includes("..")) throw new UsageError("--path-prefix must be a folder inside the repository, relative to its root.");
  return value;
}

/**
 * Findings that could get a comment: located in a file, not suppressed, not labelled out of scope or already known.
 * Throws a short message for a file that is not SARIF.
 */
export function readReviewFindings(text: string, prefix = ""): ReviewFinding[] {
  if (!looksLikeSarif(text)) throw new UsageError("Expected a SARIF 2.1.0 file, for example from `0security scan --format sarif -o scan.sarif`.");
  const log = JSON.parse(text.replace(/^﻿/, "")) as Json;
  const findings: ReviewFinding[] = [];
  for (const run of list(log.runs).filter(isObject)) {
    const rules = new Map(list(isObject(run.tool) && isObject(run.tool.driver) ? run.tool.driver.rules : []).filter(isObject).map(rule => [str(rule.id), rule] as const));
    for (const result of list(run.results).filter(isObject)) {
      const kind = str(result.kind);
      if (kind && kind !== "fail") continue;
      if (list(result.suppressions).some(entry => isObject(entry) && (entry.status === undefined || entry.status === "accepted"))) continue;
      const properties = isObject(result.properties) ? result.properties : {};
      if (properties.scope === "out-of-scope" || properties.knownStatus === "already-known" || properties.syntheticLocation === true) continue;
      const physical = list(result.locations).filter(isObject).map(location => location.physicalLocation).find(isObject);
      const artifact = physical && isObject(physical.artifactLocation) ? physical.artifactLocation : undefined;
      const region = physical && isObject(physical.region) ? physical.region : undefined;
      const relative = repoRelativePath(artifact?.uri);
      const startLine = positive(region?.startLine);
      if (!relative || !startLine) continue;
      const endLine = Math.max(startLine, Math.min(positive(region?.endLine) ?? startLine, startLine + 50));
      const ruleId = str(result.ruleId) || "finding";
      const rule = rules.get(ruleId);
      const message = str(isObject(result.message) ? result.message.text : "");
      const title = str(properties.title) || message.split("\n").find(line => line.trim()) || str(isObject(rule?.shortDescription) ? rule.shortDescription.text : "") || ruleId;
      const fix = list(result.fixes).find(isObject);
      const replacement = fix ? list(fix.artifactChanges).filter(isObject).flatMap(change => list(change.replacements)).find(isObject) : undefined;
      const fixCode = replacement && isObject(replacement.insertedContent) ? str(replacement.insertedContent.text) : "";
      const fixExplanation = str(properties.fixExplanation) || (fix && isObject(fix.description) ? str(fix.description.text) : "");
      const tags = [...list(properties.tags), ...list(isObject(rule?.properties) ? rule.properties.tags : [])].map(str);
      const cwe = tags.map(tag => /\bCWE[-_/ ]?0*(\d{1,5})\b/i.exec(tag)).find(Boolean);
      findings.push({
        path: prefix ? `${prefix}/${relative}` : relative, startLine, endLine, severity: severityOf(result), title, ruleId,
        ...(cwe ? { cwe: `CWE-${Number(cwe[1])}` } : {}), description: message,
        ...(fixExplanation.trim() ? { fixExplanation } : {}), ...(fixCode.trim() ? { fixCode } : {}),
      });
    }
  }
  return findings;
}

/** Lines each file adds, from a unified diff (`git diff`, or the `patch` of one file from GitHub with `file` set). */
export function addedLines(diff: string, file?: string, into: Map<string, Set<number>> = new Map()): Map<string, Set<number>> {
  let path = file;
  let line = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) { path = undefined; inHunk = false; continue; }
    if (!inHunk && raw.startsWith("+++ ")) {
      const name = raw.slice(4).replace(/\t.*$/, "");
      path = name === "/dev/null" ? undefined : repoRelativePath(name.replace(/^b\//, ""));
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { line = Number(hunk[1]); inHunk = true; continue; }
    if (!inHunk || !path) continue;
    if (raw.startsWith("+")) { let set = into.get(path); if (!set) into.set(path, set = new Set()); set.add(line++); }
    else if (raw.startsWith(" ")) line++;
    else if (!raw.startsWith("-") && !raw.startsWith("\\")) inHunk = false;
  }
  return into;
}

/** Model text over several lines: each line neutralised (no mentions, references, links, images or HTML), the whole capped. */
export function neutraliseBlock(text: string, max: number, maxLines = 12): string {
  const capped = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  const lines = capped.replace(/\r\n?/g, "\n").split("\n").map(line => neutralise(line, max)).filter((line, index, all) => line || (index > 0 && all[index - 1]));
  return (lines.length > maxLines ? [...lines.slice(0, maxLines), "…"] : lines).join("\n").trim();
}

/** Code in a fence no backtick run inside it can close; control and direction characters removed, length capped. */
export function fenced(code: string, maxChars = 1500, maxLines = 30): string {
  // eslint-disable-next-line no-control-regex
  let text = code.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/g, "");
  const lines = text.split("\n");
  if (lines.length > maxLines) text = `${lines.slice(0, maxLines).join("\n")}\n…`;
  if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…`;
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

const label = (severity: Severity): string => `${severity[0]!.toUpperCase()}${severity.slice(1)}`;
const ruleSpan = (ruleId: string): string => `\`${ruleId.replace(/[`\s]/g, "").replace(/[^\w./:-]/g, "_").slice(0, 80) || "finding"}\``;

export function renderComment(finding: ReviewFinding): string {
  const parts = [`**${label(finding.severity)}**: ${neutralise(finding.title, 200)}`, `${ruleSpan(finding.ruleId)}${finding.cwe ? ` ${finding.cwe}` : ""}`];
  const description = finding.description.trim() !== finding.title.trim() ? neutraliseBlock(finding.description, 600, 6) : "";
  if (description) parts.push(description);
  if (finding.fixExplanation) parts.push(`**Fix:** ${neutraliseBlock(finding.fixExplanation, 800, 8)}`);
  if (finding.fixCode) parts.push(fenced(finding.fixCode));
  parts.push("<sub>0security, model-written: check before applying.</sub>");
  return parts.join("\n\n");
}

/** The review to post: findings on added lines, most severe first, at most `max` comments. Pure. */
export function planReview(findings: ReviewFinding[], changed: Map<string, Set<number>>, max = DEFAULT_MAX_COMMENTS, key = "scan"): ReviewPlan {
  const onDiff: Array<{ finding: ReviewFinding; line: number }> = [];
  for (const finding of findings) {
    const added = changed.get(finding.path);
    let line: number | undefined;
    for (let at = finding.startLine; added && at <= finding.endLine; at++) if (added.has(at)) { line = at; break; }
    if (line !== undefined) onDiff.push({ finding, line });
  }
  onDiff.sort((a, b) => SEVERITY_RANK[b.finding.severity] - SEVERITY_RANK[a.finding.severity] || a.finding.path.localeCompare(b.finding.path) || a.line - b.line);
  const seen = new Set<string>();
  const unique = onDiff.filter(({ finding, line }) => { const key = `${finding.path}\0${line}\0${finding.ruleId}`; if (seen.has(key)) return false; seen.add(key); return true; });
  const kept = unique.slice(0, max);
  const comments = kept.map(({ finding, line }) => ({ path: finding.path, line, side: "RIGHT" as const, body: renderComment(finding) }));
  const digest = createHash("sha256").update(JSON.stringify(comments)).digest("hex").slice(0, 32);
  const overCap = unique.length - kept.length;
  const body = [
    `${markerOf(key)}digest=${digest} -->`,
    `**0security**: ${comments.length} new finding${comments.length === 1 ? "" : "s"} on changed lines${overCap ? `; ${overCap} more not shown (limit ${max})` : ""}. All findings: the code scanning alerts.`,
  ].join("\n");
  return { body, comments, digest, considered: findings.length, outsideDiff: findings.length - onDiff.length, overCap };
}

export interface ReviewDeps {
  out(text: string): void;
  err(text: string): void;
  readText(path: string): string;
  gh(args: string[], input?: string): Promise<string>;
  git(args: string[]): Promise<string>;
  env: Record<string, string | undefined>;
}
const defaults: ReviewDeps = {
  out: text => process.stdout.write(`${text}\n`),
  err: text => process.stderr.write(`${text}\n`),
  readText(path) {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_SARIF_BYTES) throw new UsageError("The SARIF file must be a regular file of at most 20 MB.");
    return readFileSync(path, "utf8");
  },
  gh: runGh,
  git: async args => (await exec("git", [...UNTRUSTED_GIT_BASE_CONFIG, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout,
  env: process.env,
};

export interface ReviewOptions { key?: string; diffBase?: string; repo?: string; pr?: string; commit?: string; max?: string; pathPrefix?: string; author?: string; format?: string }
export interface ReviewOutcome { action: "printed" | "posted" | "unchanged" | "cleared" | "none"; comments: number; superseded: number; outsideDiff: number; overCap: number; inline?: boolean }

interface GhReview { id: number; body?: string; user?: { login?: string; type?: string } }

async function pages<T>(gh: ReviewDeps["gh"], path: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = JSON.parse(await gh(["api", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`])) as T[];
    if (!Array.isArray(batch)) break;
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function changedFromGit(base: string, deps: ReviewDeps): Promise<Map<string, Set<number>>> {
  if (!REF.test(base) || base.includes("..")) throw new UsageError("--diff-base must be a git ref such as origin/main or HEAD~1.");
  // The working tree against the base, as `0 scan --diff` compares it.
  return addedLines(await deps.git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", base, "--"]));
}

async function supersede(review: GhReview, repo: string, pr: number, marker: string, note: string, deps: ReviewDeps): Promise<void> {
  for (const comment of await pages<{ id: number }>(deps.gh, `repos/${repo}/pulls/${pr}/reviews/${review.id}/comments`)) {
    await deps.gh(["api", "--method", "DELETE", `repos/${repo}/pulls/comments/${comment.id}`]);
  }
  await deps.gh(["api", "--method", "PUT", `repos/${repo}/pulls/${pr}/reviews/${review.id}`, "--input", "-"], JSON.stringify({ body: `${marker}\n${note}` }));
}

export async function runReviewComments(file: string, options: ReviewOptions, deps: ReviewDeps = defaults): Promise<ReviewOutcome> {
  const max = options.max === undefined ? DEFAULT_MAX_COMMENTS : Number(options.max);
  if (!Number.isInteger(max) || max < 1 || max > MAX_COMMENTS_LIMIT) throw new UsageError(`--max must be a whole number from 1 to ${MAX_COMMENTS_LIMIT}.`);
  const key = options.key ?? "scan";
  if (!KEY.test(key)) throw new UsageError("--key may hold letters, digits, dots, dashes, underscores and slashes (at most 64).");
  const findings = readReviewFindings(deps.readText(file), normalisePrefix(options.pathPrefix));

  if (options.pr === undefined) {
    if (!options.diffBase) throw new UsageError("Name the base with --diff-base <ref> to print the review, or the pull request with --repo and --pr to post it.");
    const plan = planReview(findings, await changedFromGit(options.diffBase, deps), max, key);
    deps.out(JSON.stringify({ body: plan.body, comments: plan.comments, outsideDiff: plan.outsideDiff, overCap: plan.overCap }, null, 2));
    return { action: "printed", comments: plan.comments.length, superseded: 0, outsideDiff: plan.outsideDiff, overCap: plan.overCap };
  }

  if (deps.env.GITHUB_EVENT_NAME === "pull_request_target") throw new UsageError("Review comments are refused on pull_request_target: run on pull_request, which gives fork pull requests no token.");
  const repo = options.repo ?? deps.env.GITHUB_REPOSITORY ?? "";
  if (!REPO.test(repo)) throw new UsageError("Name the repository with --repo owner/name.");
  const pr = Number(options.pr);
  if (!Number.isInteger(pr) || pr < 1) throw new UsageError("--pr must be a pull request number.");
  const info = JSON.parse(await deps.gh(["api", `repos/${repo}/pulls/${pr}`])) as { head?: { sha?: string; repo?: { full_name?: string } | null }; base?: { repo?: { full_name?: string } } };
  const head = info.head?.repo?.full_name;
  if (!head || head !== info.base?.repo?.full_name) throw new UsageError("This pull request comes from a fork (or its head repository is gone): review comments are posted only for same-repository pull requests.");
  const commit = (options.commit ?? info.head?.sha ?? "").toLowerCase();
  if (!SHA.test(commit)) throw new UsageError("--commit must be the full 40-character sha of the pull request head.");

  // GitHub's own view of the change is what a comment must land on; --diff-base reads the local clone instead.
  let changed: Map<string, Set<number>>;
  if (options.diffBase) changed = await changedFromGit(options.diffBase, deps);
  else {
    changed = new Map();
    for (const entry of await pages<{ filename?: string; patch?: string }>(deps.gh, `repos/${repo}/pulls/${pr}/files`)) {
      const path = repoRelativePath(entry.filename);
      if (path && typeof entry.patch === "string") addedLines(entry.patch, path, changed);
    }
  }
  const plan = planReview(findings, changed, max, key);
  const stats = { outsideDiff: plan.outsideDiff, overCap: plan.overCap };

  const reviews = (await pages<GhReview>(deps.gh, `repos/${repo}/pulls/${pr}/reviews`)).filter(review => typeof review.id === "number" && str(review.body).startsWith(markerOf(key)));
  const ownBy = (login: string | undefined) => (review: GhReview) => (login ? review.user?.login === login : review.user?.type === "Bot");
  const superseded = supersededOf(key);
  const live = reviews.filter(ownBy(options.author)).filter(review => !str(review.body).startsWith(superseded));

  if (!plan.comments.length) {
    for (const review of live) await supersede(review, repo, pr, superseded, `No new findings on changed lines at ${commit.slice(0, 7)}.`, deps);
    return { action: live.length ? "cleared" : "none", comments: 0, superseded: live.length, ...stats };
  }
  if (live.some(review => str(review.body).includes(`digest=${plan.digest} `))) return { action: "unchanged", comments: plan.comments.length, superseded: 0, ...stats };

  const request = (comments: ReviewComment[], body: string) => deps.gh(["api", "--method", "POST", `repos/${repo}/pulls/${pr}/reviews`, "--input", "-"], JSON.stringify({ commit_id: commit, event: "COMMENT", body, comments }));
  let created: GhReview;
  let inline = true;
  try { created = JSON.parse(await request(plan.comments, plan.body)) as GhReview; }
  catch (error) {
    // A line GitHub does not place in the diff (for example after a force-push) rejects the whole review: post the list instead.
    if (!/\b422\b|Unprocessable|Validation Failed/i.test(error instanceof Error ? error.message : String(error))) throw error;
    inline = false;
    const listed = plan.comments.map(comment => `- \`${comment.path.replace(/`/g, "")}:${comment.line}\` ${comment.body.split("\n")[0]}`).join("\n");
    created = JSON.parse(await request([], `${plan.body}\n\n${listed}`)) as GhReview;
    deps.err("GitHub refused an inline position; the findings are listed in the review body instead.");
  }
  const older = reviews.filter(ownBy(options.author ?? created.user?.login)).filter(review => review.id !== created.id && !str(review.body).startsWith(superseded));
  for (const review of older) await supersede(review, repo, pr, superseded, `Superseded by a newer 0security review at ${commit.slice(0, 7)}.`, deps);
  return { action: "posted", comments: plan.comments.length, superseded: older.length, inline, ...stats };
}

export function registerFindingsReviewCommentsCommand(parent: Command, deps: ReviewDeps = defaults): void {
  parent.command("review-comments")
    .description("Post one pull request review with an inline comment per new finding on a changed line, from a SARIF file (or print it)")
    .argument("<file>", "SARIF 2.1.0 file from 0security scan --format sarif -o scan.sarif")
    .option("--repo <owner/name>", "Repository of the pull request (default: GITHUB_REPOSITORY)")
    .option("--pr <number>", "Pull request to review; without it the planned review is printed as JSON")
    .option("--diff-base <ref>", "Read the changed lines from git diff <ref> instead of the pull request's files on GitHub")
    .option("--commit <sha>", "Head commit the comments are for (default: the pull request's head)")
    .option("--key <name>", "Kind of review, so separate scans of one pull request keep a review each (for example the skill)", "scan")
    .option("--max <n>", `Most comments to post (1 to ${MAX_COMMENTS_LIMIT})`, String(DEFAULT_MAX_COMMENTS))
    .option("--path-prefix <dir>", "Folder that was scanned, relative to the repository root, when it is not the root")
    .option("--author <login>", "Login whose earlier reviews are replaced (default: the login that posts; bots only when nothing is posted)")
    .option("--format <format>", "Output: text or json", "text")
    .action(async (file: string, options: ReviewOptions) => {
      try {
        const outcome = await runReviewComments(file, options, deps);
        if (outcome.action === "printed") return;
        if (options.format === "json") { deps.out(JSON.stringify(outcome)); return; }
        const extra = `${outcome.outsideDiff} finding(s) not on a changed line${outcome.overCap ? `, ${outcome.overCap} over the limit` : ""}`;
        deps.out(outcome.action === "posted" ? `Posted a review with ${outcome.comments} comment(s)${outcome.inline === false ? " (listed in the body)" : ""}; ${outcome.superseded} earlier review(s) superseded; ${extra}.`
          : outcome.action === "unchanged" ? `The review is unchanged (${outcome.comments} comment(s)); nothing posted.`
          : outcome.action === "cleared" ? `No new findings on changed lines; ${outcome.superseded} earlier review(s) cleared.`
          : `No new findings on changed lines; nothing posted (${extra}).`);
      } catch (error) { finishWithError(error, { err: deps.err }, options.format === "json"); }
    });
}
