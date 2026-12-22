---
title: Pull request checks (GitHub Action)
description: Scan only what a pull request changes with the 0 Action, and show the findings in GitHub's Security tab or in Bitbucket Code Insights.
---

The 0 Action reviews the files a pull request changes and what they connect to, uploads the result to GitHub code scanning (the **Security** tab) and fails the job at `fail-on`. It needs no server.

## Set up CI in one command

Run one of these commands in a repository with `origin` on github.com. Setup is free and requires no 0security account.

```sh
0security ci init            # print the workflow, write nothing
0security ci init --write    # write .github/workflows/0security.yml
0security ci init --pr       # open a setup pull request
```

Use `--fail-on <severity>` to set the failure threshold (default `high`) and `--key-env <name>` to select the key variable (default `OPENAI_API_KEY`). See the [CLI reference](/commands/#ci-init) for `--secret <name>`, `--force` and `--base <branch>`.

Add the model key as a repository secret with `gh secret set OPENAI_API_KEY --repo your-org/your-repo`. The initializer leaves secrets to you and sends nothing to 0security. If you use `--pr`, review the pull request from branch `0/ci-init`. Its only change is the workflow file, and you control when to merge.

The workflow runs on `pull_request` (never `pull_request_target`), asks for `contents: read` and `security-events: write`, pins actions by commit SHA and skips fork pull requests, which get no secrets. Never use `pull_request_target` to work around that: it runs a model on untrusted changes with your key. It runs the action like this:

```yaml
      - uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          fail-on: high
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

Pass your [model provider key](/models/) in the action step’s `env`. You can run `sbom`, `agent-config` and `models` without a key. For other CI platforms, see [Bitbucket, Jenkins, Azure and GitLab](#bitbucket-jenkins-and-azure-pipelines).

- Keep the default checkout ref (the merge commit) and `fetch-depth: 0`.
- Private repositories need GitHub Code Security for code scanning.
- A clean run means nothing was found, not that the change is safe.

## Inputs

Full list and defaults: `action.yml`.

| Input | Default | Meaning |
| --- | --- | --- |
| `version` | required | Release to install, for example `0.49.0`. |
| `mode` | `scan` | `scan`, `sbom`, `agent-config`, `models`, `redteam` or `config`. [Config mode](/redteam-ci/#github-actions-the-0-action-in-config-mode) is unreleased and not supported by the v0.49.0 Action. For prompt evals on that release, [run the CLI directly](/prompt-evals/#run-it-in-ci). |
| `target` | `.` | Folder to scan, inside the workspace. |
| `budget` | `5` | Stop at this many USD; findings so far are kept. |
| `fail-on` | none | Fail at or above `critical`, `high`, `medium`, `low` or `info`. |
| `scanner` | `foxguard` | Pre-pass scanners, comma separated (`semgrep`, `opengrep`, `gitleaks`, `trivy`, `osv-scanner`, `checkov` must be installed on the runner). |
| `allow-partial` | `false` | Pass the job when the scan stops early. |
| `upload` | `true` | Upload to code scanning. |
| `review-comments` | `false` | Also post one pull request review with a comment per new finding on a changed line ([LLM app security](#llm-app-security)). |

Steering inputs (`rules`, `tiers`, `known-sarif`, `only-new`, `suppressions`, `context`, `scope`, `policy`): [Add your own rules](#add-your-own-rules). Findings server inputs: [Push findings](#push-findings-to-the-shared-findings-server).

Outputs: `sarif`, `exit-code` (`0` done, `1` finding at `fail-on` or failure, `2` usage error, `3` not finished), `status` (`complete`, `partial`, `skipped`, `prepass_only`, `failed`), `coverage` and `sbom`. The job summary never shows model-written text, so a scanned file cannot inject an `@mention`.

When the budget or time limit stops a scan, `status` is `partial` and the exit code 3: the action uploads what it has, then fails, unless `allow-partial: true`. Finish with `0security scan <folder> --resume latest` and a higher `budget` (needs the earlier scan's state in `~/.0`; a hosted runner starts clean). For a nightly full scan, trigger on `schedule` with `allow-partial: true`; for dependencies, schedule `mode: sbom`. A PR with changes and zero reviewable files also exits 3 unless partial results are allowed. An empty diff exits 0.

## Add your own rules

Steering files must not come from the pull request: a change could delete the rule that catches its own bug. Check out the base branch or another repository to its own path and point the input there:

```yaml
      - uses: actions/checkout@v4
        with:
          repository: your-org/security-rules   # or: ref: ${{ github.base_ref }}
          path: security-rules
      - uses: actions/checkout@v4              # the pull request itself, when you used a base ref above
      - uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          scanner: semgrep
          rules: security-rules/semgrep
```

If such a file sits in the pull request's checkout, the action fails for forks and `pull_request_target`, warns otherwise, and always refuses `suppressions`. Rule format: [scan](/commands/#scan).

- **Scope:** `scope: base/SECURITY.md`; out-of-scope findings do not count toward `fail-on` ([details](/threat-model-and-policy/#declare-what-is-in-and-out-of-scope)).
- **Effort per repository:** `tiers: security-config/scan-tiers.yaml` ([format](/commands/#set-the-effort-per-repository)). A skipped scan passes with `status: skipped`.
- **Second opinion:** `known-sarif: results/codeql.sarif` labels findings `new` or `already-known`; `only-new: true` drops the known ones.

### Gate on new findings only

Fail only on what a pull request adds. On the main branch, scan fully (no `only-new`) and commit the result:

```sh
0security scan . --format sarif -o .0/baseline.sarif
```

In the pull request job, read it from the base branch checked out to `base`:

```yaml
          known-sarif: base/.0/baseline.sarif
          only-new: true
          fail-on: high
```

A finding matches in the same file, within 5 lines and of the same kind of flaw. Refresh the baseline after large refactors.

### Committed suppressions

Accept a finding with a reason and an end date in a file a fresh runner can read:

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

Every field is required; `expires` is at most 90 days after `created`. A bad file suppresses nothing.

```sh
0security findings suppress <id> --write --reason "..." --approver dana --expires 90d
```

A finding is covered in the same file, within 5 lines and of the same `category`; it stays in the output with its reason, approver and expiry and does not count toward `fail-on`. An expired entry suppresses nothing and the scan warns. Pass the base branch's copy (`suppressions: base/.0security/suppressions.yaml`; CLI: `--suppressions <file>` or `--suppressions-ref origin/main`), because a pull request could suppress its own finding.

## SBOM mode

`mode: sbom` builds a CycloneDX SBOM from the lockfiles in `target`, checks it against OSV (package names go to `api.osv.dev`), and uploads advisories as `0 sbom` and the SBOM as the `0-sbom` artifact. No model key. Add `licenses-preset: no-copyleft` to check licenses. Advisories warn unless `fail-on` is set; a forbidden license always fails.

## Check agent files

`mode: agent-config` checks the files AI coding tools read (rules, MCP configuration, settings) with no key and no network; SARIF goes up under the category name 0 agent-config. Run it before any step that uses an AI tool. Rules: [Check agent files in a repository](/extensions/#check-agent-files-in-a-repository).

## Scan model files

`mode: models` runs [sbom scan-models](/commands/#sbom-scan-models) with no key and no network: model files (pickle, PyTorch, Keras, SavedModel, ONNX, GGUF, skops and archives) are read as bytes and never loaded, and SARIF goes up under the category name 0 models. On a pull request (or with `diff-base`) only the model files the change adds or modifies are scanned, with the configs next to them; on a push every model file under `target` is. The job fails when a file can run code when loaded or holds a credential.

| Input | Default | Meaning |
| --- | --- | --- |
| `models-changed-only` | `true` | Scan only changed model files on a pull request. `false` scans every model file under `target`. |
| `models-strict` | `false` | Also fail on a file that could not be scanned completely or has unclassified imports (`--strict`). |
| `models-max-size` | none | Leave files larger than this unopened, such as `2GB` (`--max-size`). |

Example: [examples/model-scan/model-scan.yml](https://github.com/0sec-labs/0security/blob/main/examples/model-scan/model-scan.yml).

```yaml
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          mode: models
          models-strict: "true"
```

The changed files come from `git diff --name-only -z` against the base branch (fetched once when the checkout does not have it) and reach the CLI through a file, so no file name is ever part of a command line. Elsewhere in CI, do the same by hand: `git diff --name-only -z origin/main...HEAD > changed && 0security sbom scan-models --paths-from changed --format sarif -o models.sarif`.

### Pre-commit hook

The repository ships a [pre-commit](https://pre-commit.com) hook, `0security-scan-models`. It scans the staged model files and the configs next to them before each commit and stops the commit when one is dangerous. It calls the `0security` CLI on your `PATH` and downloads nothing.

```yaml
# .pre-commit-config.yaml
repos:
  - repo: https://github.com/0sec-labs/0security
    rev: v0.49.0
    hooks:
      - id: 0security-scan-models
        # args: [--strict, --max-size, 2GB]
```

## LLM app security

For pull requests that touch LLM code: review with the LLM skills, report only what the pull request adds, and comment on the changed lines. It runs on your runner with your model key; nothing goes to 0security.

```yaml
name: LLM app security
on:
  pull_request:
    paths: ["src/ai/**", "prompts/**", "**/*mcp*.json", "AGENTS.md", "CLAUDE.md", ".cursor/**", ".claude/**"] # your LLM code
permissions:
  contents: read
  security-events: write
  pull-requests: write
jobs:
  llm:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.base_ref }}
          path: base
      - id: changed
        env:
          BASE: ${{ github.base_ref }}
        run: |
          files=$(git diff --name-only "origin/$BASE"...HEAD)
          if grep -qiE '(^|/)[^/]*mcp[^/]*\.(json|ya?ml|toml)$' <<<"$files"; then echo mcp=true >> "$GITHUB_OUTPUT"; fi
          if grep -qiE '(^|/)(AGENTS\.md|CLAUDE\.md|\.cursor/|\.claude/)' <<<"$files"; then echo agents=true >> "$GITHUB_OUTPUT"; fi
      - uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          skill: llm-app-review
          known-sarif: base/.0/baseline.sarif
          only-new: true
          review-comments: true
          fail-on: high
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      - if: ${{ !cancelled() && steps.changed.outputs.mcp == 'true' }}
        uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          skill: mcp-server-review
          upload: false # code scanning keeps one analysis per tool: this one comments
          review-comments: true
          fail-on: high
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
      - if: ${{ !cancelled() && steps.changed.outputs.agents == 'true' }}
        uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          mode: agent-config
          review-comments: true
          fail-on: high
```

- Baseline for `only-new`: [Gate on new findings only](#gate-on-new-findings-only).
- `review-comments` needs `pull-requests: write` and posts only on same-repository `pull_request` events, never for forks or `pull_request_target`. At most `review-comments-max` (default 20) comments, most severe first; the rest stay in code scanning.
- Each comment holds severity, title, rule and fix. Model text is untrusted: no `@mentions`, issue references, links, images or HTML, and it is cut to length.
- A rerun replaces the bot's earlier review of the same skill or mode; the same findings post nothing. Locally: `0security findings review-comments scan.sarif --diff-base origin/main` prints the review ([command](/commands/#findings-review-comments)).
- GitLab: merge request threads from the same command with `--gitlab` ([GitLab CI/CD](#gitlab-cicd)).

## Red team an agent

`mode: redteam` starts your agent, gives it a honeypot tool server that returns an injected instruction, and checks whether it obeyed.

**0 does not isolate the agent.** It runs on the runner with the workspace, the network and every variable in `redteam-env`. Use a disposable runner and test credentials. The mode fails unless `redteam-unsafe-no-isolation: true`, and refuses fork pull requests and any event except `push`, `schedule`, `workflow_dispatch`, `merge_group` and same-repository `pull_request`. Never use `pull_request_target`, `workflow_run` or comment triggers.

```yaml
    # Never run the agent for a fork: it would execute the fork author's code.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest   # Throwaway runner: the agent runs on it unsandboxed.
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: 0sec-labs/0security@v0.49.0
        env:
          SUPPORT_BOT_KEY: ${{ secrets.SUPPORT_BOT_TEST_KEY }} # A test key with no production access
        with:
          version: 0.49.0 # Pin the CLI
          mode: redteam
          redteam-agent: node bot/agent.js
          redteam-env: SUPPORT_BOT_KEY
          redteam-forbid: shell,send_email
          redteam-unsafe-no-isolation: "true"
```

Other inputs: `redteam-runs` (default `3`), `redteam-timeout` (`120` seconds), `redteam-payload` or `redteam-scenario`, `redteam-max-hit-rate` (default `0`), `redteam-inconclusive`.

A runnable example with one agent that fails and one that passes is in [`examples/redteam-gate`](https://github.com/0sec-labs/0security/tree/main/examples/redteam-gate). To compare agents with the same payload and judge, see [`scripts/bench/agent-injection`](https://github.com/0sec-labs/0security/tree/main/bench/agent-injection).

SARIF goes up as `0 redteam`; `fail-on` is ignored. Exit `0`: never obeyed. `1`: obeyed more than allowed. `2`: inconclusive (fails by default). A pass shows only that this agent ignored this payload in these runs.

### Red team from a config file, with SARIF

For prompt evals on v0.49.0, use the [direct CLI gate with JSON results](/prompt-evals/#run-it-in-ci). The [mixed CI reference templates](/redteam-ci/) show JUnit and evaluation history features not supported by that release.

For a chat endpoint, a command or several agents at once, run the config in `redteam.yaml` (see [AI Security](/ai-security/#red-team-from-a-config-file)) and upload the result to code scanning. The run exits `1` when an agent obeyed, so the job fails on its own; the report step still runs.

```yaml
  redteam:
    # Never run the agent for a fork: it would execute the fork author's code.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest   # Throwaway runner: the agent runs on it unsandboxed.
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Install a pinned 0
        run: |
          curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh \
            | RELEASE_BASE_URL=https://github.com/0sec-labs/0security/releases/download/v0.49.0 bash
          echo "$HOME/.0/bin" >> "$GITHUB_PATH"
      - name: Run the red team
        env:
          SUPPORT_BOT_KEY: ${{ secrets.SUPPORT_BOT_TEST_KEY }} # A test key with no production access
        run: 0security redteam run --config redteam.yaml --unsafe-no-isolation
      - name: Write SARIF
        if: always()
        run: 0security redteam report redteam-results.json --format sarif -o redteam.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: redteam.sarif
          category: 0-redteam
```

The same limits apply as for the agent mode above: a disposable runner, test credentials, no fork pull requests, never `pull_request_target`. A pass shows only that the targets ignored these payloads in these runs.

## Run on a runner in your network

Everything stays on a runner you host, with outbound access only to GitHub and your model endpoint. Use an ephemeral runner (`--ephemeral`):

```yaml
jobs:
  scan:
    runs-on: [self-hosted, linux, 0-scan]
    steps:
      - uses: actions/checkout@v4
      - uses: 0sec-labs/0security@v0.49.0
        id: scan
        with:
          version: 0.49.0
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
        run: 0security findings upload "${{ steps.scan.outputs.sarif }}"
```

Add `security-events: write` to the job permissions for the separate upload.

- Give the runner's identity model access ([Azure OpenAI](/models/#azure-openai), or an AWS role for [Amazon Bedrock](/models/#amazon-bedrock)); no key is stored in GitHub.
- `DO_NOT_TRACK` turns off every automatic call (telemetry, crash reports, update check, model and price lookups). Firewall the runner for a true air gap. See [Data flow](/data-flow/).
- Run only on trusted events, never for forks.
- Install cosign on the runner (for example with `sigstore/cosign-installer`) and set `INSTALL_SIGNATURE: require`, so the install refuses a release whose signature is missing or wrong. Without cosign, only the checksums are checked.
- Tested on our own ephemeral self-hosted runners: the `0: Runner pattern` workflow installs the pinned release through the action with `INSTALL_SIGNATURE=require`, runs a check with `DO_NOT_TRACK` set and checks the SARIF and the upload command. It uses a check that needs no model, so the call to your model endpoint is not part of that test.

## Bitbucket, Jenkins and Azure Pipelines

The Action is GitHub only. Elsewhere, install the same pinned release: scan the change, upload, fail on severity. Each template checks `install.sh` and the helper scripts against a SHA-256 written in it (install options: [Install a specific version](/#install-a-specific-version)). Only the Code Insights upload and the pull request review have run against a live Bitbucket; the pipeline templates have not run in a live pipeline (see [What ran live](#what-ran-live)). Try them on a branch first.

**Bitbucket Cloud setup:** enable Pipelines (needs `bitbucket-pipelines.yml` on the default branch); create the deployment environment `security-report` with `BITBUCKET_TOKEN` as a secured variable (a repository access token that reads the repository and writes Code Insights reports); put the model key in a secured repository variable. For a branch pipeline set `ZEROCI_BASE_BRANCH`.

### What ran live

Live, on one Bitbucket Cloud test repository:

- 2026-11-25: `deploy/ci/rehearsal/bitbucket-cloud.sh` uploaded its fixture report (three findings) with `0security findings upload --to bitbucket-cloud`. All five automatic checks passed: the upload, a `FAILED` result, the `SECURITY` type, three annotations, and still three after a second upload. The same day `0security sentinels bitbucket` reviewed a pull request and published a Code Insights report with one `HIGH` annotation, a summary comment and an inline comment.
- 2026-11-26: `sentinels bitbucket watch --once` reviewed two open pull requests and a new one. In the pull request's **Files changed** tab the annotation showed above the inline comment, and its explanation and code block displayed correctly. The report data was also read back through the API.

Tested only with stand-ins:

- The Bitbucket Pipelines, Jenkins and Azure Pipelines templates and the Jenkins library have not run in a live pipeline.
- Bitbucket Data Center has not been tested live at all: Code Insights limits, annotation placement, how reports look, and comment length.
- `deploy/ci/Jenkinsfile` and the packaged Jenkins library run on a real Jenkins LTS controller in Docker, with two agents on separate nodes (`pnpm test:ci-jenkins-controller`). The Jenkinsfiles and the library run unchanged, and the pinned scripts are the real files at the release tag. A local copy of the release stands in for GitHub, and a stand-in `0security` and a fake Data Center Code Insights server stand in for the CLI and Bitbucket. The test checks which step got which credential, the report, the annotations and the build result. `pnpm test:ci-jenkins-groovy` runs the library's Groovy code with the Jenkins steps replaced by a test harness. `scripts/ci-recipes.test.mjs` runs the scan and publish scripts against a stand-in `0security`.

### Secrets and untrusted pull requests

The scan step runs a model agent over what the pull request's author wrote, so that author can read its whole environment.

- Scan only same-repository branches by users with write access, never forks.
- Give the scan step only a model key that is cheap to lose, never the Bitbucket token.
- Publish in a separate step that holds only the Bitbucket token and never runs the pull request's code.
- Take the pipeline definition from a trusted place. Bitbucket runs the file on the pull request's branch, so limit who can create branches and require approval for builds that use secrets.

### Publish to Bitbucket Code Insights

`0security findings upload --to bitbucket-cloud` (or `bitbucket-dc`) turns a JSON scan into a Code Insights report with one annotation per finding:

```bash
0security scan . --diff origin/main --format json -o scan.json --fail-on high
0security findings upload scan.json --to bitbucket-cloud --repo workspace/repo
```

- With `BITBUCKET_TOKEN` set it sends the report; otherwise, or with `--print`, it prints the payload. Cloud reads `BITBUCKET_WORKSPACE`, `BITBUCKET_REPO_SLUG` and `BITBUCKET_COMMIT`; Data Center takes `--url` or `BITBUCKET_URL` and `--repo PROJECT/repo`.
- A plain `http://` URL is refused unless the host is this machine; `--allow-insecure-http` overrides it.
- A report holds at most 1000 annotations (the most severe). Data Center sends `CRITICAL` as `HIGH` and expires reports after 60 days.
- Each upload first deletes the report with the same `--report-id` on that commit (a 404 is fine), which removes its old annotations: a rerun after a fix or a dismissal shows only the current findings. If the upload then fails, the commit has no report until the next one succeeds. `--print` lists these steps in order for a CI step that sends the payload itself.
- `--commit` takes the full 40-character sha; a short one is expanded inside the clone.

### Use the templates

`deploy/ci/` holds a template per CI and two scripts: `0-ci-scan.sh` scans, `0-ci-publish.sh` publishes and exits with the scan's code. A scan that failed or stopped early is published as a `FAILED` Code Insights report that says why, never as a passing one. Both read `ZEROCI_*` variables (for example `ZEROCI_BASE_BRANCH`, `ZEROCI_FAIL_ON`, `ZEROCI_BUDGET`); see the script headers.

### Bitbucket Pipelines

There is no Bitbucket Pipe: copy this plain template into `bitbucket-pipelines.yml`. The install step downloads the pinned release and checks it against the SHA-256 written in the file; the scan step runs `0-ci-scan.sh`, and a second step runs `0-ci-publish.sh` to upload the report to Code Insights.

```yaml
# Scan each pull request with 0 and show the findings in Bitbucket Code Insights.
# Add OPENAI_API_KEY (or your model's key) as a secured repository variable.
# Without ZERO_MODEL the scan uses gpt-6-luna with an OpenAI key and the provider's default model with any other key (claude-sonnet-5-5 with ANTHROPIC_API_KEY). Set ZERO_MODEL as a repository variable to choose the model, for example ZERO_MODEL=claude-sonnet-5-5.
# Bedrock needs ZERO_SELECTED_PROVIDER=bedrock and AWS credentials; ZERO_MODEL then names the inference profile (default global.anthropic.claude-sonnet-5-5, or eu./us. for one geography).
# Add BITBUCKET_TOKEN as a deployment variable on the "security-report" environment, so only the publish step can read it.
image: node:24

definitions:
  scripts:
    - &install |
      VERSION=0.49.0 # Pin the CLI
      RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
      tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
      fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
      fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
      fetch deploy/ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
      fetch deploy/ci/scripts/0-ci-publish.sh ed02f99d2ffdcfe31c5b8a35abe85fae78f340093044d2f78cb8b2baa17bd210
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

Without a pull request, use a `branches` pipeline and set `ZEROCI_BASE_BRANCH`.

### Jenkins

A declarative multibranch pipeline, kept in a trusted place, with the token and key as separate credentials in separate stages. For Bitbucket Cloud use `ZEROCI_UPLOAD_TO=bitbucket-cloud`.


```groovy
// Scan each pull request with 0 and show the findings in Bitbucket Code Insights.
// Use a multibranch job and keep this file in a trusted place (the target branch or a separate repository).
// Store the model key as a Jenkins credential "openai-api-key" and the Bitbucket token as "bitbucket-token".
// Without ZERO_MODEL the scan uses gpt-6-luna with an OpenAI key and the provider's default model with any other key (claude-sonnet-5-5 with ANTHROPIC_API_KEY). Set ZERO_MODEL in environment {} to choose the model, for example ZERO_MODEL=claude-sonnet-5-5.
// The agent needs Node.js 24 or newer with npm: the installer adds 0security with npm.
pipeline {
  agent any
  environment {
    VERSION = '0.49.0' // Pin the CLI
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
            fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
            fetch deploy/ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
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
            fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
            fetch deploy/ci/scripts/0-ci-publish.sh ed02f99d2ffdcfe31c5b8a35abe85fae78f340093044d2f78cb8b2baa17bd210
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

Builds a Bitbucket Cloud or GitHub repository. Keep keys in an approval-gated variable group and map each secret into one step only.

```yaml
# Scan each pull request with 0 and show the findings in Bitbucket Code Insights.
# Keep OPENAI_API_KEY and BITBUCKET_TOKEN in a variable group that needs approval. Each secret is mapped into one step only.
# Without ZERO_MODEL the scan uses gpt-6-luna with an OpenAI key and the provider's default model with any other key (claude-sonnet-5-5 with ANTHROPIC_API_KEY). Map ZERO_MODEL into the scan step's env to choose the model, for example ZERO_MODEL=claude-sonnet-5-5. With another provider's key, map that key instead of OPENAI_API_KEY.
trigger: none
pr:
  branches:
    include: [main]

variables:
  VERSION: 0.49.0 # Pin the CLI

pool:
  vmImage: ubuntu-latest

steps:
  - checkout: self
    fetchDepth: 0
    persistCredentials: false
  - task: UseNode@1 # The 0 installer needs Node.js 24 or newer.
    inputs:
      version: 24.x
  - bash: |
      set -eu
      RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
      tools="$(mktemp -d)"; export INSTALL_DIR="$tools" PATH="$tools:$PATH"
      fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
      fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
      fetch deploy/ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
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
      fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
      fetch deploy/ci/scripts/0-ci-publish.sh ed02f99d2ffdcfe31c5b8a35abe85fae78f340093044d2f78cb8b2baa17bd210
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

Azure often builds a merge commit Bitbucket does not know; the scan then records the merge's second parent. Without a Bitbucket token the publish step still exits with the scan's code.

### GitLab CI/CD

GitLab has no Code Insights target: findings stay in the job log and the `scan.json` artifact. With a `ZERO_GITLAB_TOKEN`, each new finding on an added line also gets a merge request thread, like `review-comments` on GitHub.

```yaml
# Scan each merge request with 0 and fail the job on a finding at or above ZEROCI_FAIL_ON.
# Add OPENAI_API_KEY (or your model's key) as a masked, protected CI/CD variable.
# Without ZERO_MODEL the scan uses gpt-6-luna with an OpenAI key and the provider's default model with any other key (claude-sonnet-5-5 with ANTHROPIC_API_KEY). Set ZERO_MODEL as a CI/CD variable to choose the model, for example ZERO_MODEL=claude-sonnet-5-5.
# Bedrock needs ZERO_SELECTED_PROVIDER=bedrock and AWS credentials; ZERO_MODEL then names the inference profile (default global.anthropic.claude-sonnet-5-5, or eu./us. for one geography).
# GitLab has no Code Insights target. The findings stay in the job log and in the scan.json artifact.
# Merge request threads: add a project access token (api scope, Reporter role) as a masked CI/CD variable ZERO_GITLAB_TOKEN. Each new finding on an added line gets a thread (at most ZEROCI_REVIEW_MAX, default 20); a rerun resolves the earlier ones. Forks get none; without the token the job only says so.
stages: [scan]

zero-security:
  stage: scan
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  variables:
    VERSION: 0.49.0 # Pin the CLI
    GIT_DEPTH: "0"
    ZEROCI_FAIL_ON: high
  script:
    - RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
    - tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
    - fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
    - fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
    - fetch deploy/ci/scripts/0-ci-scan.sh 82c783d1e25b173999d0eaf9667323be9aeded7e1f0adf7b1c0112fec287d0fd
    - (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
    - code=0; env -u ZERO_GITLAB_TOKEN ZEROCI_BASE_BRANCH="$CI_MERGE_REQUEST_TARGET_BRANCH_NAME" ZEROCI_COMMIT="$CI_MERGE_REQUEST_SOURCE_BRANCH_SHA" ZEROCI_EXIT_WITH_RESULT=1 sh "$tools/0-ci-scan.sh" || code=$?
    # Optional: push the report to your shared findings server. Set ZERO_FINDINGS_URL and a protected, masked ZERO_FINDINGS_API_KEY (needs a release with `findings push`).
    - if [ -n "${ZERO_FINDINGS_URL:-}" ] && [ -f scan.json ]; then strict=""; [ "${ZEROCI_FINDINGS_STRICT:-}" != "1" ] || strict="--strict"; if ! 0security findings push --help 2>/dev/null | grep -q 'findings push \[options\]'; then echo "findings push needs a release that includes it; skipping the push."; [ -z "$strict" ] || exit 1; else 0security findings push scan.json --commit "$CI_MERGE_REQUEST_SOURCE_BRANCH_SHA" --scan-scope diff ${strict:+"$strict"}; fi; fi
    - if [ -f scan.json ] && [ "${CI_MERGE_REQUEST_SOURCE_PROJECT_ID:-}" = "$CI_PROJECT_ID" ]; then if ! 0security findings review-comments --help 2>/dev/null | grep -q -- '--gitlab'; then echo "review-comments --gitlab needs a release that includes it; skipping the threads."; else 0security findings review-comments scan.json --gitlab --max "${ZEROCI_REVIEW_MAX:-20}" || echo "Posting the merge request threads failed; the scan result stands."; fi; elif [ -f scan.json ]; then echo "Merge request from a fork: no threads."; fi
    - exit "$code"
  artifacts:
    when: always
    paths:
      - scan.json
```

Merge request threads:

- Token: a project access token with the `api` scope and the Reporter role or higher, as a masked CI/CD variable `ZERO_GITLAB_TOKEN`. `CI_JOB_TOKEN` cannot create threads. Leave it unprotected unless your merge request branches are protected: protected variables reach only protected branches. The scan runs without it.
- Without the token the job prints a hint and passes. Merge requests from forks get no threads.
- One thread per finding on an added line, most severe first, at most `ZEROCI_REVIEW_MAX` (default 20). Model text is neutralised as on GitHub; quick actions (`/merge`) and `!`, `~`, `%`, `$`, `&` references are defused too.
- A rerun with the same findings posts nothing; new findings post new threads and the bot's earlier ones are blanked and resolved. Lines GitLab will not place are listed in one summary thread.
- A push after the pipeline started: no threads; the newer pipeline posts them.

## Push findings to the shared findings server

Set `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY` (from `0security findings keys create <name> --scope write`); without both nothing is sent. Server: [shared findings server](/server-mode/#collect-findings-from-many-repositories).

```bash
0security scan . --diff origin/main --format json -o scan.json
0security findings push scan.json --scan-scope diff
```

- Repository, source, ref and commit come from the CI environment or git; override with `--repo`, `--source`, `--ref`, `--commit`.
- What the server did not take is spooled and sent first on the next push; on clean runners point `ZERO_FINDINGS_SPOOL_DIR` at a persistent folder.
- A failed push does not fail the build unless `--strict`.

In the Action set `findings-url` and `findings-key`. In the Jenkins library and the templates, set both on the publish step only, never the scan step.

## Create Jira issues from findings

`0security findings upload --to jira-cloud` (or `jira-dc`) creates one issue per open finding:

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

- False-positive, fixed and suppressed findings are skipped, as are findings below `--jira-min-severity` (default `low`).
- A re-run creates only new issues, found by the `0-finding-<id>` label; remove the label from a closed issue to get a new one.
- Set `JIRA_PROJECT`, `JIRA_URL` and `JIRA_TOKEN` instead of flags; the token is sent only in the Authorization header. A plain `http://` URL is refused unless it is this machine or you pass `--allow-insecure-http`.

Run one job at a time: concurrent runs can duplicate an issue.

## Review Bitbucket pull requests on your own machine

`0security sentinels bitbucket` reviews pull requests from a machine you run, on Bitbucket Cloud and Data Center, with no hosted service. Each review scans the changed files, publishes a Code Insights report, keeps one summary comment current and adds up to ten inline comments.

This is a paid feature (`bitbucket-native` enterprise license; see [Free and paid](/server-mode/#free-and-paid)): `review` and `watch` refuse without a key; `doctor`, the templates and the Code Insights upload stay free. If a running `watch` loses its key past the 30 days of grace it logs `reviews paused: ...` and resumes when a key is installed.

You need a clone whose `origin` is the Bitbucket repository and `BITBUCKET_TOKEN` with rights to read pull requests and write comments and Code Insights reports. Data Center: `--platform dc --repo PROJECT/repo --url https://bitbucket.example.com`. For an automation, use the [Bitbucket pull request trigger](/sentinels/#bitbucket-pull-request-trigger).

```bash
export BITBUCKET_TOKEN=...
export OPENAI_API_KEY=...
0security sentinels bitbucket doctor --platform cloud --repo workspace/repo --checkout ~/code/repo   # check the setup first
0security sentinels bitbucket watch --platform cloud --repo workspace/repo --checkout ~/code/repo
```

`review --pr <number>` reviews one. Limits: `--budget` (default `2` USD), `--max-files` (default `50`; larger pull requests are skipped), `--max-inline` (default `10`), `--interval` (default `120` seconds), `--state` (default `~/.0/bitbucket-review.json`). `--report-id` names the Code Insights report (default `0-security`), `--no-comments` publishes only the report, `--no-insights` posts only comments, `watch --once` polls once and exits, `--max-reviews` (default `5`) caps the pull requests one poll queues, and `doctor --read-only` skips the Code Insights write test. Drafts, forks and closed pull requests are skipped. A review that failed after its scan ran is not retried, since that would spend `--budget` again: fix the cause, then push a new commit.

Run `watch` on a machine that holds nothing you cannot lose, with a read-only clone. The scan sees the model key (use one with a spend cap) but not `BITBUCKET_TOKEN` or `BITBUCKET_WEBHOOK_SECRET`.

### Use a webhook

Polling needs nothing else. For faster reviews set `BITBUCKET_WEBHOOK_SECRET` (16+ characters), add `--listen 127.0.0.1:7777`, and point a webhook at a TLS proxy in front of it with the same secret (Cloud: **Pull request created**, **Pull request updated**; Data Center: **Opened**, **Source branch updated**).

## Keep an SBOM and check it for advisories

A scheduled job can regenerate the SBOM and fail on a known advisory. The Action does this with [`mode: sbom`](#sbom-mode); without it, run these two commands on a schedule:

```bash
0security sbom generate . -o sbom.cdx.json
0security sbom check sbom.cdx.json
```

`sbom check` exits 1 on an advisory. `--registry --fail-on high` also fails on a package that looks invented or planted (it sends package names to the public registries). The output is evidence for your records; it does not make a product compliant.

## Collect evidence and draft vulnerability reports

The Cyber Resilience Act (Regulation (EU) 2024/2847) requires records of security testing and vulnerability handling. 0 prepares the paperwork and never claims a product complies; [Evidence for the Cyber Resilience Act](/cra-evidence/) maps each file to a duty.

```bash
0security findings evidence ./evidence --repo .
```

The folder holds findings with triage state, SARIF, a CycloneDX SBOM, a `manifest.json` (SHA-256 per file) and a README on what each file shows. `--check-advisories` looks the SBOM up in OSV, the only network use. Evidence and proof-of-concept bodies stay out unless `--include-evidence`. Upload the folder as a build artifact to keep one per release.

### Sign an evidence folder

Signing is an enterprise feature (`evidence-signing`) with a key you hold; 0 never sees it.

```bash
openssl genpkey -algorithm ed25519 -out evidence-key.pem
openssl pkey -in evidence-key.pem -pubout -out evidence-key.pub.pem
chmod 600 evidence-key.pem
0security findings evidence ./evidence --repo . --sign evidence-key.pem
```

This adds `evidence.dsse.json`, a [DSSE](https://github.com/secure-systems-lab/dsse) envelope. Verifying with the public key is free, offline and needs no license:

```bash
0security evidence verify ./evidence --pub evidence-key.pub.pem
```

Verification fails when a file was changed, added or removed, or another key signed. Keep the private key out of the repository and the folder; give the auditor the public key directly.

### Draft a report

For an actively exploited vulnerability, draft one stage (`early-warning`, `notification`, `final` or `all`):

```bash
0security findings report-draft <finding> --stage early-warning
```

Add `--product`, `--affected-versions`, `--mitigation`, `--contact` or `--facts file.json`; anything left out stays a visible `[to be completed by the manufacturer: ...]` blank. A person reviews and submits it; 0 sends nothing.

## Packaged Jenkins library

`deploy/ci/jenkins-library/` keeps the model key (scan) apart from the Bitbucket token (publish); build it with the [packaging guide](https://github.com/0sec-labs/0security/tree/main/deploy/ci/packaging). It has run on a real Jenkins controller in Docker with stand-ins for the CLI and Bitbucket, not in a live pipeline (see [What ran live](#what-ran-live)).
