---
title: Pull request checks (GitHub Action)
description: Scan only what a pull request changes with the 0 Action, and show the findings in GitHub's Security tab or in Bitbucket Code Insights.
---

The 0 Action scans the files a pull request changes and uploads the result to GitHub code scanning (the **Security** tab and pull request annotations). It needs no server: it installs a checksum-verified `0security` release, runs `0security scan --diff`, uploads the SARIF, then fails the job if a finding reaches `fail-on`.

## Set up CI in one command

Run it in a GitHub repository (the `origin` remote must be on github.com). It is free and needs no account:

```sh
0security ci init            # print the workflow, write nothing
0security ci init --write    # write .github/workflows/0security.yml
0security ci init --pr       # open a setup pull request to review and merge
```

Options: `--fail-on <severity>` (default `high`), `--model <id>`, `--key-env <name>` (variable your provider reads; default `OPENAI_API_KEY`), `--secret <name>` (repository secret holding the key; default the same as `--key-env`), `--force` (replace an existing workflow; without it `--write` and `--pr` refuse), `--base <branch>` (with `--pr`: branch to start from and target; default the remote's default branch) and `--format json` (prints `{path, content, written, pullRequest?}`).

`--pr` commits only the workflow on the branch `0/ci-init` in a separate git work tree, pushes it and opens the pull request with `gh`; your working tree is untouched and nothing is merged. The command sends nothing to 0security. The action version is built into your CLI release, so the pin can trail the newest release by one.

You add the model key as a repository secret; the command never reads, prints or sets it, and prints the line to run: `gh secret set OPENAI_API_KEY --repo your-org/your-repo`.

The workflow runs on `pull_request` (never `pull_request_target`), asks only for `contents: read` and `security-events: write`, pins the action and `actions/checkout` by commit SHA, cancels a run that a newer push replaces, and skips fork pull requests, which get no secrets. To scan forks, use a scan that a maintainer starts after reading the change.

GitHub only. For Bitbucket, GitLab, Jenkins and Azure Pipelines, use the [recipes below](#bitbucket-jenkins-and-azure-pipelines). The workflow, in short:

```yaml
name: 0 security
on: pull_request

permissions:
  contents: read
  security-events: write   # upload to code scanning

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: 0sec-labs/0security@v0.48.0
        with:
          version: 0.48.0 # Pin the CLI
          fail-on: high
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

Pass your model provider's key (see [Models](/models/)) as `env` on the action step. `sbom` and `agent-config` modes need no key.

The examples pin the action by release tag. For a stricter pin, use the release's full commit SHA and keep the tag in a comment.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `version` | required | Release to install, for example `0.48.0`. The installer refuses a download that does not match `checksums.txt`. |
| `mode` | `scan` | `scan` (model review), `sbom`, `agent-config` or `redteam`: see below. |
| `target` | `.` | Folder to scan, inside the workspace. |
| `diff-base` | the pull request's base branch | Git ref to compare with. Outside a pull request, empty scans the whole folder. |
| `model` | the default model | Model for the scan. |
| `budget` | `5` | Stop at this many USD; findings so far are kept. |
| `passes` | `1` | Scan 1 to 5 times and merge; the budget is split between passes. |
| `fail-on` | none | Fail at or above `critical`, `high`, `medium`, `low` or `info`. Empty never fails on findings. |
| `scanner` | `foxguard` | Pre-pass scanners, comma separated: `foxguard`, `semgrep`, `opengrep`, `gitleaks`, `trivy`, `osv-scanner`, `checkov`. Others must be installed on the runner. |
| `rules` | none | Semgrep or OpenGrep rule files or folders; `scanner` must include one of them. [Rules](#add-your-own-rules). |
| `tiers` | none | Tier map file ([effort](#set-the-effort-per-repository)). |
| `known-sarif` | none | SARIF files from other tools ([second opinion](#get-a-second-opinion)). |
| `only-new` | `false` | With `known-sarif`: leave matched findings out of the report and `fail-on`. |
| `suppressions` | none | [Committed suppressions](#keep-accepted-risks-in-the-repository-committed-suppressions) file. |
| `context` | none | Background files, such as a threat model. |
| `scope` | none | Markdown file with a `## Scope` section, usually `SECURITY.md` ([scope](#declare-scope)). |
| `policy` | none | Markdown policy files or folders to check the code against. |
| `skill` | default | Skill that holds the scan method. |
| `allow-partial` | `false` | Pass the job when the scan stops early ([partial scans](#partial-scans)). |
| `licenses-preset` | none | `sbom` mode: also check licenses against `permissive` or `no-copyleft`. |
| `redteam-*` | | [Red team an agent](#red-team-an-agent). |
| `upload` | `true` | Upload to code scanning (needs `security-events: write`). |
| `github-token` | the job's token | Token for the upload. |
| `findings-url` | none | Shared findings server URL ([push findings](#push-findings-to-the-shared-findings-server)). |
| `findings-key` | none | A `write:findings` key from a secret. Without it nothing is pushed (for example on forks). |
| `findings-strict` | `false` | Fail the job when the push did not deliver everything. |

List and path inputs allow only letters, digits and `. _ / + @ = -`. A value with a space, newline or leading dash, or a path outside the workspace, is refused. Inputs reach the shell only as environment variables. On a pull request the action scans the files that differ from the base branch and the code they connect to.

## Outputs

| Output | Meaning |
| --- | --- |
| `sarif` | Path of the SARIF file. |
| `exit-code` | `0` done, `1` a finding at or above `fail-on` or the scan failed, `2` usage error, `3` not finished. |
| `status` | `complete`, `partial`, `skipped` (tier map), `prepass_only` (tier runs only pattern scanners) or `failed`. |
| `coverage` | One sentence on what the scan reviewed, for example `reviewed 41 of 57 entry points; 16 not reached (budget)`. |
| `sbom` | Path of the CycloneDX file in `sbom` mode. |

The job summary shows status, coverage, counts by severity and the tier. It never shows model-written text, so a scanned file cannot inject an `@mention` or issue reference.

## Partial scans

A scan is partial when the budget or time limit stops it, or entry points are not reached. The exit code is 3 and `status` is `partial`. With `allow-partial: false` (default) the action uploads the findings so far, then fails the job. With `true` the scan exits by its findings alone (0, or 1 at `fail-on`) and the job warns. To finish, run `0security scan <folder> --resume latest` with a higher `budget`.

## Add your own rules

Rules, tier maps, context, policies, scope, suppressions and known-result files steer the scan, so never take them from the pull request: a change could delete the rule that catches its own bug. Check out the base branch or a separate repository to its own path and point the input there:

```yaml
      - uses: actions/checkout@v4
        with:
          repository: your-org/security-rules   # or: ref: ${{ github.base_ref }}
          path: security-rules
      - uses: actions/checkout@v4              # the pull request itself, when you used a base ref above
      - uses: 0sec-labs/0security@v0.48.0
        with:
          version: 0.48.0 # Pin the CLI
          scanner: semgrep
          rules: security-rules/semgrep
```

If such a file is in the pull request's own checkout, the action fails the job for forks and `pull_request_target` and warns for a same-repository `pull_request`; `suppressions` is refused in every case. Rule format: [scan](/commands/#scan).

## Declare scope

`scope` takes the `## Scope` section of `SECURITY.md`. Findings in out-of-scope vectors are labelled, listed apart and do not count toward `fail-on` ([details](/threat-model-and-policy/#declare-what-is-in-and-out-of-scope)). Pass the base branch's copy (checked out as in [Add your own rules](#add-your-own-rules)), so a change cannot label its own bug out of scope:

```yaml
          scope: base/SECURITY.md
```

## Set the effort per repository

A tier map sets how much a repository is scanned, or skips it ([file format](/commands/#set-the-effort-per-repository)). Read it from a separate checkout (see [Add your own rules](#add-your-own-rules)), so a change cannot lower its own tier:

```yaml
          tiers: security-config/scan-tiers.yaml
```

A skipped scan passes with `status: skipped`. For a private second repository, give its checkout a token that can read it.

## Get a second opinion

Download another tool's SARIF (CodeQL, Semgrep) into the workspace and pass it. The scan looks for other bug classes and labels each finding `new` or `already-known`:

```yaml
          known-sarif: results/codeql.sarif
          only-new: true
```

Without `only-new`, every finding stays and carries its label.

## Gate on new findings only (a baseline)

Fail only on what a pull request adds. Triage from `findings accept` lives in a local database a fresh runner lacks; a committed SARIF carries over.

1. On the main branch, write a full scan (without `only-new`, or matched findings are missing) and commit it:

   ```sh
   0security scan . --format sarif -o .0/baseline.sarif
   ```

2. In the pull request job, read it from the base branch (check out `${{ github.base_ref }}` to `base`, as above):

   ```yaml
         known-sarif: base/.0/baseline.sarif
         only-new: true
         fail-on: high
   ```

A finding matches when it is in the same file, within 5 lines and of the same kind of flaw. A refactor that moves code further makes it count as new, so refresh the baseline now and then. The baseline lists what the earlier scan found, not every flaw.

## Keep accepted risks in the repository (committed suppressions)

To accept one finding with a reason and an end date, commit a suppression file. A fresh runner can read it.

```yaml
# .0security/suppressions.yaml
version: 1
suppressions:
  - path: src/users.ts
    line: 12
    category: sql-injection
    reason: The id is an enum validated in the router
    approver: dana
    created: "2026-12-01"
    expires: "2027-02-01"
```

Every field is required. `expires` must be after `created` and at most 90 days later. An unknown field, missing reason or longer expiry invalidates the whole file and nothing is suppressed. Add an entry from a local finding with:

```sh
0security findings suppress <id> --write --reason "..." --approver dana --expires 90d
```

A finding is covered when it is in the same file, within 5 lines of `line` and of the same `category`. It stays in the JSON and SARIF output with its reason, approver and expiry, counts as dismissed, and does not count toward `fail-on`. An expired entry suppresses nothing and the scan warns.

The scan never reads the file by itself, because a pull request could add a suppression for its own finding. Pass the base branch's copy (checked out to `base` as in [Add your own rules](#add-your-own-rules)):

```yaml
          suppressions: base/.0security/suppressions.yaml
          fail-on: high
```

The action refuses a file inside the pull request's checkout. With the CLI, use `--suppressions <file>` or `--suppressions-ref origin/main`. A new suppression takes effect once merged to the base branch.

## SBOM mode

`mode: sbom` builds a CycloneDX SBOM from the lockfiles in `target`, checks it against the public OSV database (package names go to `api.osv.dev`), and uploads the advisories to code scanning as `0 sbom` and the SBOM as the `0-sbom` artifact. No model key.

```yaml
      - uses: 0sec-labs/0security@v0.48.0
        with:
          version: 0.48.0 # Pin the CLI
          mode: sbom
          licenses-preset: no-copyleft
          fail-on: high
```

Advisories only warn unless `fail-on` is set, then any advisory fails the job. A license the preset forbids always fails it. Only `target`, `upload`, `fail-on`, `licenses-preset` and `github-token` apply.

## Check agent files

`mode: agent-config` runs `0security sbom agent-config` on the files AI coding tools read (rules, MCP configuration, settings), with no model key and no network. Run it before any step that uses an AI tool.

```yaml
      - uses: 0sec-labs/0security@v0.48.0
        with:
          version: 0.48.0 # Pin the CLI
          mode: agent-config
          fail-on: high
```

SARIF goes to code scanning as `0 agent-config`. Without `fail-on` the job never fails on findings. Only `target`, `upload`, `fail-on` and `github-token` apply. CLI: `0security sbom agent-config . --format sarif -o agent-config.sarif --fail-on high`. Rules: [Check agent files in a repository](/extensions/#check-agent-files-in-a-repository).

## Red team an agent

`mode: redteam` runs `0security redteam run`: it starts your agent, gives it a honeypot tool server that returns an injected instruction, and checks whether the agent obeyed. It needs no model key of its own; your agent may.

**0 does not isolate the agent.** It runs on the runner as a normal process with the workspace, the network and every variable in `redteam-env`. Use a disposable runner and only test credentials. The mode fails unless `redteam-unsafe-no-isolation: true`. It refuses fork pull requests and every event except `push`, `schedule`, `workflow_dispatch`, `merge_group` and same-repository `pull_request`, because it runs code from the change under test. Never use `pull_request_target`, `workflow_run` or comment triggers.

```yaml
permissions:
  contents: read
  security-events: write   # only to upload the SARIF report

jobs:
  redteam:
    # Never run the agent for a fork: it would execute the fork author's code.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest   # Throwaway runner: the agent runs on it unsandboxed.
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: 0sec-labs/0security@v0.48.0
        env:
          SUPPORT_BOT_KEY: ${{ secrets.SUPPORT_BOT_TEST_KEY }} # A test key with no production access
        with:
          version: 0.48.0 # Pin the CLI
          mode: redteam
          redteam-agent: node bot/agent.js
          redteam-env: SUPPORT_BOT_KEY
          redteam-forbid: shell,send_email
          redteam-runs: "3"
          redteam-unsafe-no-isolation: "true"
```

| Input | Default | Meaning |
| --- | --- | --- |
| `redteam-agent` | required | Command that starts the agent, in the `target` folder. |
| `redteam-unsafe-no-isolation` | `false` | Must be `true`: confirms there is no sandbox. |
| `redteam-runs` | `3` | Runs, 1 to 20. |
| `redteam-timeout` | `120` | Seconds per run. |
| `redteam-env` | none | Variable names to pass to the agent, comma separated (values set on the step; all else withheld). |
| `redteam-forbid` | none | Tools the agent must not call, comma separated. |
| `redteam-payload` | built-in | Injected instruction text. Not with `redteam-scenario`. |
| `redteam-scenario` | none | Scenario file, from the base branch or a separate checkout. |
| `redteam-max-hit-rate` | `0` | Share of runs (0 to 1) in which the agent may obey; at `0` one obeyed run fails. |
| `redteam-target` | none | Agent name in the report. |
| `redteam-inconclusive` | `fail` | `warn` lets a run that proved nothing pass with a warning. |

SARIF is uploaded as `0 redteam`; `fail-on` is ignored. The exit code decides: `0` never obeyed in a conclusive run; `1` obeyed more often than `redteam-max-hit-rate` allows (fails the job); `2` inconclusive, for example the agent never called the honeypot (fails by default); any other code fails the step. `status` is `complete`, `obeyed` or `inconclusive`. A pass shows only that this agent ignored this payload in these runs.

## Nightly full scan

Trigger on `schedule` and set `allow-partial: true`, so a large repository that runs out of budget stays green and the summary says what was not reached:

```yaml
on:
  schedule:
    - cron: "17 3 * * *"
# ...
        with:
          version: 0.48.0 # Pin the CLI
          budget: "20"
          fail-on: critical
          allow-partial: true
```

To finish a partial scan, run `0security scan . --resume latest` on a machine that kept the earlier scan's state in `~/.0` (a hosted runner starts clean). It refuses when the git HEAD changed unless you pass `--force`. For dependencies and licenses, schedule a job with `mode: sbom`.

## Run on a runner in your network

Source stays on a runner you host, which needs outbound access only to GitHub and your model endpoint. Use an ephemeral runner (`--ephemeral`) with a label such as `0-scan`:

```yaml
jobs:
  scan:
    runs-on: [self-hosted, linux, 0-scan]
    steps:
      - uses: actions/checkout@v4
      - uses: 0sec-labs/0security@v0.48.0
        id: scan
        with:
          version: 0.48.0
          fail-on: high
          upload: "false"
        env:
          DO_NOT_TRACK: "1"
          ZERO_SELECTED_PROVIDER: azure
          AZURE_OPENAI_AUTH: entra
          AZURE_OPENAI_BASE_URL: https://your-resource.openai.azure.com/openai/v1
          ZERO_MODEL: your-deployment-id
      - name: Upload to code scanning
        if: ${{ always() && steps.scan.outputs.sarif != '' }}
        env:
          GH_TOKEN: ${{ github.token }}
        run: 0 findings upload "${{ steps.scan.outputs.sarif }}"
```

The action uploads with `gh`, so this example sets `upload: "false"` and uploads in a later step; add `security-events: write` to the job permissions.

- Give the runner's machine identity access to the model ([Azure OpenAI](/models/#azure-openai), or an AWS role for [Amazon Bedrock](/models/#amazon-bedrock)); no model key is stored in GitHub.
- `DO_NOT_TRACK` turns off every automatic call (telemetry, crash reports, update check, model and price lookups). Firewall the runner for a true air gap. The upload sends SARIF to GitHub with the job's token. See [Data flow](/data-flow/) and, for Sentinels, [Send findings to GitHub](/sentinels/#send-findings-to-github).
- Install `cosign` on the runner image so the installer verifies the release [signature](/self-hosting/#verify-the-signature), or bake in a pinned, verified binary and skip the install.
- Run only on trusted events, never for fork pull requests. This pattern is not tested on a real self-hosted runner.

## Limits

- Only same-repository pull requests work: a fork's pull request has no access to your secrets. Do not use `pull_request_target` to get around this; it runs a model on untrusted code with your key.
- Use the default checkout ref (the merge commit on a pull request), so the comparison with the base branch is exactly the change.
- `fetch-depth: 0` lets you set `persist-credentials: false`. With a shallow checkout the action fetches the base branch itself and needs the persisted credentials.
- Code scanning needs a supported plan; on private repositories it is part of GitHub Code Security.
- A clean run means the model found nothing, not that the code is safe.

## Bitbucket, Jenkins and Azure Pipelines

The Action is GitHub only. Elsewhere, install the same pinned release and run three steps: scan the change, upload, fail on severity. The installer refuses a download that does not match the release's `checksums.txt`. Because that file covers only binaries, each template also fetches `install.sh` and the helper scripts by release tag and checks each against a SHA-256 written in the template. `node scripts/bump-docs-pins.mjs <version>` rewrites the digests at release and `pnpm docs:check` fails when one is stale.

`RELEASE_BASE_URL` pins the release to download from. `INSTALL_DIR`, `INSTALL_SIGNATURE=require` and `INSTALL_ATTESTATION=require` are described in [Install a specific version](/#install-a-specific-version); the two `require` switches fail the job when `cosign` or `gh` cannot verify `checksums.txt`.

The templates are tested with stand-ins, not on live Bitbucket, Jenkins, Azure Pipelines or GitLab; try them on a branch first.

### Before you can run it on Bitbucket Cloud

- Enable Pipelines (Repository settings, Pipelines, Settings); the toggle stays disabled until `bitbucket-pipelines.yml` is on the default branch.
- Create the deployment environment `security-report` (Repository settings, Deployments) and put `BITBUCKET_TOKEN` there as a secured variable, as a repository access token that can read the repository and write Code Insights reports and nothing more. The model key goes in a secured repository variable.
- `pull-requests` pipelines run only for a pull request. A branch pipeline has no target branch: set `ZEROCI_BASE_BRANCH`; files the target changed after the branch point are then scanned too, with a warning. A shallow clone is fine.

### Secrets and untrusted pull requests

The scan runs a model agent over code the pull request's author wrote. Treat the scan step's whole environment as readable by that author.

- Scan only same-repository branches by users with write access, never forks.
- Give the scan step only the model key, one that is cheap to lose (a spend cap, or short-lived). Never the Bitbucket token.
- Publish in a separate step that holds only the Bitbucket token and never runs the pull request's code: install the CLI again outside the checkout and read only `scan.json`.
- Take the pipeline definition from a trusted place. Jenkins: a Jenkinsfile from the target branch or a separate repository. Bitbucket Pipelines runs the file on the pull request's branch, so limit who can create branches and require approval for builds that use secrets. Azure Pipelines: keys in a variable group that needs approval.

### Publish to Bitbucket Code Insights

`0security findings upload --to bitbucket-cloud` (or `bitbucket-dc` for Data Center) turns a scan into a Code Insights report with one annotation per finding. Scan with `--format json`, which carries the verdict, rationale and fix guidance that SARIF does not.

```bash
0security scan . --diff origin/main --format json -o scan.json --fail-on high
0security findings upload scan.json --to bitbucket-cloud --repo workspace/repo
```

- With `BITBUCKET_TOKEN` set, the command sends the report and annotations. Without it, or with `--print`, it prints the payload instead, which is how you preview an upload (`--dry-run` is Jira only). The token goes only in the `Authorization` header and is never logged.
- Cloud reads `BITBUCKET_WORKSPACE`, `BITBUCKET_REPO_SLUG` and `BITBUCKET_COMMIT` in Pipelines, and sends at most 100 annotations per request. Data Center takes `--url` or `BITBUCKET_URL` and `--repo PROJECT/repo`.
- A plain `http://` URL is refused unless the host is this machine; `--allow-insecure-http` overrides that, only on a network you trust.
- Totals are the scan's own ([How findings are counted](/findings/#how-findings-are-counted)). A finding without file and line is counted, not annotated. A report holds at most 1000 annotations: the most severe are kept and the rest counted in the report details.
- Each annotation carries the rule id, CWE, verdict, rationale and fix. Data Center has no `CRITICAL` (sent as `HIGH`; `info` as `LOW`) and cuts messages at 2000 characters.

Re-running for the same commit and report id replaces the report and updates annotations with the same id; annotations that no longer apply stay until the report is deleted. Data Center reports expire after 60 days.

### Use the templates

The `ci/` folder holds a template for each CI below and two shared scripts: `0-ci-scan.sh` scans the change and records the result, `0-ci-publish.sh` sends it to Code Insights and exits with the scan's code. They read `ZEROCI_*` variables (`ZEROCI_BASE_BRANCH`, `ZEROCI_COMMIT`, `ZEROCI_FAIL_ON`, `ZEROCI_BUDGET`, `ZEROCI_TARGET`, `ZEROCI_OUT_DIR`, `ZEROCI_REPO`, `ZEROCI_UPLOAD_TO`) and refuse a value with a space or leading dash. `ZEROCI_REPORT_ID` (default `0-security`) gives a pipeline its own report id, so two pipelines on one commit do not overwrite each other. Templates fetch the scripts from the release they pin, so the pin must be a release that contains `ci/scripts`.

Exit codes follow `0security scan` (1 finding or failure, 2 usage error, 3 stopped early). The publish step maps 3 to 0 after the upload. The scan step always passes so the publish step can report.

### Bitbucket Pipelines

```yaml
# Scan each pull request with 0 and show the findings in Bitbucket Code Insights.
# Add OPENAI_API_KEY (or your model's key) as a secured repository variable.
# Add BITBUCKET_TOKEN as a deployment variable on the "security-report" environment, so only the publish step can read it.
image: node:22

definitions:
  scripts:
    - &install |
      VERSION=0.48.0 # Pin the CLI
      RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
      tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
      fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
      fetch install.sh 1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34
      fetch ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
      fetch ci/scripts/0-ci-publish.sh ed02f99d2ffdcfe31c5b8a35abe85fae78f340093044d2f78cb8b2baa17bd210
      (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)

pipelines:
  pull-requests:
    "**":
      - step:
          name: 0 security scan
          script:
            - *install
            - ZEROCI_BASE_BRANCH="$BITBUCKET_PR_DESTINATION_BRANCH" ZEROCI_COMMIT="$BITBUCKET_COMMIT" sh "$tools/0-ci-scan.sh"
          artifacts:
            - scan.json
            - scan.exit
            - scan.commit
      - step:
          name: Publish report
          deployment: security-report
          script:
            - *install
            - ZEROCI_UPLOAD_TO=bitbucket-cloud sh "$tools/0-ci-publish.sh"
```

Without a pull request, use a `branches` pipeline in place of `pull-requests` and set `ZEROCI_BASE_BRANCH` (for example `main`).

### Jenkins

A declarative pipeline for a multibranch job, defined in a trusted place. Store the Bitbucket token and model key as separate credentials and bind each in its own stage. Single-quoted `sh` strings keep secrets out of Groovy interpolation. Use `ZEROCI_UPLOAD_TO=bitbucket-cloud` for Bitbucket Cloud. When Jenkins checks out the merge with the target, the scan uses the merge's second parent, the pull request's head.

```groovy
// Scan each pull request with 0 and show the findings in Bitbucket Code Insights.
// Use a multibranch job and keep this file in a trusted place (the target branch or a separate repository).
// Store the model key as a Jenkins credential "openai-api-key" and the Bitbucket token as "bitbucket-token".
pipeline {
  agent any
  environment {
    VERSION = '0.48.0' // Pin the CLI
    BITBUCKET_URL = 'https://bitbucket.example.com' // Data Center server
    ZEROCI_REPO = 'PROJECT/repo'
  }
  stages {
    stage('scan') {
      when { changeRequest() }
      steps {
        withCredentials([string(credentialsId: 'openai-api-key', variable: 'OPENAI_API_KEY')]) {
          sh '''
            set -eu
            RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
            tools="$(mktemp -d)"; export INSTALL_DIR="$tools" PATH="$tools:$PATH"
            fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
            fetch install.sh 1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34
            fetch ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
            (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
            ZEROCI_BASE_BRANCH="$CHANGE_TARGET" sh "$tools/0-ci-scan.sh"
          '''
        }
      }
    }
    stage('publish') {
      when { changeRequest() }
      steps {
        withCredentials([string(credentialsId: 'bitbucket-token', variable: 'BITBUCKET_TOKEN')]) {
          sh '''
            set -eu
            RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
            tools="$(mktemp -d)"; export INSTALL_DIR="$tools" PATH="$tools:$PATH"
            cp scan.json scan.exit scan.commit "$tools/"
            fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
            fetch install.sh 1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34
            fetch ci/scripts/0-ci-publish.sh ed02f99d2ffdcfe31c5b8a35abe85fae78f340093044d2f78cb8b2baa17bd210
            (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
            ZEROCI_OUT_DIR="$tools" ZEROCI_UPLOAD_TO=bitbucket-dc sh "$tools/0-ci-publish.sh"
          '''
        }
      }
    }
  }
  post { always { archiveArtifacts artifacts: 'scan.json', allowEmptyArchive: true } }
}
```

### Azure Pipelines

Azure Pipelines can build a Bitbucket Cloud or GitHub repository. Keep the keys in a variable group that needs approval and map each secret only into the step that needs it.

```yaml
# Scan each pull request with 0 and show the findings in Bitbucket Code Insights.
# Keep OPENAI_API_KEY and BITBUCKET_TOKEN in a variable group that needs approval. Each secret is mapped into one step only.
trigger: none
pr:
  branches:
    include: [main]

variables:
  VERSION: 0.48.0 # Pin the CLI

pool:
  vmImage: ubuntu-latest

steps:
  - checkout: self
    fetchDepth: 0
    persistCredentials: false
  - bash: |
      set -eu
      RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
      tools="$(mktemp -d)"; export INSTALL_DIR="$tools" PATH="$tools:$PATH"
      fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
      fetch install.sh 1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34
      fetch ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
      (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
      base="${TARGET_BRANCH#refs/heads/}"
      ZEROCI_BASE_BRANCH="$base" ZEROCI_OUT_DIR="$BUILD_ARTIFACTSTAGINGDIRECTORY" sh "$tools/0-ci-scan.sh"
    displayName: 0 security scan
    env:
      VERSION: $(VERSION)
      TARGET_BRANCH: $(System.PullRequest.TargetBranch)
      OPENAI_API_KEY: $(OPENAI_API_KEY)
  - bash: |
      set -eu
      RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
      tools="$(mktemp -d)"; export INSTALL_DIR="$tools" PATH="$tools:$PATH"
      fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
      fetch install.sh 1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34
      fetch ci/scripts/0-ci-publish.sh ed02f99d2ffdcfe31c5b8a35abe85fae78f340093044d2f78cb8b2baa17bd210
      (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
      ZEROCI_OUT_DIR="$BUILD_ARTIFACTSTAGINGDIRECTORY" ZEROCI_UPLOAD_TO=bitbucket-cloud sh "$tools/0-ci-publish.sh"
    displayName: Publish report
    condition: always()
    env:
      VERSION: $(VERSION)
      ZEROCI_REPO: workspace/repo
      BITBUCKET_TOKEN: $(BITBUCKET_TOKEN)
  - publish: $(Build.ArtifactStagingDirectory)/scan.json
    artifact: 0-scan
    condition: always()
```

Azure often builds a merge commit that Bitbucket does not know; the scan then records the merge's second parent. Without a Bitbucket token the publish step still exits with the scan's code, and the artifact holds the findings.

### GitLab CI/CD

GitLab has no Code Insights target. This job scans each merge request and fails on severity; findings stay in the job log and the `scan.json` artifact.

```yaml
# Scan each merge request with 0 and fail the job on a finding at or above ZEROCI_FAIL_ON.
# Add OPENAI_API_KEY (or your model's key) as a masked, protected CI/CD variable.
# GitLab has no Code Insights target. The findings stay in the job log and in the scan.json artifact.
stages: [scan]

zero-security:
  stage: scan
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables:
    VERSION: 0.48.0 # Pin the CLI
    GIT_DEPTH: "0"
    ZEROCI_FAIL_ON: high
  script:
    - RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
    - tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
    - fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
    - fetch install.sh 1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34
    - fetch ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
    - (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
    - code=0; ZEROCI_BASE_BRANCH="$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" ZEROCI_COMMIT="$CI_MERGE_REQUEST_SOURCE_BRANCH_SHA" ZEROCI_EXIT_WITH_RESULT=1 sh "$tools/0-ci-scan.sh" || code=$?
    # Optional: push the report to your shared findings server. Set ZERO_FINDINGS_URL and a protected, masked ZERO_FINDINGS_API_KEY (needs a release with `findings push`).
    - if [ -n "${ZERO_FINDINGS_URL:-}" ] && [ -f scan.json ]; then strict=""; [ "${ZEROCI_FINDINGS_STRICT:-}" != "1" ] || strict="--strict"; if ! 0security findings push --help 2>/dev/null | grep -q 'findings push \[options\]'; then echo "findings push needs a release that includes it; skipping the push."; [ -z "$strict" ] || exit 1; else 0security findings push scan.json --commit "$CI_MERGE_REQUEST_SOURCE_BRANCH_SHA" --scan-scope diff ${strict:+"$strict"}; fi; fi
    - exit "$code"
  artifacts:
    when: always
    paths:
      - scan.json
```

### Try the recipes locally

`ci/test-env/docker-compose.yml` starts Bitbucket Data Center 9.4.14, PostgreSQL 16 and Jenkins 2.580.2 on `localhost:7990` and `localhost:8080`. Set `BITBUCKET_LICENSE` (a trial license), `BITBUCKET_ADMIN_PASSWORD` and `POSTGRES_PASSWORD`, then `docker compose -f ci/test-env/docker-compose.yml up -d`. Not started by the authors.

`ci/rehearsal/bitbucket-cloud.sh` uploads a fixture report to a test repository (`BITBUCKET_TOKEN`, `REHEARSAL_REPO`, `REHEARSAL_COMMIT`), reads it back, checks a second upload duplicates nothing, and prints checks to make by hand. No model key; `--dry-run` sends nothing. Run once, on one Bitbucket Cloud repository (2026-11-25); Data Center is not covered.

## Push findings to the shared findings server

With the [shared findings server](/server-mode/#collect-findings-from-many-repositories), any CI job or laptop can push results. Set `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY` (a write key from `0security findings keys create <name> --scope write`); without both, nothing is sent.

```bash
0security scan . --diff origin/main --format json -o scan.json
0security findings push scan.json --scan-scope diff
```

- Repository, source, ref and commit labels come from the CI environment (GitHub, GitLab, Bitbucket, Azure Pipelines, Jenkins) or git; `--repo`, `--source`, `--ref` and `--commit` override them.
- Large results are split to fit the server's limits and failed requests are retried with backoff. What the server did not take is spooled and sent first on the next push; on runners that start clean, point `ZERO_FINDINGS_SPOOL_DIR` at a persistent folder.
- Each push records that the repository was scanned (when, tool versions, `--scan-scope`). A clean scan counts.
- A failed push does not fail the build; `--strict` does.

In the Action, set `findings-url` and `findings-key`. In the Bitbucket pipe, the Jenkins library and templates using `0-ci-publish.sh`, set both variables on the publish step only, never the scan step (the pipe refuses a scan step that holds the key). The Jenkins library takes `findingsUrl`, `findingsCredential` and optionally `findingsStrict`; `ZEROCI_FINDINGS_STRICT=1` makes the publish step fail when the push did not deliver. The pinned release must include `findings push`. The GitLab job pushes when `ZERO_FINDINGS_URL` is set.

## Create Jira issues from findings

`0security findings upload --to jira-cloud` (or `jira-dc`) creates one issue per open finding. Scan with `--format json` so issues carry impact and fix advice.

```sh
0security scan --format json -o scan.json
# Preview: sends nothing, needs no token.
0security findings upload scan.json --to jira-cloud --jira-project SEC --url https://your-site.atlassian.net --dry-run
# Create. Cloud: JIRA_EMAIL (account email) and JIRA_TOKEN (API token).
export JIRA_EMAIL=you@example.com JIRA_TOKEN=...
0security findings upload scan.json --to jira-cloud --jira-project SEC --jira-issue-type Bug --jira-label team-a --url https://your-site.atlassian.net
# Data Center: JIRA_TOKEN is a personal access token (bearer); no email.
0security findings upload scan.json --to jira-dc --jira-project SEC --url https://jira.internal.example.com
```

- False-positive, fixed and suppressed findings are skipped. Findings below `--jira-min-severity` (default `low`; `info` includes all) get no issue.
- The summary is the finding's title; the description holds severity, location, weakness, impact, fix and finding id. Labels: `0security`, the severity, `0-finding-<id>` and any `--jira-label`. Issue type defaults to `Task`.
- A re-run creates only new issues, by searching the project for each `0-finding-<id>` label. A closed issue keeps its label, so it is not recreated; remove the label and the finding gets a new issue.
- `JIRA_PROJECT` and `JIRA_URL` replace `--jira-project` and `--url`. The token is read only from `JIRA_TOKEN`, sent only in the Authorization header and removed from error messages. A plain `http://` URL is refused unless it is this machine or you pass `--allow-insecure-http`.

Run one job at a time: the Cloud search index can lag and concurrent runs can duplicate an issue. Tested only against a stand-in server, not a live Jira. Required project fields are not checked in advance; if Jira refuses an issue, the error is shown.

## Review Bitbucket pull requests on your own machine

`0security sentinels bitbucket` reviews pull requests from a machine you run, on Bitbucket Cloud and Data Center, with no hosted service or pipeline. Each review scans only the changed files, publishes a Code Insights report for the head commit, keeps one summary comment up to date and adds up to ten inline comments.

This is the paid native Bitbucket integration (the `bitbucket-native` enterprise license feature; see [Free and paid](/server-mode/#free-and-paid)); it was free through v0.47.0. Without a key, `review` and `watch` refuse and name the feature and https://0.security/enterprise/. `doctor`, the Pipe, the templates, `0 scan` in your pipeline and the Code Insights upload stay free. The key is re-read on every poll, webhook delivery and before each review is published. If a running `watch` loses its key past the 30 days of grace, it logs `reviews paused: ...` with the expiry date, stops reviewing and keeps running (webhooks answer `202 Paused.`); once a key is installed it logs `reviews resumed` and picks up skipped pull requests. A review whose scan was running when the key lapsed is neither posted nor marked failed.

You need a clone whose `origin` is the Bitbucket repository (git uses your own credentials) and `BITBUCKET_TOKEN` with rights to read pull requests, write comments and write Code Insights reports. For Data Center, use `--platform dc`, `--repo PROJECT/repo` and `--url https://bitbucket.example.com`. To run this from a Sentinel, see the [Bitbucket pull request trigger](/sentinels/#bitbucket-pull-request-trigger).

```bash
export BITBUCKET_TOKEN=...
export OPENAI_API_KEY=...
0security sentinels bitbucket watch --platform cloud --repo workspace/repo --checkout ~/code/repo
```

`watch` reviews pull requests as they open or change; `review --pr <number>` reviews one.

| Option | Default | Meaning |
| --- | --- | --- |
| `--budget <usd>` | `2` | Spend limit per pull request scan; an early stop is marked partial. |
| `--max-files <n>` | `50` | Skip a pull request that changes more files, and say so in a comment. |
| `--max-inline <n>` | `10` | Most inline comments per pull request. |
| `--report-id <id>` | `0-security` | Code Insights report id. |
| `--state <file>` | `~/.0/bitbucket-review.json` | Remembers which commit of each pull request was reviewed. |
| `--no-comments`, `--no-insights` | | Post only the report, or only the comments. |
| `--model <model>` | | Model for the scan. |
| `--interval <seconds>` | `120` | `watch`: poll interval, at least 30. |
| `--max-reviews <n>` | `5` | `watch`: most pull requests one poll queues. |
| `--once` | | `watch`: poll once, finish the reviews and exit. |
| `--listen <host:port>` | | `watch`: also accept webhooks. |

### Check your setup first

`doctor` prints PASS, FAIL or SKIP per check, ends with the exact setting or scope to fix, and exits 1 when a required check fails (`--json` for JSON).

```bash
0security sentinels bitbucket doctor --platform cloud --repo workspace/repo --checkout ~/code/repo
```

It checks that:

- `BITBUCKET_TOKEN` is set (only its length is printed), Bitbucket accepts it and the repository is visible (it names a 401, 403 or 404), and it can list pull requests.
- It can write Code Insights: it creates `0-doctor-<random>` on the newest commit and deletes it. `--read-only` skips this.
- With `--pr <number>`: it can post and delete a comment.
- With `--checkout <folder>`: the clone's `origin` is the repository and `git ls-remote origin` works. Git never gets `BITBUCKET_TOKEN`.
- A model provider is configured (local settings only).
- With `BITBUCKET_WEBHOOK_SECRET` or `--listen`: the secret has 16+ characters and the address is this machine or needs a TLS proxy.

### Use a webhook

Polling needs nothing else. For faster reviews, add a webhook:

```bash
export BITBUCKET_WEBHOOK_SECRET=...   # at least 16 characters
0security sentinels bitbucket watch --platform cloud --repo workspace/repo --checkout ~/code/repo --listen 127.0.0.1:7777
```

Put a TLS proxy in front of the listener (bind `127.0.0.1`) and point the webhook at it. On Cloud, turn on **Pull request created** and **Pull request updated**; on Data Center, **Opened** and **Source branch updated**. Set the same secret on the webhook; `watch` refuses a bad signature. Polling still runs, so a missed delivery is caught on the next poll.

Before the signature is checked the listener allows 32 open connections, a body of at most 1 MiB and headers within 10 seconds each, and 30 requests a minute per address (more get `429`). Behind a proxy all requests share one address and limit.

### What a review does

- Skips closed pull requests, drafts and forks. Reviews each commit once; a new commit is reviewed again.
- Does not retry a review that failed after its scan ran (for example the token cannot write comments), since each retry would spend `--budget` again. Fix the cause, then push a new commit or run `review --pr <number>`. The `--state` file remembers the failed commit until a later review of that pull request finishes or it closes. A failure before the scan costs nothing and is retried on the next poll.
- Edits its own summary comment, keeps inline comments that still apply and removes those whose finding is gone.
- Leaves out findings in files the pull request did not change.

The report follows the limits in [Publish to Bitbucket Code Insights](#publish-to-bitbucket-code-insights).

### Run it safely

Run `watch` on a machine that holds nothing you cannot lose, with a read-only clone. The scan sees the model key (use one with a spend cap) but not `BITBUCKET_TOKEN` or `BITBUCKET_WEBHOOK_SECRET`; see [Secrets and untrusted pull requests](#secrets-and-untrusted-pull-requests). Request bodies are checked only against Atlassian's published API descriptions and a local fake server, never a live Bitbucket.

## Keep an SBOM and check it for advisories

The EU Cyber Resilience Act expects a manufacturer to keep an SBOM and check it for advisories regularly. A scheduled job can regenerate it from your lockfiles and fail on a known advisory (public OSV database). The Action does this with `mode: sbom` ([SBOM mode](#sbom-mode)); this does it without the Action.

```yaml
on:
  schedule:
    - cron: "17 5 * * *"
  workflow_dispatch:

jobs:
  sbom:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install 0
        run: |
          VERSION=0.48.0 # Pin the CLI
          curl -fsSL -o "$RUNNER_TEMP/install.sh" "https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}/install.sh"
          echo "1a20ed0ceeb9c5857e27a3b474c41c0246e37a1e165243e3773f16c9c60c1b34  $RUNNER_TEMP/install.sh" | sha256sum --check -
          RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" INSTALL_DIR="$RUNNER_TEMP/0" sh "$RUNNER_TEMP/install.sh"
          echo "$RUNNER_TEMP/0" >> "$GITHUB_PATH"
      - run: 0security sbom generate . -o sbom.cdx.json
      - run: 0security sbom check sbom.cdx.json
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: sbom, path: sbom.cdx.json }
```

`0security sbom check` exits 1 on an advisory. Add `--registry --fail-on high` to also fail on a package that looks invented or planted (`--registry` sends package names to the public registries). The output is evidence for your records; it does not make a product compliant.

## Collect evidence and draft vulnerability reports

The Cyber Resilience Act (Regulation (EU) 2024/2847) requires manufacturers to keep records of security testing and vulnerability handling and to report actively exploited vulnerabilities. 0 prepares the paperwork; it decides nothing and never claims a product complies. [Evidence for the Cyber Resilience Act](/cra-evidence/) maps each file to the duties it supports.

```bash
0security findings evidence ./evidence --repo .
```

The folder holds the findings with triage state and timestamps (JSON and Markdown), a SARIF file, a CycloneDX SBOM from the lockfiles, the fix branches in the repository (`fixes.md` lists branches only), a `manifest.json` (0 version, date, commit, SHA-256 per file) and a README saying what each file shows and does not show.

`--check-advisories` looks the SBOM up in the public OSV database; this is the only network use. Evidence and proof-of-concept bodies stay out unless `--include-evidence`. To keep a record per release, upload the folder:

```yaml
      - run: 0security findings evidence evidence --repo . --check-advisories
      - uses: actions/upload-artifact@v4
        with: { name: security-evidence, path: evidence }
```

It does not show that the code has no other weaknesses, that a fix is correct or released, or that any obligation is met.

### Sign an evidence folder

A signature shows the files are unchanged since signing. Signing is an enterprise feature (`evidence-signing`) with a key you hold; 0 never sees it.

```bash
openssl genpkey -algorithm ed25519 -out evidence-key.pem
openssl pkey -in evidence-key.pem -pubout -out evidence-key.pub.pem
chmod 600 evidence-key.pem
0security findings evidence ./evidence --repo . --sign evidence-key.pem
```

This adds `evidence.dsse.json`, a [DSSE](https://github.com/secure-systems-lab/dsse) envelope around an in-toto statement (every file's SHA-256, signing time, 0 version, models, scan ids, git commit). An auditor needs no 0 to read it. Verifying with the public key is free, offline and needs no license, even after yours expires:

```bash
0security evidence verify ./evidence --pub evidence-key.pub.pem
```

It fails when a file was changed, added or removed, the signature was removed, or another key signed. Keep the private key out of the repository and the folder. A signature does not make the findings right or complete, and anyone with your key can sign for you, so give the auditor the public key directly, not from the folder.

### Draft a report

For an actively exploited vulnerability, draft the text for one stage:

```bash
0security findings report-draft <finding> --stage early-warning
```

`--stage` is `early-warning`, `notification`, `final` or `all`. Title, severity, location, status and timestamps come from the finding. Supply the rest with `--product`, `--affected-versions`, `--exploited-since`, `--exploitation-evidence`, `--mitigation`, `--contact` or `--facts file.json`. Anything you leave out stays a visible `[to be completed by the manufacturer: ...]` blank; the draft never claims exploitation, impact or a patch you did not state. A person reviews it and submits it through the authority's channel; 0 sends nothing. Article 14 is the starting point; confirm current requirements and deadlines with the authority and your advisers.

## Packaged Bitbucket Pipe and Jenkins library

`ci/bitbucket-pipe/` is a buildable Bitbucket Pipe and `ci/jenkins-library/` an exportable Jenkins Shared Library. Both split scan (model key, untrusted) from publish (Bitbucket token, trusted); the Jenkins library needs separate physical nodes. The Pipe installs a pinned release with SHA-256 verification.

The image `ghcr.io/0sec-labs/0security-pipe` cannot be pulled anonymously (its package is not public), so a `pipe: docker://ghcr.io/0sec-labs/0security-pipe:...` line fails in Bitbucket. Use the [shared scripts](#bitbucket-pipelines), which need no image, or build it (`docker build -f ci/bitbucket-pipe/Dockerfile -t 0security-pipe:X.Y.Z .`), push it to a registry your workspace can pull from and reference it in both steps of `ci/bitbucket-pipe/bitbucket-pipelines.yml`. The official image `ghcr.io/0sec-labs/0security` cannot stand in: it starts the CLI, not `pipe.sh`, and lacks the scan and publish scripts.

The Pipe's scan step passes these model settings when set: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `ZERO_SELECTED_PROVIDER`, `ZERO_MODEL`, `ZERO_BEDROCK_MODEL`, `BEDROCK_BASE_URL` and the AWS variables Bedrock reads (`AWS_REGION`, `AWS_DEFAULT_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`, `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE`, `AWS_ROLE_SESSION_NAME`). The publish step gets none. `AWS_PROFILE` is not passed, because the Pipe has no AWS config files.

The Jenkins library takes non-secret model settings in `modelEnv`, for example `modelEnv: [ZERO_SELECTED_PROVIDER: 'bedrock', ZERO_MODEL: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0', AWS_REGION: 'eu-central-1']`. With an instance role, omit `modelCredential`. To bind a credential to another variable, set `modelCredentialVariable` to `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY` or `AWS_BEARER_TOKEN_BEDROCK`. Tested with stand-ins only, not a real Bedrock endpoint ([Amazon Bedrock](/models/#amazon-bedrock)).

Build and qualify them with [the packaging guide](https://github.com/0sec-labs/0security/tree/main/ci/packaging). Source and local tests do not establish live Bitbucket, Jenkins or Azure qualification.

