/**
 * `0 findings review-comments <file> --gitlab`: one merge request thread per new finding on an added line, from GitLab CI.
 *
 * The merge request comes from the CI variables (CI_API_V4_URL, CI_PROJECT_ID, CI_MERGE_REQUEST_IID); the token from
 * ZERO_GITLAB_TOKEN (a project access token with the api scope: CI_JOB_TOKEN cannot create threads). Without the token a hint
 * is printed and nothing fails. Merge requests from forks are refused. Each thread sits on its line through the merge
 * request's diff_refs; GitLab quick actions and references in model text are defused on top of the shared neutralising.
 *
 * Idempotent like the GitHub review: every note carries a hidden marker with the key and a digest of the whole set. The same
 * set again posts nothing; a new set posts new threads, then the bot's earlier ones are blanked and resolved. Lines GitLab
 * refuses to place are listed in one summary thread instead.
 */
import { repoRelativePath } from "@0/engine/shared";
import {
  addedLines, capAndKey, changedFromGit, digestOf, markerOf, normalisePrefix, readReviewFindings, renderComment, selectOnDiff, str, supersededOf,
} from "./findings-review-core.js";
import { UsageError } from "./output.js";

export const GITLAB_TOKEN_VARIABLE = "ZERO_GITLAB_TOKEN";
const MAX_PAGES = 30;
const SHA = /^[0-9a-f]{40}$/;
const ID = /^[1-9][0-9]{0,18}$/;
const DISCUSSION_ID = /^[0-9a-f]{1,64}$/;
const ZWSP = "​";

export interface GitLabResponse { status: number; body: string }
export interface GitLabDeps {
  out(text: string): void;
  err(text: string): void;
  readText(path: string): string;
  git(args: string[]): Promise<string>;
  env: Record<string, string | undefined>;
  /** One call to the GitLab API; the token goes in the PRIVATE-TOKEN header, never in the URL. */
  request(method: string, url: string, token: string, body?: unknown): Promise<GitLabResponse>;
}

export interface GitLabOptions { key?: string; max?: string; pathPrefix?: string; diffBase?: string; author?: string; commit?: string }
export interface GitLabOutcome { action: "posted" | "unchanged" | "cleared" | "none" | "skipped"; comments: number; superseded: number; outsideDiff: number; overCap: number; rejected: number; reason?: string }

export const fetchGitLab: GitLabDeps["request"] = async (method, url, token, body) => {
  const response = await fetch(url, {
    method, redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "PRIVATE-TOKEN": token, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.text() };
};

class GitLabError extends Error { constructor(readonly status: number, message: string) { super(message); } }

/**
 * Lines GitLab would act on, defused: a line that starts with `/word` is a quick action (`/merge`, `/approve`), so it gets a
 * zero-width space in front, inside code fences too; outside fences `!12`, `~label`, `%milestone`, `$12` and `&12` references
 * get one after the sigil. Mentions and `#12` are already defused by the shared neutralising.
 */
export function defuseGitLab(markdown: string): string {
  let fence: string | undefined;
  return markdown.split("\n").map(line => {
    const run = /^(`{3,})/.exec(line)?.[1];
    if (run && (fence === undefined || line.trim() === fence)) { fence = fence === undefined ? run : undefined; return line; }
    const safe = line.replace(/^(\s*)\/(?=[A-Za-z_])/, `$1${ZWSP}/`);
    return fence !== undefined ? safe : safe.replace(/(&amp;|[!~%$])(?=[\w"'])/g, `$1${ZWSP}`);
  }).join("\n");
}

// eslint-disable-next-line no-control-regex
const cut = (text: string, max = 200): string => text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

function apiBase(value: string | undefined): string {
  let url: URL;
  try { url = new URL(value ?? ""); } catch { throw new UsageError("CI_API_V4_URL must be the GitLab API URL, for example https://gitlab.com/api/v4."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new UsageError("CI_API_V4_URL must use https.");
  if (url.username || url.password || url.search || url.hash) throw new UsageError("CI_API_V4_URL must be a plain API URL.");
  return url.href.replace(/\/+$/, "");
}

interface Note { id: number; body?: string; author?: { username?: string } }
interface Discussion { id: string; notes?: Note[] }
interface DiffRefs { base_sha?: string; start_sha?: string; head_sha?: string }

export async function runGitLabReviewComments(file: string, options: GitLabOptions, deps: GitLabDeps): Promise<GitLabOutcome> {
  const { max, key } = capAndKey(options);
  const prefix = normalisePrefix(options.pathPrefix);
  const env = deps.env;
  const idle = (reason: string): GitLabOutcome => ({ action: "skipped", comments: 0, superseded: 0, outsideDiff: 0, overCap: 0, rejected: 0, reason });

  const iid = env.CI_MERGE_REQUEST_IID ?? "";
  if (!ID.test(iid)) throw new UsageError("--gitlab runs in a merge request pipeline (CI_MERGE_REQUEST_IID is not set).");
  const project = env.CI_PROJECT_ID ?? "";
  if (!ID.test(project)) throw new UsageError("CI_PROJECT_ID must be the numeric project id.");
  // A fork's pipeline runs in the fork; a fork's merge request run in the target project runs code the target does not own.
  const source = env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID, target = env.CI_MERGE_REQUEST_PROJECT_ID ?? project;
  if (source !== project || target !== project) throw new UsageError("This merge request comes from a fork: threads are posted only for merge requests within one project.");
  const token = env[GITLAB_TOKEN_VARIABLE] ?? "";
  if (!token) {
    deps.err(`No ${GITLAB_TOKEN_VARIABLE}: no merge request threads. Add a project access token (api scope, Reporter role or higher) as a masked CI/CD variable named ${GITLAB_TOKEN_VARIABLE}; CI_JOB_TOKEN cannot create threads.`);
    return idle("no-token");
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f]/.test(token)) throw new UsageError(`${GITLAB_TOKEN_VARIABLE} holds whitespace or control characters.`);
  const base = apiBase(env.CI_API_V4_URL);
  const findings = readReviewFindings(deps.readText(file), prefix);

  const mr = `${base}/projects/${project}/merge_requests/${iid}`;
  const call = async <T>(method: string, url: string, body?: unknown): Promise<T> => {
    const response = await deps.request(method, url, token, body);
    if (response.status < 200 || response.status >= 300) {
      let detail = "";
      try { const parsed = JSON.parse(response.body) as { message?: unknown; error?: unknown }; detail = cut(typeof parsed.message === "string" ? parsed.message : JSON.stringify(parsed.message ?? parsed.error ?? "")); } catch { /* not JSON */ }
      throw new GitLabError(response.status, `GitLab answered ${response.status} to ${method} ${url.slice(base.length).replace(/\?.*$/, "")}${detail ? `: ${detail}` : ""}`);
    }
    return (response.body ? JSON.parse(response.body) : {}) as T;
  };
  const pages = async <T>(url: string): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const batch = await call<T[]>("GET", `${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      if (!Array.isArray(batch)) break;
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  };

  const info = await call<{ source_project_id?: number; target_project_id?: number; sha?: string; diff_refs?: DiffRefs | null }>("GET", mr);
  if (String(info.source_project_id) !== project || String(info.target_project_id) !== project) throw new UsageError("This merge request comes from a fork: threads are posted only for merge requests within one project.");
  const refs = info.diff_refs ?? {};
  if (![refs.base_sha, refs.start_sha, refs.head_sha].every(sha => SHA.test(str(sha)))) throw new UsageError("GitLab has not computed this merge request's diff yet; run the job again.");
  const head = refs.head_sha!;
  // CI_MERGE_REQUEST_SOURCE_BRANCH_SHA is set (to the source head) only in merged results pipelines, where CI_COMMIT_SHA is the merge.
  const scanned = (options.commit ?? (env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || env.CI_COMMIT_SHA || "")).toLowerCase();
  if (scanned && !SHA.test(scanned)) throw new UsageError("--commit must be the full 40-character sha of the merge request head.");
  // A push after this pipeline started moves the lines; its own pipeline comments on them.
  if (scanned && scanned !== head) {
    deps.err(`The merge request moved on to ${head.slice(0, 7)} since this scan of ${scanned.slice(0, 7)}; no threads (the newer pipeline posts them).`);
    return idle("outdated");
  }
  const login = options.author ?? str((await call<{ username?: string }>("GET", `${base}/user`)).username);
  if (!login) throw new UsageError("GitLab did not name the token's user; pass --author.");

  // GitLab's own diff is what a thread must land on; --diff-base reads the local clone instead.
  const oldPaths = new Map<string, string>();
  let changed: Map<string, Set<number>>;
  if (options.diffBase) changed = await changedFromGit(options.diffBase, deps.git);
  else {
    changed = new Map();
    let entries: Array<{ old_path?: string; new_path?: string; diff?: string; deleted_file?: boolean }>;
    try { entries = await pages(`${mr}/diffs`); }
    catch (error) {
      // GitLab before 15.7 has no /diffs.
      if (!(error instanceof GitLabError) || error.status !== 404) throw error;
      entries = (await call<{ changes?: typeof entries }>("GET", `${mr}/changes`)).changes ?? [];
    }
    for (const entry of entries) {
      const path = repoRelativePath(entry.new_path);
      if (!path || entry.deleted_file || typeof entry.diff !== "string") continue;
      oldPaths.set(path, repoRelativePath(entry.old_path) ?? path);
      addedLines(entry.diff, path, changed);
    }
  }

  const selection = selectOnDiff(findings, changed, max);
  const threads = selection.kept.map(({ finding, line }) => ({ path: finding.path, line, body: defuseGitLab(renderComment(finding)) }));
  const digest = digestOf(threads);
  const marker = `${markerOf(key)}digest=${digest} -->`;
  const stats = { outsideDiff: selection.outsideDiff, overCap: selection.overCap };

  const superseded = supersededOf(key);
  const live = (await pages<Discussion>(`${mr}/discussions`)).filter(discussion => {
    const first = discussion.notes?.[0];
    return DISCUSSION_ID.test(str(discussion.id)) && typeof first?.id === "number" && first.author?.username === login && str(first.body).startsWith(markerOf(key)) && !str(first.body).startsWith(superseded);
  });
  const retire = async (discussions: Discussion[], note: string): Promise<void> => {
    for (const discussion of discussions) {
      await call("PUT", `${mr}/notes/${discussion.notes![0]!.id}`, { body: `${superseded}\n${note}` });
      try { await call("PUT", `${mr}/discussions/${discussion.id}?resolved=true`); }
      catch (error) { if (!(error instanceof GitLabError)) throw error; /* a thread GitLab cannot resolve stays open, blanked */ }
    }
  };

  if (!threads.length) {
    await retire(live, `No new findings on changed lines at ${head.slice(0, 7)}.`);
    return { action: live.length ? "cleared" : "none", comments: 0, superseded: live.length, rejected: 0, ...stats };
  }
  if (live.some(discussion => str(discussion.notes![0]!.body).startsWith(marker))) return { action: "unchanged", comments: threads.length, superseded: 0, rejected: 0, ...stats };

  const posted = new Set<string>();
  const rejected: typeof threads = [];
  for (const thread of threads) {
    const position = { position_type: "text", base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: head, old_path: oldPaths.get(thread.path) ?? thread.path, new_path: thread.path, new_line: thread.line };
    try {
      const created = await call<Discussion>("POST", `${mr}/discussions`, { body: `${marker}\n${thread.body}`, position });
      posted.add(str(created.id));
    } catch (error) {
      // A line GitLab does not place in its diff (for example after a rebase) is refused alone: list it in the summary.
      if (!(error instanceof GitLabError) || (error.status !== 400 && error.status !== 422)) throw error;
      rejected.push(thread);
    }
  }
  if (rejected.length || selection.overCap) {
    const listed = rejected.map(thread => `- \`${thread.path.replace(/`/g, "")}:${thread.line}\` ${thread.body.split("\n")[0]}`);
    const summary = [
      marker,
      `**0security**: ${threads.length} new finding${threads.length === 1 ? "" : "s"} on changed lines${rejected.length ? `; ${rejected.length} GitLab could not place on a line, listed here` : ""}${selection.overCap ? `; ${selection.overCap} more not shown (limit ${max})` : ""}. All findings: the job's scan report.`,
      ...(listed.length ? ["", ...listed] : []),
    ].join("\n");
    const created = await call<Discussion>("POST", `${mr}/discussions`, { body: summary });
    posted.add(str(created.id));
    if (rejected.length) deps.err(`GitLab refused ${rejected.length} inline position(s); they are listed in a summary thread.`);
  }
  const older = live.filter(discussion => !posted.has(discussion.id));
  await retire(older, `Superseded by a newer 0security review at ${head.slice(0, 7)}.`);
  return { action: "posted", comments: threads.length - rejected.length, superseded: older.length, rejected: rejected.length, ...stats };
}
