---
title: Pull request checks (GitHub Action)
description: Review pull requests in GitHub’s Security tab or Bitbucket Code Insights.
tableOfContents:
  maxHeadingLevel: 2
---

Check changed files and related code on GitHub. No server required.

## Set up CI in one command

Run in a repository with a GitHub.com `origin`. No 0security account required.

```sh
0security ci init            # print the workflow, write nothing
0security ci init --write    # write .github/workflows/0security.yml
0security ci init --pr       # open a setup pull request
```

Save the model key as a repository secret.

```sh
gh secret set OPENAI_API_KEY --repo your-org/your-repo
```

`ci init` defaults to `--fail-on high` and `--key-env OPENAI_API_KEY`. Review the workflow PR before merging. See [setup options](/commands/#ci-init).

:::caution
Keep `pull_request` and skip forks. `pull_request_target` can expose secrets.
:::

```yaml
      - uses: 0sec-labs/0security@v0.49.0
        with:
          version: 0.49.0 # Pin the CLI
          fail-on: high
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

Set the [model key](/models/) in `env` except for `sbom`, `agent-config` and `models`. See [other CI platforms](#bitbucket-jenkins-and-azure-pipelines).

Use `fetch-depth: 0` with the default merge commit. Grant `contents: read` and `security-events: write`. Private repositories need GitHub Code Security.

## Inputs

Set `version` to a release. See [all inputs](https://github.com/0sec-labs/0security/blob/main/action.yml), [rules](#add-your-own-rules), [review comments](#llm-app-security), [config mode](/redteam-ci/#github-actions-the-0-action-in-config-mode) and [shared findings](#push-findings-to-the-shared-findings-server).

| Input | Default | Purpose |
| --- | --- | --- |
| `mode` | `scan` | Choose `scan`, `sbom`, `agent-config`, `models` or `redteam`. `config` is unreleased. The v0.49.0 Action requires the [direct CLI workflow](/prompt-evals/#run-it-in-ci) for evaluations. |
| `target` | `.` | Select a workspace folder |
| `budget` | `5` | Limit spending in USD |
| `fail-on` | None | Fail at or above a severity |
| `scanner` | `foxguard` | List installed scanners, comma-separated |
| `upload` | `true` | Publish SARIF |

Exit codes are `0` for completion, `1` for a threshold hit or failure, `2` for usage errors and `3` for partial coverage. Empty diffs pass. Changed PRs without reviewable files count as partial.

Partial reports still upload. Set `allow-partial: true` to accept them. To resume, restore `~/.0` and run `0security scan <folder> --resume latest` with a higher budget.

## Add your own rules

Read rules from the base branch or a trusted repository so PRs cannot remove their own checks.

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

- Keep [scan rules](/commands/#scan) outside the PR checkout. The action warns or fails for files inside it and always rejects PR suppressions.
- Set [`scope`](/threat-model-and-policy/#declare-what-is-in-and-out-of-scope) to exclude findings from `fail-on`. Use [`tiers`](/commands/#set-the-effort-per-repository) to vary effort by repository.

### Gate on new findings only

Commit a full scan from main as the baseline.

```sh
0security scan . --format sarif -o .0/baseline.sarif
```

Check out the base branch under `base`.

```yaml
          known-sarif: base/.0/baseline.sarif
          only-new: true
          fail-on: high
```

`only-new` excludes matching categories within five lines in the same file. Refresh after refactors.

### Committed suppressions

Commit an exception on the base branch.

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

Supply all fields. Expiry must fall within 90 days of creation.

```sh
0security findings suppress <id> --write --reason "..." --approver dana --expires 90d
```

Set `suppressions: base/.0security/suppressions.yaml`. Matches use the same file, category and five-line tolerance. Invalid or expired entries cannot suppress findings.

## SBOM mode

`mode: sbom` checks lockfile package names at `api.osv.dev`. Download CycloneDX from `0-sbom`. Advisories (`0 sbom`) warn unless `fail-on` applies. `licenses-preset: no-copyleft` fails on forbidden licenses.

## Check agent files

Run `mode: agent-config` before AI tools to [check rules, MCP and settings](/extensions/#check-agent-files-in-a-repository) offline. Find SARIF under **0 agent-config**.

## Scan model files

`mode: models` [scans offline](/commands/#sbom-scan-models) and fails on load-time code or embedded credentials. Find SARIF under **0 models**.

PRs scan changed files and nearby configs. Pushes scan all of `target`. Set `models-changed-only: false` for full PR coverage. `models-strict` fails incomplete checks or unclassified imports. See the [example workflow](https://github.com/0sec-labs/0security/blob/main/examples/model-scan/model-scan.yml).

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

### Pre-commit hook

Add `0security-scan-models` to [pre-commit](https://pre-commit.com). The hook uses `0security` on `PATH` to block dangerous staged models or neighboring configs offline.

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

Add this step after checking out the PR and [baseline](#gate-on-new-findings-only) on a trusted runner.

```yaml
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
```

Grant `pull-requests: write` only for same-repository PRs. Comments cover the 20 most severe new findings on changed lines by default. [Preview locally](/commands/#findings-review-comments) or [post GitLab threads](#gitlab-cicd).

## Red team an agent

`mode: redteam` checks whether your agent follows an injected tool instruction.

:::caution[Use a disposable runner and test credentials]
The agent can access the runner’s workspace, network and every variable in `redteam-env`. You must explicitly set `redteam-unsafe-no-isolation: true`.

Use `push`, `schedule`, `workflow_dispatch`, `merge_group` or same-repository `pull_request`. The action rejects forks and other events. Never use `pull_request_target`, `workflow_run` or comment triggers.
:::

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

See [passing and failing agents](https://github.com/0sec-labs/0security/tree/main/examples/redteam-gate) or [compare agents](https://github.com/0sec-labs/0security/tree/main/bench/agent-injection).

Check `0 redteam` SARIF. The gate uses `redteam-max-hit-rate` instead of `fail-on`. Inconclusive runs fail by default. A pass covers only tested payloads.

### Red team from a config file, with SARIF

Use the same isolation precautions for [redteam.yaml](/ai-security/#red-team-from-a-config-file). For v0.49.0, run the [CLI gate with JSON results](/prompt-evals/#run-it-in-ci). The [mixed CI templates](/redteam-ci/) require evaluation JUnit and history features unavailable in that release.

## Run on a runner in your network

Use an ephemeral runner (`--ephemeral`) with access to GitHub and your model endpoint.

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

- Grant `security-events: write` and [Azure OpenAI](/models/#azure-openai) or [Amazon Bedrock](/models/#amazon-bedrock) access.
- Restrict outbound traffic with a firewall. See [Data flow](/data-flow/).
- Run only on trusted events. Exclude forks.
- Install cosign (for example, with `sigstore/cosign-installer`) and set `INSTALL_SIGNATURE: require`. Missing or invalid signatures then block installation. Without cosign, the default installer checks only checksums.

The `0: Runner pattern` workflow tested ephemeral self-hosted runners with `INSTALL_SIGNATURE=require` and `DO_NOT_TRACK`. It verified the pinned Action install, SARIF and upload command. The check needed no model, so it did not test your model endpoint.

## Bitbucket, Jenkins and Azure Pipelines

Pipeline templates verify `install.sh` and helper SHA-256 hashes before running the [pinned release](/#install-a-specific-version).

Test on a branch first. See [What ran live](#what-ran-live).

**Set up Bitbucket Cloud**

1. Add `bitbucket-pipelines.yml` to the default branch and enable Pipelines.
2. Create a deployment environment named `security-report`.
3. Add `BITBUCKET_TOKEN` as a secured deployment variable. Use a repository access token that can read the repository and write Code Insights reports.
4. Store the model key as a secured repository variable.
5. For branch pipelines, set `ZEROCI_BASE_BRANCH`.

### What ran live

Live tests covered Bitbucket Cloud uploads, reviews and comments. Jenkins tests used simulated CLI and Bitbucket responses. Data Center and live pipelines remain untested.

### Secrets and untrusted pull requests

Treat the scan environment as visible to the PR author. Use trusted branches only and require approval for secret access. Give scanning a capped model key. Publish separately with only the Bitbucket token and no PR code.

### Publish to Bitbucket Code Insights

Upload a JSON scan as a report with one annotation per finding.

```bash
0security scan . --diff origin/main --format json -o scan.json --fail-on high
0security findings upload scan.json --to bitbucket-cloud --repo workspace/repo
```

Preview with `--print`. Set `BITBUCKET_TOKEN` to publish. [Uploads](/commands/#findings-upload) replace the previous report before writing up to 1,000 annotations. Failure can leave no report. Data Center maps `CRITICAL` to `HIGH` and expires reports after 60 days.

### Use the templates

Set `ZEROCI_*` variables per `deploy/ci/scripts/`. Partial and failed scans publish as `FAILED`.

### Bitbucket Pipelines

Copy this template into `bitbucket-pipelines.yml`. Keep scanning and publishing separate.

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

Use a trusted multibranch pipeline. For Cloud set `ZEROCI_UPLOAD_TO=bitbucket-cloud`.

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

For Azure merge commits the scan can report against the second parent.

### GitLab CI/CD

Read findings in the job log or `scan.json`. Set `ZERO_GITLAB_TOKEN` for merge request threads.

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

Use a masked project token (`api`, Reporter or higher). Only protected branches receive protected variables. Threads skip forks and stale pipelines. `ZEROCI_REVIEW_MAX` defaults to 20 new findings on added lines.

## Push findings to the shared findings server

Create a [shared server](/server-mode/#collect-findings-from-many-repositories) key with `0security findings keys create <name> --scope write`. Set `ZERO_FINDINGS_URL` and `ZERO_FINDINGS_API_KEY` on the publish step only.

```bash
0security scan . --diff origin/main --format json -o scan.json
0security findings push scan.json --scan-scope diff
```

For GitHub Actions use `findings-url` and `findings-key`. Persist `ZERO_FINDINGS_SPOOL_DIR` for retries. Add `--strict` to fail builds on [push errors](/commands/#findings-push).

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

Run one job at a time. Keep `0-finding-<id>` labels to prevent duplicates. Use HTTPS. [Upload options](/commands/#findings-upload) include `--jira-min-severity` (default `low`).

## Review Bitbucket pull requests on your own machine

`0security sentinels bitbucket` scans changed files locally, publishes Code Insights and updates PR comments.

`review` and `watch` require [enterprise `bitbucket-native`](/server-mode/#free-and-paid). After 30 days’ grace, `watch` pauses until relicensed. `doctor`, templates and uploads remain free.

Set the clone’s `origin` to Bitbucket. Grant `BITBUCKET_TOKEN` PR read and comment/report write access. For Data Center add `--platform dc --repo PROJECT/repo --url https://bitbucket.example.com`. [Automate reviews](/sentinels/#bitbucket-pull-request-trigger).

```bash
export BITBUCKET_TOKEN=...
export OPENAI_API_KEY=...
0security sentinels bitbucket doctor --platform cloud --repo workspace/repo --checkout ~/code/repo   # check the setup first
0security sentinels bitbucket watch --platform cloud --repo workspace/repo --checkout ~/code/repo
```

Use a disposable host, read-only clone and capped model key. [`watch`](/commands/#sentinels-bitbucket-watch) skips drafts, forks, closed PRs and, by default, changes over 50 files. After post-scan failures, fix the cause and push a new commit.

### Use a webhook

Set `BITBUCKET_WEBHOOK_SECRET` (16+ characters) and `--listen 127.0.0.1:7777`. Forward PR creation and update events through a TLS proxy using the same secret.

## Keep an SBOM and check it for advisories

Use [`mode: sbom`](#sbom-mode) in the Action, or schedule these commands to regenerate the SBOM and check advisories:

```bash
0security sbom generate . -o sbom.cdx.json
0security sbom check sbom.cdx.json
```

Advisories exit 1. `--registry --fail-on high` sends names to public registries to flag suspicious packages.

## Collect evidence and draft vulnerability reports

[Map files to Cyber Resilience Act duties](/cra-evidence/). Records alone cannot establish compliance.

```bash
0security findings evidence ./evidence --repo .
```

Archive findings, SARIF, CycloneDX, `manifest.json` hashes and README per release. Only `--check-advisories` contacts OSV. Evidence and proof-of-concept bodies require `--include-evidence`.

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

Store the private key outside both folders. Send the public key directly to the auditor. See [offline verification](/evidence-format/).

### Draft a report

For an actively exploited vulnerability, draft one stage (`early-warning`, `notification`, `final` or `all`):

```bash
0security findings report-draft <finding> --stage early-warning
```

Use `--facts file.json` to fill known details. Complete remaining blanks before manual submission.

## Packaged Jenkins library

[Package the Jenkins library](https://github.com/0sec-labs/0security/tree/main/deploy/ci/packaging) to separate scan and publishing credentials. See [test coverage](#what-ran-live).
