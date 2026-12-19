/**
 * The `bitbucket-pr` Sentinel trigger. It reviews Bitbucket pull requests with the same code `0security sentinels bitbucket review`
 * uses (scan the changed files, publish Code Insights, keep one summary comment and a few inline comments), and writes each
 * result as one activation on the Sentinel. It does not start a model turn of its own: the scan has its own spend limit.
 *
 * A pull request reaches it two ways: a poll of the open pull requests, or a signed webhook delivery that names one pull request.
 * Both go through `runBitbucketTrigger`, so draft, fork, size and replay rules are the same.
 * The token is read from the environment variable the trigger names. It is never stored and never logged.
 */
import type { SentinelDataStore } from "@0/engine/storage";
import type { Sentinel, SentinelActivation, SentinelBitbucketPrConfig, SentinelTrigger } from "@0/engine/shared";
import { bitbucketNativeRefusal } from "../enterprise-bridge.js";
import type { PullRequest } from "../bitbucket/client.js";
import { ReviewPausedError, reviewPullRequest, type ReviewOutcome } from "../bitbucket/review.js";
import { createReviewer, type Reviewer, type ReviewerSettings } from "../bitbucket/service.js";
import { describeOutcome } from "../bitbucket/watch.js";
import { oneLine } from "./pr-review.js";

/** Reviews one poll starts. The rest wait for the next poll. */
export const MAX_BITBUCKET_REVIEWS_PER_POLL = 3;
/** The trigger cursor keeps 200 entries; a poll with more open pull requests could not be remembered. */
const MAX_POLLED = 190;

/** Starts the error of an activation that was stopped by a lapsed license before anything was posted. Such a turn does not count as handled, so the review runs again once a key is installed. */
const PAUSED_PREFIX = "Paused: ";

export interface DeliveredPullRequest { pr: PullRequest; event: "opened" | "updated" }

export interface BitbucketRunDeps {
  store: SentinelDataStore;
  sentinel: Sentinel;
  trigger: SentinelTrigger;
  automationId: string;
  via: "poll" | "check" | "webhook";
  now: () => number;
  isEnabled: () => boolean | Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  /**
   * Evaluated at the start of every poll or delivery, before every review, and after a scan before anything is published.
   * A string stops reviewing and says why; null lets it go on. Defaults to the bitbucket-native license check, read again each time.
   */
  pausedReason?: () => string | null;
  /** Test seam; the default builds the real client and scan runner. */
  reviewer?: (settings: ReviewerSettings) => Reviewer;
}
export interface BitbucketRunResult { cursor?: Record<string, string>; lastStatus: string; lastError?: string }

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 400);
const isoAt = (ms: number) => new Date(ms).toISOString();
const sameCommit = (a: string, b: string) => a.slice(0, 12) === b.slice(0, 12);

export function reviewerSettings(config: SentinelBitbucketPrConfig, token: string): ReviewerSettings {
  return {
    platform: config.platform, repo: config.repo, checkout: config.checkout, token, baseUrl: config.baseUrl, allowInsecureHttp: config.allowInsecureHttp,
    budget: String(config.budgetUsd), model: config.model, maxFiles: config.maxFiles, maxInline: config.maxInline, reportId: config.reportId,
    comments: config.comments, insights: config.insights, secretVariables: [config.tokenEnv],
  };
}

export async function runBitbucketTrigger(deps: BitbucketRunDeps, delivered?: DeliveredPullRequest): Promise<BitbucketRunResult> {
  const config = deps.trigger.bitbucket;
  if (!config) return { lastStatus: "blocked", lastError: "The trigger has no Bitbucket settings." };
  // The review trigger is the paid native integration. Unlicensed, it stays visible on the Sentinel with this message and the server keeps running.
  const pausedReason = deps.pausedReason ?? bitbucketNativeRefusal;
  const refusal = pausedReason();
  if (refusal) return { lastStatus: "blocked", lastError: refusal };
  const token = ((deps.env ?? process.env)[config.tokenEnv] ?? "").trim();
  if (!token) return { lastStatus: "blocked", lastError: `Set ${config.tokenEnv} on the machine that runs 0 to a token that can read pull requests, write comments and write Code Insights.` };
  let reviewer: Reviewer;
  try {
    reviewer = (deps.reviewer ?? createReviewer)(reviewerSettings(config, token));
  } catch (error) { return { lastStatus: "blocked", lastError: message(error) }; }

  const { store, sentinel, trigger } = deps;
  const seen: Record<string, string> = {};
  // A webhook that arrives before the first poll must not start a cursor: the first poll would then review every open pull request instead of recording them.
  const remember = !delivered || trigger.cursor !== undefined;
  let candidates: DeliveredPullRequest[] = [];
  if (delivered) {
    candidates = [delivered];
    for (const [key, value] of Object.entries(trigger.cursor ?? {})) seen[key] = value;
  } else {
    let open: PullRequest[];
    try {
      open = await reviewer.client.listOpenPullRequests(reviewer.owner, reviewer.repo);
      if (open.length > MAX_POLLED) throw new Error(`More than ${MAX_POLLED} open pull requests.`);
    } catch (error) { return { lastStatus: "blocked", lastError: `Bitbucket could not be read: ${message(error)}` }; }
    const openKeys = new Set(open.map(pr => String(pr.id)));
    for (const [key, value] of Object.entries(trigger.cursor ?? {})) if (openKeys.has(key)) seen[key] = value;
    if (!trigger.cursor) {
      // The first poll only records what is already open; it never reviews old pull requests. A draft or fork is left out so it is reviewed once it qualifies.
      for (const pr of open) if (!pr.draft && !pr.fork) seen[String(pr.id)] = pr.headSha;
      return { cursor: seen, lastStatus: "baseline" };
    }
    for (const pr of open) {
      const was = seen[String(pr.id)];
      if (was && sameCommit(was, pr.headSha)) continue;
      candidates.push({ pr, event: was ? "updated" : "opened" });
    }
  }

  const state = {
    get: (key: string) => seen[key.slice(key.lastIndexOf("#") + 1)],
    set: (key: string, sha: string) => { seen[key.slice(key.lastIndexOf("#") + 1)] = sha; },
  };
  let lastStatus = "idle"; let lastError: string | undefined; let reviews = 0;
  for (const { pr, event } of candidates) {
    if (!(await deps.isEnabled())) break;
    // The license can lapse between two reviews of one poll; nothing after the lapse is reviewed or posted, and it is not remembered, so it resumes with a key.
    const lapsed = pausedReason();
    if (lapsed) { lastStatus = "blocked"; lastError = lapsed; break; }
    const id = String(pr.id);
    const handled = () => { if (remember) seen[id] = pr.headSha; };
    if (!config.events.includes(event)) { handled(); continue; }
    const key = `bitbucket:${trigger.id}:${pr.id}:${pr.headSha}`;
    const skip = !pr.open ? "closed" : pr.draft ? "draft" : pr.fork ? "fork" : undefined;
    const record = async (status: SentinelActivation["status"], extra: { error?: string; note?: string }, idempotencyKey: string) => {
      const info: Record<string, string | number> = { repo: config.repo, pr: pr.id, headSha: pr.headSha, base: pr.baseBranch.slice(0, 200), head: pr.headBranch.slice(0, 200), title: oneLine(pr.title, 300), event };
      return await store.createActivation({
        sentinelId: sentinel.id, sentinelVersion: sentinel.version, status, skills: [...sentinel.skills], automationId: deps.automationId,
        trigger: { kind: "bitbucket-pr", automationId: deps.automationId, triggerId: trigger.id, event: info },
        ...(extra.error ? { error: extra.error } : {}), ...(extra.note ? { note: extra.note } : {}), startedAt: isoAt(deps.now()), ...(status !== "running" ? { finishedAt: isoAt(deps.now()) } : {}),
      }, { via: deps.via, idempotencyKey });
    };
    if (skip) {
      // Recorded once per head commit. A draft or fork is not remembered in the cursor, so it is reviewed when it becomes ready.
      if (skip !== "closed" && !(await store.getTurnByKey(sentinel.id, `${key}:${skip}`))) await record("skipped", { error: `Skipped: ${skip} pull request.` }, `${key}:${skip}`);
      continue;
    }
    const prior = await store.getTurnByKey(sentinel.id, key);
    if (prior && !(prior.status === "skipped" && prior.error?.startsWith(PAUSED_PREFIX))) { handled(); continue; }
    // A spend limit that is reached refuses the review. It is recorded once per pull request commit and tried again after the limit resets.
    const refusal = await store.budgetRefusal(sentinel.id, trigger.id, deps.now());
    if (refusal) {
      if (!(await store.getTurnByKey(sentinel.id, `${key}:budget`))) await record("skipped", { error: refusal }, `${key}:budget`);
      lastStatus = "budget"; lastError = refusal;
      break;
    }
    if (reviews >= MAX_BITBUCKET_REVIEWS_PER_POLL) break;
    reviews += 1;
    const started = await record("running", {}, key);
    const runSettings = reviewerSettings(config, token);
    runSettings.metricIdentity = { sentinelId: sentinel.id, triggerId: trigger.id, activationId: started.id };
    runSettings.budget = String(Math.min(config.budgetUsd, sentinel.runBudgetUsd ?? Infinity, trigger.runBudgetUsd ?? Infinity));
    const runModel = trigger.runModel ?? (config.model ? undefined : sentinel.model);
    if (runModel) {
      runSettings.model = runModel.model; runSettings.providerId = runModel.providerId;
      if (runModel.reasoning) runSettings.reasoning = runModel.reasoning;
    }
    const built = (deps.reviewer ?? createReviewer)(runSettings);
    const runReviewer = { ...built, runner: { scan: async (item: PullRequest) => { const result = await built.runner.scan(item); const reason = pausedReason(); if (reason) throw new ReviewPausedError(reason); return result; } } };
    let outcome: ReviewOutcome;
    try {
      outcome = await reviewPullRequest(pr, { client: reviewer.client, runner: runReviewer.runner, state, pausedReason }, reviewer.review);
    } catch (error) {
      if (error instanceof ReviewPausedError) {
        // The license lapsed during the scan. Nothing was posted. The pull request is not remembered, so it is reviewed once a key is installed.
        lastStatus = "blocked"; lastError = error.reason;
        await store.updateActivation(started.id, { status: "skipped", error: `${PAUSED_PREFIX}${error.reason}`, finishedAt: isoAt(deps.now()) });
        break;
      }
      // A failed review is not retried until the pull request changes: a retry on every poll would spend the budget again each time.
      lastStatus = "error"; lastError = `Pull request ${pr.id}: ${message(error)}`;
      await store.updateActivation(started.id, { status: "failed", error: lastError, finishedAt: isoAt(deps.now()) });
      handled();
      continue;
    }
    handled();
    if (outcome.status === "skipped") { await store.updateActivation(started.id, { status: "skipped", finishedAt: isoAt(deps.now()) }); continue; }
    await store.updateActivation(started.id, { status: "completed", note: oneLine(describeOutcome(outcome), 400), ...(outcome.status === "reviewed" && outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}), finishedAt: isoAt(deps.now()) });
    if (lastStatus !== "error") lastStatus = "reviewed";
  }
  return { ...(remember ? { cursor: seen } : {}), lastStatus, ...(lastError ? { lastError } : {}) };
}
