/**
 * `0 findings review-comments <sarif>`: one pull request review with an inline comment per new finding on a changed line.
 *
 * The findings come from a SARIF file (`0 scan --format sarif`) or the JSON report. Only findings that sit on a line the pull request adds
 * get a comment; suppressed, out-of-scope and already-known ones never do. Everything a model wrote (title, message, fix)
 * is untrusted: it is cut to length and neutralised so it cannot mention people, reference issues, link, embed images or
 * inject HTML; replacement code goes in a fence longer than any backtick run inside it.
 *
 * Posting is idempotent: the review carries a hidden marker with its key and a digest of its comments. The same comments again post
 * nothing; new ones post a new review, then the bot's earlier reviews lose their comments and say they were superseded.
 * Fork pull requests and `pull_request_target` are refused. Without --pr the planned review is printed as JSON.
 * The shared parts live in findings-review-core.ts; --gitlab posts merge request threads (findings-review-gitlab.ts).
 */
import type { Command } from "commander";
import { repoRelativePath } from "@0/engine/shared";
import { runGh } from "../host/gh.js";
import {
  addedLines, capAndKey, changedFromGit, DEFAULT_MAX_COMMENTS, digestOf, markerOf, MAX_COMMENTS_LIMIT, normalisePrefix, readReport, readReviewFindings,
  renderComment, runGit, selectOnDiff, str, supersededOf, type ReviewFinding,
} from "./findings-review-core.js";
import { fetchGitLab, GITLAB_TOKEN_VARIABLE, runGitLabReviewComments, type GitLabDeps, type GitLabOutcome } from "./findings-review-gitlab.js";
import { finishWithError, UsageError } from "./output.js";

export { addedLines, DEFAULT_MAX_COMMENTS, fenced, neutraliseBlock, normalisePrefix, readReviewFindings, renderComment, REVIEW_MARKER, type ReviewFinding } from "./findings-review-core.js";

const MAX_PAGES = 30;
const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

export interface ReviewComment { path: string; line: number; side: "RIGHT"; body: string }
export interface ReviewPlan { body: string; comments: ReviewComment[]; digest: string; considered: number; outsideDiff: number; overCap: number }

/** The review to post: findings on added lines, most severe first, at most `max` comments. Pure. */
export function planReview(findings: ReviewFinding[], changed: Map<string, Set<number>>, max = DEFAULT_MAX_COMMENTS, key = "scan"): ReviewPlan {
  const { kept, outsideDiff, overCap } = selectOnDiff(findings, changed, max);
  const comments = kept.map(({ finding, line }) => ({ path: finding.path, line, side: "RIGHT" as const, body: renderComment(finding) }));
  const digest = digestOf(comments);
  const body = [
    `${markerOf(key)}digest=${digest} -->`,
    `**0security**: ${comments.length} new finding${comments.length === 1 ? "" : "s"} on changed lines${overCap ? `; ${overCap} more not shown (limit ${max})` : ""}. All findings: the code scanning alerts.`,
  ].join("\n");
  return { body, comments, digest, considered: findings.length, outsideDiff, overCap };
}

export interface ReviewDeps {
  out(text: string): void;
  err(text: string): void;
  readText(path: string): string;
  gh(args: string[], input?: string): Promise<string>;
  git(args: string[]): Promise<string>;
  env: Record<string, string | undefined>;
  /** The GitLab API, for --gitlab. */
  gitlab?: GitLabDeps["request"];
}
const defaults: ReviewDeps = {
  out: text => process.stdout.write(`${text}\n`),
  err: text => process.stderr.write(`${text}\n`),
  readText: readReport,
  gh: runGh,
  git: runGit,
  env: process.env,
  gitlab: fetchGitLab,
};

export interface ReviewOptions { key?: string; diffBase?: string; repo?: string; pr?: string; commit?: string; max?: string; pathPrefix?: string; author?: string; format?: string; gitlab?: boolean }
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

async function supersede(review: GhReview, repo: string, pr: number, marker: string, note: string, deps: ReviewDeps): Promise<void> {
  for (const comment of await pages<{ id: number }>(deps.gh, `repos/${repo}/pulls/${pr}/reviews/${review.id}/comments`)) {
    await deps.gh(["api", "--method", "DELETE", `repos/${repo}/pulls/comments/${comment.id}`]);
  }
  await deps.gh(["api", "--method", "PUT", `repos/${repo}/pulls/${pr}/reviews/${review.id}`, "--input", "-"], JSON.stringify({ body: `${marker}\n${note}` }));
}

export async function runReviewComments(file: string, options: ReviewOptions, deps: ReviewDeps = defaults): Promise<ReviewOutcome> {
  const { max, key } = capAndKey(options);
  const findings = readReviewFindings(deps.readText(file), normalisePrefix(options.pathPrefix));

  if (options.pr === undefined) {
    if (!options.diffBase) throw new UsageError("Name the base with --diff-base <ref> to print the review, or the pull request with --repo and --pr to post it.");
    const plan = planReview(findings, await changedFromGit(options.diffBase, deps.git), max, key);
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
  if (options.diffBase) changed = await changedFromGit(options.diffBase, deps.git);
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

/** --gitlab: the merge request of this GitLab CI pipeline. */
export function runGitLabFromCli(file: string, options: ReviewOptions, deps: ReviewDeps = defaults): Promise<GitLabOutcome> {
  if (options.repo !== undefined || options.pr !== undefined) throw new UsageError("--gitlab reads the merge request from the CI variables: drop --repo and --pr.");
  const { gitlab: _ignored, ...rest } = options;
  return runGitLabReviewComments(file, rest, { out: deps.out, err: deps.err, readText: deps.readText, git: deps.git, env: deps.env, request: deps.gitlab ?? fetchGitLab });
}

export function registerFindingsReviewCommentsCommand(parent: Command, deps: ReviewDeps = defaults): void {
  parent.command("review-comments")
    .description("Post one pull request review with an inline comment per new finding on a changed line, from a SARIF file (or print it); --gitlab posts merge request threads")
    .argument("<file>", "SARIF 2.1.0 file from 0security scan --format sarif -o scan.sarif, or its JSON report")
    .option("--repo <owner/name>", "Repository of the pull request (default: GITHUB_REPOSITORY)")
    .option("--pr <number>", "Pull request to review; without it the planned review is printed as JSON")
    .option("--gitlab", `Post one thread per finding on the merge request of this GitLab CI pipeline (CI_* variables; token in ${GITLAB_TOKEN_VARIABLE})`)
    .option("--diff-base <ref>", "Read the changed lines from git diff <ref> instead of the pull request's files on GitHub")
    .option("--commit <sha>", "Head commit the comments are for (default: the pull request's head)")
    .option("--key <name>", "Kind of review, so separate scans of one pull request keep a review each (for example the skill)", "scan")
    .option("--max <n>", `Most comments to post (1 to ${MAX_COMMENTS_LIMIT})`, String(DEFAULT_MAX_COMMENTS))
    .option("--path-prefix <dir>", "Folder that was scanned, relative to the repository root, when it is not the root")
    .option("--author <login>", "Login whose earlier reviews are replaced (default: the login that posts; bots only when nothing is posted)")
    .option("--format <format>", "Output: text or json", "text")
    .action(async (file: string, options: ReviewOptions) => {
      try {
        if (options.gitlab) {
          const outcome = await runGitLabFromCli(file, options, deps);
          if (options.format === "json") { deps.out(JSON.stringify(outcome)); return; }
          const extra = `${outcome.outsideDiff} finding(s) not on a changed line${outcome.overCap ? `, ${outcome.overCap} over the limit` : ""}`;
          deps.out(outcome.action === "posted" ? `Posted ${outcome.comments} thread(s)${outcome.rejected ? `, ${outcome.rejected} listed in a summary thread` : ""}; ${outcome.superseded} earlier thread(s) resolved; ${extra}.`
            : outcome.action === "unchanged" ? `The threads are unchanged (${outcome.comments}); nothing posted.`
            : outcome.action === "cleared" ? `No new findings on changed lines; ${outcome.superseded} earlier thread(s) resolved.`
            : outcome.action === "skipped" ? "No merge request threads posted."
            : `No new findings on changed lines; nothing posted (${extra}).`);
          return;
        }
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
