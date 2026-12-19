/**
 * The git and gh steps that put one new file up as a pull request: a separate work tree on a branch, a commit of
 * only that file, a push, and `gh pr create` (or an edit of the open pull request for the branch). `threat-model --pr`
 * shares `defaultBase` and the default git and gh runners; `ci init --pr` runs the whole flow.
 * Nothing is pushed to the base branch and nothing is merged. Like threat-model, this takes git and gh as dependencies so
 * tests give fakes, and so they can move behind the Host port with the rest of the gh access.
 */
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { untrustedGitActionConfig, untrustedGitEnv } from "@0/engine";
import { writeFolderFile } from "../folder-files.js";

const exec = promisify(execFile);

export interface GitGh {
  git(cwd: string, args: string[]): Promise<string>;
  gh(cwd: string, args: string[]): Promise<string>;
}

export const defaultGitGh: GitGh = {
  async git(cwd, args) { return (await exec("git", ["-C", cwd, ...untrustedGitActionConfig(cwd), ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout; },
  async gh(cwd, args) { return (await exec("gh", args, { cwd, env: untrustedGitEnv(cwd), maxBuffer: 32 * 1024 * 1024 })).stdout; },
};

export const NO_COMMITS_MESSAGE = "This repository has no commits yet, so there is no branch to open a pull request against. Make a first commit and push it, then run this again (or pass --base <branch>).";

/** The branch a pull request opens against: the one asked for, else the remote's default branch, else the current one. */
export async function defaultBase(deps: Pick<GitGh, "git">, repo: string, requested?: string): Promise<{ ref: string; name: string }> {
  if (requested) return { ref: requested, name: requested.replace(/^origin\//, "") };
  try {
    const head = (await deps.git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
    if (head) return { ref: head, name: head.replace(/^origin\//, "") };
  } catch { /* no remote HEAD */ }
  // A repository with no commits has no HEAD to start from: say so instead of passing git's fatal through.
  let current: string;
  try { current = (await deps.git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(); }
  catch { throw new Error(NO_COMMITS_MESSAGE); }
  return { ref: "HEAD", name: current === "HEAD" ? "main" : current };
}

export interface FilePullRequest {
  repo: string;
  branch: string;
  base?: string;
  /** Path of the file from the repository root, with forward slashes. */
  path: string;
  content: string;
  commitMessage: string;
  title: string;
  body: string;
  /** Replace the file when the base branch already has it. */
  overwrite?: boolean;
  makeTemp(): string;
  removeTemp(path: string): void;
}

export interface FilePullRequestResult { url: string; created: boolean; branch: string; base: string }

/** Commit `path` alone on `branch` in a temporary work tree and open or update the pull request. The user's working tree is not touched. */
export async function openFilePullRequest(deps: GitGh, request: FilePullRequest): Promise<FilePullRequestResult> {
  const { repo, branch } = request;
  const base = await defaultBase(deps, repo, request.base);
  if (base.name === branch) throw new Error("Refusing to work on the base branch.");
  // Pick up reviewers' commits already on the branch, so running again adds to the pull request instead of replacing it.
  await deps.git(repo, ["fetch", "--quiet", "origin", branch]).catch(() => undefined);
  const remoteExists = await deps.git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).then(() => true, () => false);
  const existed = await deps.git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  const temp = request.makeTemp();
  const tree = join(temp, "tree");
  let committed = false;
  try {
    await deps.git(repo, ["worktree", "add", "--quiet", "-B", branch, tree, remoteExists ? `origin/${branch}` : base.ref]);
    if (!request.overwrite && (await deps.git(tree, ["ls-files", "--error-unmatch", "--", request.path]).then(() => true, () => false))) {
      throw new Error(`${request.path} already exists on ${remoteExists ? branch : base.name}. Use --force to replace it.`);
    }
    // The branch checked out decides what each folder on the path is: a link there must not carry the write out of the work tree.
    writeFolderFile(tree, request.path, request.content, 0o666);
    await deps.git(tree, ["add", "--", request.path]);
    const unchanged = await deps.git(tree, ["diff", "--cached", "--quiet"]).then(() => true, () => false);
    if (unchanged) throw new Error(`${request.path} is already what would be written; nothing to commit.`);
    // A clean machine has no git identity; use a neutral one rather than fail the commit.
    const configured = (await deps.git(tree, ["config", "user.email"]).catch(() => "")).trim();
    const identity = configured ? [] : ["-c", "user.name=0", "-c", "user.email=noreply@0.security"];
    await deps.git(tree, [...identity, "commit", "--quiet", "-m", request.commitMessage]);
    committed = true;
    await deps.git(tree, ["push", "--set-upstream", "origin", `${branch}:${branch}`]);
    const bodyFile = join(temp, "body.md");
    writeFileSync(bodyFile, request.body);
    const open = JSON.parse((await deps.gh(tree, ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url"])) || "[]") as Array<{ number: number; url: string }>;
    if (open[0]) { await deps.gh(tree, ["pr", "edit", String(open[0].number), "--body-file", bodyFile]); return { url: open[0].url, created: false, branch, base: base.name }; }
    const url = (await deps.gh(tree, ["pr", "create", "--base", base.name, "--head", branch, "--title", request.title, "--body-file", bodyFile])).trim().split("\n").pop() ?? "";
    return { url, created: true, branch, base: base.name };
  } finally {
    await deps.git(repo, ["worktree", "remove", "--force", tree]).catch(() => undefined);
    if (!existed && !committed) await deps.git(repo, ["branch", "-D", branch]).catch(() => undefined);
    request.removeTemp(temp);
  }
}
