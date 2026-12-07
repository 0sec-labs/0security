/**
 * `0security ci init [folder]`: put a repository on 0security in CI with no configuration.
 *
 * It writes `.github/workflows/0security.yml`, the recommended workflow from the CI docs: it scans what a pull request
 * changes and uploads the findings to code scanning. By default it prints the file and writes nothing. `--write` writes it in
 * the working tree; `--pr` commits it alone on the branch `0/ci-init` in a separate work tree and opens a pull request
 * (the machinery is shared with `threat-model --pr`, see pull-request-file.ts).
 *
 * It is onboarding, so it is free and sends nothing to any 0security service. The only network calls are the `git` and `gh`
 * ones `--pr` makes to your own GitHub. It never reads, prints or sets a secret: the workflow names a repository secret,
 * and the command prints the `gh secret set` line for you to run yourself.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Command } from "commander";
import { ACTION_PIN } from "./ci-init-pin.js";
import { writeFolderFile } from "../folder-files.js";
import { finishWithError, UsageError } from "./output.js";
import { defaultGitGh, openFilePullRequest, type GitGh } from "./pull-request-file.js";

export const CI_WORKFLOW_PATH = ".github/workflows/0security.yml";
export const CI_BRANCH = "0/ci-init";
export const CI_DOCS_URL = "https://docs.0.security/ci/";
export const DEFAULT_KEY_ENV = "OPENAI_API_KEY";
const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
const DEFAULT_FAIL_ON = "high";

export interface CiInitOptions {
  pr?: boolean; write?: boolean; dryRun?: boolean; force?: boolean; base?: string;
  model?: string; failOn?: string; secret?: string; keyEnv?: string; format?: string;
}

export interface CiInitDeps extends GitGh {
  out(text: string): void;
  err(text: string): void;
  makeTemp(): string;
  removeTemp(path: string): void;
}

export const defaultCiInitDeps: CiInitDeps = {
  ...defaultGitGh,
  out: text => process.stdout.write(`${text}\n`),
  err: text => process.stderr.write(`${text}\n`),
  makeTemp: () => mkdtempSync(join(tmpdir(), "0-ci-init-")),
  removeTemp: path => rmSync(path, { recursive: true, force: true }),
};

export interface CiInitOutcome {
  path: string;
  content: string;
  written: boolean;
  pullRequest?: { url: string; created: boolean };
}

/** `owner/repo` from a github.com remote URL (https, ssh or scp form); undefined for any other host. */
export function githubRepoOf(url: string): string | undefined {
  const match = /^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/(?:[^@/\s]+@)?|git@)github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}

export interface WorkflowSettings { failOn: string; keyEnv: string; secret: string; model?: string; target?: string }

/** The workflow text. Secrets appear by name only. */
export function renderWorkflow(settings: WorkflowSettings): string {
  const { failOn, keyEnv, secret, model, target } = settings;
  const inputs = [
    `          version: ${ACTION_PIN.version} # the CLI release; keep it equal to the action release above`,
    ...(target ? [`          target: ${JSON.stringify(target)}`] : []),
    ...(model ? [`          model: ${JSON.stringify(model)}`] : []),
    `          fail-on: ${failOn}`,
    `          budget: "5"`,
  ];
  return `# Written by \`0security ci init\`. Review it, then merge it.
# Docs: ${CI_DOCS_URL}
name: 0 security
on: pull_request # the unprivileged trigger: a pull request's code never runs with this repository's secrets

# Least privilege: read the code, and upload findings to code scanning.
permissions:
  contents: read
  security-events: write

# A newer push to the same pull request replaces the run still in progress.
concurrency:
  group: 0security-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  scan:
    # Pull requests from forks get no secrets, so the scan could not call the model. Skip them.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@${ACTION_PIN.checkoutSha} # ${ACTION_PIN.checkoutVersion}
        with:
          fetch-depth: 0
          persist-credentials: false
      # Scans only the files this pull request changes and the code they connect to.
      - uses: 0sec-labs/0security@${ACTION_PIN.sha} # v${ACTION_PIN.version}
        with:
${inputs.join("\n")}
        env:
          ${keyEnv}: \${{ secrets.${secret} }}
`;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validate(options: CiInitOptions): { failOn: string; keyEnv: string; secret: string; json: boolean } {
  if (options.format !== undefined && options.format !== "json") throw new UsageError("--format must be json.");
  if (options.dryRun && (options.write || options.pr)) throw new UsageError("--dry-run prints only; it cannot be combined with --write or --pr.");
  const failOn = options.failOn ?? DEFAULT_FAIL_ON;
  if (!(SEVERITIES as readonly string[]).includes(failOn)) throw new UsageError(`--fail-on must be one of ${SEVERITIES.join(", ")}.`);
  if (options.model !== undefined && !/^[A-Za-z0-9._:/@+-]+$/.test(options.model)) throw new UsageError("--model may use only letters, digits and . _ : / @ + - (the Action refuses anything else).");
  const keyEnv = options.keyEnv ?? DEFAULT_KEY_ENV;
  if (!NAME.test(keyEnv)) throw new UsageError("--key-env must be an environment variable name such as ANTHROPIC_API_KEY.");
  const secret = options.secret ?? keyEnv;
  if (!NAME.test(secret) || /^github_/i.test(secret)) throw new UsageError("--secret must be a repository secret name: letters, digits and _, not starting with a digit or GITHUB_.");
  return { failOn, keyEnv, secret, json: options.format === "json" };
}

export async function runCiInit(folderArg: string | undefined, options: CiInitOptions, deps: CiInitDeps = defaultCiInitDeps): Promise<CiInitOutcome> {
  const { failOn, keyEnv, secret, json } = validate(options);
  const folder = resolve(folderArg ?? ".");
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError(`${folderArg ?? "."} is not a folder.`);
  let repo: string;
  try { repo = (await deps.git(folder, ["rev-parse", "--show-toplevel"])).trim(); }
  catch { throw new UsageError("0security ci init needs a folder inside a git repository."); }
  let remote: string;
  try { remote = (await deps.git(repo, ["remote", "get-url", "origin"])).trim(); }
  catch { throw new UsageError("This repository has no `origin` remote. Add the GitHub remote (git remote add origin <url>) and run this again."); }
  const slug = githubRepoOf(remote);
  if (!slug) throw new UsageError(`The origin remote is not a github.com repository. 0security ci init supports GitHub Actions only for now. For Bitbucket, GitLab, Jenkins and Azure Pipelines, see the recipes at ${CI_DOCS_URL}.`);

  const sub = relative(realpathSync(repo), realpathSync(folder)).split("\\").join("/");
  if (sub && !/^[A-Za-z0-9._/+@=-]+$/.test(sub)) throw new UsageError(`The folder path "${sub}" has characters the Action refuses (it allows letters, digits and . _ / + @ = -). Run this from the repository root, or rename the folder.`);
  const content = renderWorkflow({ failOn, keyEnv, secret, ...(options.model ? { model: options.model } : {}), ...(sub ? { target: sub } : {}) });
  const outcome: CiInitOutcome = { path: CI_WORKFLOW_PATH, content, written: false };
  const target = join(repo, CI_WORKFLOW_PATH);
  const exists = existsSync(target);
  const writing = Boolean(options.write || options.pr);
  if (writing && exists && !options.force) throw new UsageError(`${CI_WORKFLOW_PATH} already exists. Use --force to replace it, or edit it by hand.`);

  if (options.write && !options.pr) {
    // The repository decides what .github and .github/workflows are: never write through a link to another place on this machine.
    writeFolderFile(repo, CI_WORKFLOW_PATH, content, 0o666);
    outcome.written = true;
  } else if (options.pr) {
    const result = await openFilePullRequest(deps, {
      repo, branch: CI_BRANCH, path: CI_WORKFLOW_PATH, content, ...(options.base ? { base: options.base } : {}), overwrite: Boolean(options.force),
      commitMessage: "ci: scan pull requests with 0security\n\nWritten by 0security ci init for review.",
      title: "ci: scan pull requests with 0security",
      body: pullRequestBody(secret, slug),
      makeTemp: deps.makeTemp, removeTemp: deps.removeTemp,
    });
    outcome.pullRequest = { url: result.url, created: result.created };
  }

  if (json) { deps.out(JSON.stringify(outcome, null, 2)); return outcome; }
  if (outcome.written) deps.out(`Wrote ${CI_WORKFLOW_PATH}. Review it, then commit it.`);
  else if (outcome.pullRequest) deps.out(`${outcome.pullRequest.created ? "Opened" : "Updated"} pull request: ${outcome.pullRequest.url}`);
  else { deps.out(`# ${CI_WORKFLOW_PATH} (not written: add --write to write it, or --pr to open a pull request)`); deps.out(content.trimEnd()); }
  if (!writing && exists) deps.err(`note: ${CI_WORKFLOW_PATH} already exists; --write and --pr need --force to replace it.`);
  for (const line of notes(secret, slug, keyEnv)) deps.err(line);
  return outcome;
}

function notes(secret: string, slug: string, keyEnv: string): string[] {
  return [
    "",
    "Next:",
    `  1. Add the model key as a repository secret. Run this yourself; 0security never reads or sets your key:`,
    `       gh secret set ${secret} --repo ${slug}`,
    ...(secret !== keyEnv || keyEnv !== DEFAULT_KEY_ENV ? [] : [`     (${keyEnv} is what the default model needs; see https://docs.0.security/models/ for other providers and use --key-env.)`]),
    "  2. Review and merge the workflow. It runs on pull requests, not on pushes.",
    "Notes:",
    "  - Pull requests from forks get no secrets, so the workflow skips them.",
    "  - Uploading to code scanning needs GitHub code scanning (free for public repositories).",
    `  - Docs: ${CI_DOCS_URL}`,
  ];
}

function pullRequestBody(secret: string, slug: string): string {
  return `This adds \`${CI_WORKFLOW_PATH}\`, written by \`0security ci init\`. It scans what each pull request changes with [0security](https://github.com/0sec-labs/0security) and uploads the findings to code scanning.

Before merging:

1. Add the model key as a repository secret named \`${secret}\`: \`gh secret set ${secret} --repo ${slug}\`.
2. Review the workflow. It runs on \`pull_request\` (never \`pull_request_target\`), has only \`contents: read\` and \`security-events: write\`, and pins every action by commit SHA.

Pull requests from forks get no secrets, so the workflow skips them. See ${CI_DOCS_URL}.
`;
}

export function registerCiCommand(program: Command, deps: CiInitDeps = defaultCiInitDeps): void {
  const ci = program.command("ci").description("Set up 0security in CI: init writes a GitHub Actions workflow that scans pull requests");
  ci.command("init [folder]")
    .description("Write a GitHub Actions workflow that scans pull requests (print it, write it, or open a setup pull request)")
    .option("--write", `Write ${CI_WORKFLOW_PATH} in the working tree (default: print only)`)
    .option("--pr", `Commit the file alone on the branch ${CI_BRANCH} in a separate git work tree and open or update a pull request through gh`)
    .option("--dry-run", "Print the workflow and write nothing (the default)")
    .option("--force", "Replace the workflow if it already exists")
    .option("--base <branch>", "With --pr: the branch to start from and open the pull request against (default: the remote's default branch)")
    .option("--fail-on <severity>", `Fail the check at or above this severity: ${SEVERITIES.join(", ")}`, DEFAULT_FAIL_ON)
    .option("--model <id>", "Model for the scan (default: the Action's default)")
    .option("--key-env <name>", `Environment variable your model provider reads (default: ${DEFAULT_KEY_ENV}; for example ANTHROPIC_API_KEY)`)
    .option("--secret <name>", "Repository secret that holds the key (default: the same as --key-env)")
    .option("--format <format>", "json prints one object: {path, content, written, pullRequest?}")
    .addHelpText("after", `\nFree, and it sends nothing to any 0security service. Works for github.com repositories; for other hosts see ${CI_DOCS_URL}.\nThe command never reads or sets a secret: it prints the \`gh secret set\` line for you to run.\nExit codes: 0 done, 1 failed, 2 usage error.`)
    .action(async (folder: string | undefined, options: CiInitOptions) => {
      try { await runCiInit(folder, options, deps); }
      catch (error) { finishWithError(error, { err: deps.err }, options.format === "json"); }
    });
}
