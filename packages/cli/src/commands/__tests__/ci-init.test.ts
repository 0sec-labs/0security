import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ACTION_PIN } from "../ci-init-pin.js";
import { CI_BRANCH, CI_WORKFLOW_PATH, defaultCiInitDeps, githubRepoOf, renderWorkflow, runCiInit, type CiInitDeps, type CiInitOptions } from "../ci-init.js";
import { NO_COMMITS_MESSAGE } from "../pull-request-file.js";

const dirs: string[] = [];
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "ci-init-test-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); process.exitCode = undefined; });

function fakes(repo: string, remote: string | Error = "git@github.com:acme/app.git", git: (args: string[]) => string | Error | undefined = () => undefined) {
  const gitCalls: string[][] = []; const ghCalls: string[][] = []; const out: string[] = []; const err: string[] = [];
  const deps: CiInitDeps = {
    async git(_cwd, args) {
      gitCalls.push(args);
      const custom = git(args);
      if (custom instanceof Error) throw custom;
      if (custom !== undefined) return custom;
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return `${repo}\n`;
      if (args[0] === "remote") { if (remote instanceof Error) throw remote; return `${remote}\n`; }
      if (args[0] === "symbolic-ref") return "origin/main\n";
      if (args[0] === "rev-parse" && args.includes("--quiet")) throw new Error("no such ref");
      if (args[0] === "ls-files" || args[0] === "diff") throw new Error("no");
      return "";
    },
    async gh(_cwd, args) { ghCalls.push(args); return args[1] === "list" ? "[]" : "https://example.test/pr/1\n"; },
    out: text => out.push(text), err: text => err.push(text),
    makeTemp: () => folder(), removeTemp: () => {},
  };
  return { deps, gitCalls, ghCalls, out, err };
}
const run = (repo: string, options: CiInitOptions, f = fakes(repo), arg?: string) => runCiInit(arg ?? repo, options, f.deps);

describe("the workflow template", () => {
  const text = renderWorkflow({ failOn: "high", keyEnv: "OPENAI_API_KEY", secret: "OPENAI_API_KEY" });
  const doc = parse(text) as Record<string, any>;

  it("pins both actions by full commit SHA, with the release in a comment", () => {
    expect(ACTION_PIN.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(text).toContain(`uses: 0sec-labs/0security@${ACTION_PIN.sha} # v${ACTION_PIN.version}`);
    for (const line of text.split("\n").filter(l => /^\s*- uses:/.test(l))) expect(line).toMatch(/@[0-9a-f]{40} #/);
  });
  it("is least privilege, runs on pull_request only, and cancels superseded runs", () => {
    expect(doc.on).toBe("pull_request");
    expect(text).not.toContain("pull_request_target");
    expect(doc.permissions).toEqual({ contents: "read", "security-events": "write" });
    expect(doc.concurrency["cancel-in-progress"]).toBe(true);
    expect(doc.jobs.scan.if).toContain("head.repo.full_name == github.repository");
  });
  it("passes fail-on and names the secret without ever holding a value", () => {
    const action = doc.jobs.scan.steps[1];
    expect(action.with).toMatchObject({ version: ACTION_PIN.version, "fail-on": "high" });
    expect(action.env).toEqual({ OPENAI_API_KEY: "${{ secrets.OPENAI_API_KEY }}" });
    expect(text).not.toMatch(/sk-|ghp_/);
    const custom = parse(renderWorkflow({ failOn: "medium", keyEnv: "ANTHROPIC_API_KEY", secret: "MY_KEY", model: "claude-sonnet-4-5", target: "services/api" })) as Record<string, any>;
    expect(custom.jobs.scan.steps[1].env).toEqual({ ANTHROPIC_API_KEY: "${{ secrets.MY_KEY }}" });
    expect(custom.jobs.scan.steps[1].with).toMatchObject({ "fail-on": "medium", model: "claude-sonnet-4-5", target: "services/api" });
  });
  it("matches the recorded text", () => {
    expect(text).toMatchSnapshot();
  });
  it("passes the repository's own workflow hardening checks", async () => {
    const script = new URL("../../../../../scripts/check-workflow-triggers.mjs", import.meta.url);
    const { checkWorkflows } = await import(/* @vite-ignore */ script.href) as { checkWorkflows(files: Record<string, string>): string[] };
    expect(checkWorkflows({ "0security.yml": text })).toEqual([]);
  });
});

describe("githubRepoOf", () => {
  it("reads the forms git uses and refuses other hosts", () => {
    for (const url of ["https://github.com/acme/app.git", "https://github.com/acme/app", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app.git", "https://x-access-token:t@github.com/acme/app"]) expect(githubRepoOf(url), url).toBe("acme/app");
    for (const url of ["git@bitbucket.org:acme/app.git", "https://gitlab.com/acme/app", "https://github.com.evil.test/acme/app", "https://evil.test/github.com/acme/app"]) expect(githubRepoOf(url), url).toBeUndefined();
  });
});

describe("0security ci init", () => {
  it("prints by default and writes nothing, with the secret command on stderr", async () => {
    const repo = folder(); const f = fakes(repo);
    const outcome = await run(repo, {}, f);
    expect(outcome).toMatchObject({ path: CI_WORKFLOW_PATH, written: false });
    expect(existsSync(join(repo, CI_WORKFLOW_PATH))).toBe(false);
    expect(f.out.join("\n")).toContain("uses: 0sec-labs/0security@");
    expect(f.err.join("\n")).toContain("gh secret set OPENAI_API_KEY --repo acme/app");
    expect(f.err.join("\n")).toMatch(/forks get no secrets/);
    expect(f.ghCalls).toEqual([]);
  });
  it("--dry-run writes nothing and cannot be combined with --write", async () => {
    const repo = folder();
    expect((await run(repo, { dryRun: true })).written).toBe(false);
    expect(existsSync(join(repo, ".github"))).toBe(false);
    await expect(run(repo, { dryRun: true, write: true })).rejects.toThrow(/cannot be combined/);
  });
  it("--write puts the file in the working tree and uses the chosen secret name", async () => {
    const repo = folder();
    const outcome = await run(repo, { write: true, keyEnv: "ANTHROPIC_API_KEY", secret: "CI_ANTHROPIC", failOn: "critical" });
    expect(outcome.written).toBe(true);
    const text = readFileSync(join(repo, CI_WORKFLOW_PATH), "utf8");
    expect(text).toBe(outcome.content);
    expect(text).toContain("ANTHROPIC_API_KEY: ${{ secrets.CI_ANTHROPIC }}");
    expect(text).toContain("fail-on: critical");
  });
  it("sets target when run from a sub-folder", async () => {
    const repo = folder(); mkdirSync(join(repo, "services", "api"), { recursive: true });
    expect((await run(repo, {}, fakes(repo), join(repo, "services", "api"))).content).toContain('target: "services/api"');
  });
  it("refuses outside a git repository, with no origin, and for a non-GitHub origin", async () => {
    const repo = folder();
    await expect(run(repo, {}, fakes(repo, "x", args => args[1] === "--show-toplevel" ? new Error("not a repo") : undefined))).rejects.toThrow(/inside a git repository/);
    await expect(run(repo, {}, fakes(repo, new Error("no remote")))).rejects.toThrow(/no `origin` remote/);
    await expect(run(repo, {}, fakes(repo, "git@bitbucket.org:acme/app.git"))).rejects.toThrow(/GitHub Actions only.*Bitbucket.*docs\.0\.security\/ci/);
  });
  it("refuses to overwrite without --force and replaces with it", async () => {
    const repo = folder(); const path = join(repo, CI_WORKFLOW_PATH);
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "mine\n");
    await expect(run(repo, { write: true })).rejects.toThrow(/already exists.*--force/);
    await expect(run(repo, { pr: true })).rejects.toThrow(/already exists.*--force/);
    expect(readFileSync(path, "utf8")).toBe("mine\n");
    await run(repo, { write: true, force: true });
    expect(readFileSync(path, "utf8")).toContain("0 security");
  });
  // A cloned repository decides what .github is. A folder link there must not carry the write to another place on this machine.
  // "junction" makes a folder link without extra rights on Windows; other platforms ignore the type.
  it("--write refuses a .github that is a link out of the repository", async () => {
    const repo = folder(); const elsewhere = folder();
    mkdirSync(join(elsewhere, "workflows"));
    symlinkSync(elsewhere, join(repo, ".github"), "junction");
    await expect(run(repo, { write: true, force: true })).rejects.toThrow(/Refusing to write.*symbolic link/);
    expect(readdirSync(join(elsewhere, "workflows"))).toEqual([]);
  });
  it("--pr refuses a .github link the branch it checks out carries", async () => {
    const repo = folder(); const elsewhere = folder();
    mkdirSync(join(elsewhere, "workflows"));
    const f = fakes(repo, "git@github.com:acme/app.git", args => {
      if (args[0] === "worktree" && args[1] === "add") { const tree = args[5]!; mkdirSync(tree, { recursive: true }); symlinkSync(elsewhere, join(tree, ".github"), "junction"); return ""; }
      return undefined;
    });
    await expect(run(repo, { pr: true }, f)).rejects.toThrow(/Refusing to write.*symbolic link/);
    expect(readdirSync(join(elsewhere, "workflows"))).toEqual([]);
    expect(f.ghCalls).toEqual([]);
  });
  it("rejects bad flag values", async () => {
    const repo = folder();
    await expect(run(repo, { failOn: "huge" })).rejects.toThrow(/--fail-on/);
    await expect(run(repo, { model: "a b" })).rejects.toThrow(/--model/);
    await expect(run(repo, { secret: "GITHUB_TOKEN" })).rejects.toThrow(/--secret/);
    await expect(run(repo, { keyEnv: "1BAD" })).rejects.toThrow(/--key-env/);
  });
  it("--format json prints one object", async () => {
    const repo = folder(); const f = fakes(repo);
    await run(repo, { format: "json" }, f);
    expect(f.out).toHaveLength(1);
    const parsed = JSON.parse(f.out[0]!) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["content", "path", "written"]);
    expect(f.err).toEqual([]);
  });
  it("--pr commits only the workflow in a separate work tree on 0/ci-init and opens a pull request through gh", async () => {
    const repo = folder(); const f = fakes(repo);
    const outcome = await run(repo, { pr: true, format: "json" }, f);
    expect(outcome.pullRequest).toEqual({ url: "https://example.test/pr/1", created: true });
    expect(outcome.written).toBe(false);
    expect(existsSync(join(repo, ".github"))).toBe(false);
    expect(f.gitCalls).toContainEqual(["worktree", "add", "--quiet", "-B", CI_BRANCH, expect.any(String), "origin/main"]);
    expect(f.gitCalls).toContainEqual(["add", "--", CI_WORKFLOW_PATH]);
    expect(f.gitCalls.some(args => args.includes("push") && args.some(arg => arg.startsWith("--force")))).toBe(false);
    expect(f.gitCalls.some(args => args[0] === "worktree" && args[1] === "remove")).toBe(true);
    expect(f.ghCalls.find(args => args[1] === "create")).toEqual(expect.arrayContaining(["--head", CI_BRANCH, "--base", "main"]));
    expect(JSON.parse(f.out[0]!)).toMatchObject({ pullRequest: { created: true } });
  });
  it("--pr updates the open pull request instead of opening a second one", async () => {
    const repo = folder(); const f = fakes(repo);
    f.deps.gh = async (_cwd, args) => { f.ghCalls.push(args); return args[1] === "list" ? JSON.stringify([{ number: 7, url: "https://example.test/pr/7" }]) : ""; };
    expect((await run(repo, { pr: true }, f)).pullRequest).toEqual({ url: "https://example.test/pr/7", created: false });
    expect(f.ghCalls.some(args => args[1] === "create")).toBe(false);
  });
  it("--pr refuses a workflow the base branch already has, and removes the branch it made", async () => {
    const repo = folder();
    const f = fakes(repo, "git@github.com:acme/app.git", args => args[0] === "ls-files" ? "" : undefined);
    await expect(run(repo, { pr: true }, f)).rejects.toThrow(/already exists on main/);
    expect(f.gitCalls).toContainEqual(["branch", "-D", CI_BRANCH]);
    expect(f.ghCalls).toEqual([]);
  });
  it("--pr in a repository with no commits says so plainly instead of passing git's fatal through", async () => {
    const repo = folder();
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/app.git"]);
    const f = fakes(repo);
    const deps: CiInitDeps = { ...f.deps, git: defaultCiInitDeps.git };
    const error = await runCiInit(repo, { pr: true }, deps).then(() => undefined, (e: Error) => e);
    expect(error?.message).toBe(NO_COMMITS_MESSAGE);
    expect(error?.message).not.toMatch(/fatal|rev-parse/);
    expect(f.ghCalls).toEqual([]);
  });
});
