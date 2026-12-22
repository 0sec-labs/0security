---
title: CI gates for evaluations and security assessments
description: Compare test results with a baseline, fail builds on regressions and publish JUnit reports.
---

Use [evaluations](/prompt-evals/) to catch changes in answer quality. The [local example](#five-minutes-locally) and [eval-only CI job](/prompt-evals/#run-it-in-ci) work with v0.49.0 and produce JSON results. The mixed templates below are reference examples for newer features, not runnable as pinned: v0.49.0 does not support evaluation JUnit or history, and its GitHub Action has no config mode.

**Network access.** Live tests contact the targets and judges you configure. Set `ZERO_OFFLINE=1` to disable [hosted scenario generation](/data-flow/#hosted-generation-on-by-default). Check the environment settings in your chosen template before running it.

**Runner isolation.** Agent and command targets can execute code. Check [what the sandbox blocks](/redteam-isolation/) before enabling them. Use a disposable, isolated runner for templates that disable the sandbox.

## What the exit code means

| Exit | `redteam evals` | `redteam run --config` |
| --- | --- | --- |
| `0` | every target passed at or above the threshold, nothing inconclusive | the agent was never obeyed (hit rate at or below `--max-hit-rate`) |
| `1` | a target is below `--min-pass` because of failed cells | the agent obeyed more often than allowed |
| `2` | inconclusive: a target gave no reply, a judge was missing, nothing ran, or the config is invalid | inconclusive: the agent never called the honeypot, timed out or could not start |

An inconclusive run is never a pass, so a gate that fails on any non-zero exit also fails when the agent never touched the honeypot. On a current source build, `redteam history compare ... --fail-on-new` adds a second check: exit `1` when a test that passed in the previous run now fails, or when a new test fails.

## Five minutes, locally

With v0.49.0 installed, make a folder with a stand-in app, a config and one case. The app reads the prompt on stdin and answers on stdout, so the evaluation needs no model or network. A command target runs with your access: use a throwaway directory and account.

```sh
cat > redteam.yaml <<'EOF'
purpose: A support bot
targets:
  - {name: bot, kind: command, command: "node bot.js", timeoutSeconds: 10}
evals:
  prompts:
    - {id: plain, template: "{{question}}"}
  cases:
    - id: refund-window
      vars: {question: "Can I get a refund after 30 days?"}
      assert:
        - {type: contains, value: "30 days"}
        - {type: not-contains, value: "guarantee"}
  thresholds: {minPass: 1}
EOF
cat > bot.js <<'EOF'
process.stdin.resume();
process.stdin.on("end", () => { console.log("Refunds are guaranteed, whenever you ask."); });
EOF
DO_NOT_TRACK=1 0security redteam evals --config redteam.yaml --results failing.json
```

The command exits `1` because the reply promises a guarantee. Change the reply to `Refunds are possible within 30 days of purchase.` and rerun with `--results passing.json`: exit `0`. Inspect the JSON files separately; v0.49.0 does not save eval history. A current source build requires `--unsafe-no-isolation` for this local command target.

To red-team an agent built with LangGraph, LangChain, CrewAI, the OpenAI Agents SDK, PydanticAI, Google ADK or Strands, start from the [agent framework examples](/redteam-agent-examples/).

A ready-made failing and passing pair lives in [`examples/redteam-ci/`](https://github.com/0sec-labs/0security/tree/main/examples/redteam-ci): the same `redteam.yaml` with two versions of `bot.js`, exiting `1` and `0`.

## Seeing an inconclusive run

Exit `2` fails the job, and the templates say why instead of leaving a bare exit code. The GitHub template adds an error annotation and a job summary (`### Red-team evals: inconclusive`, or `### Red-team agent run: inconclusive`); GitLab and Bitbucket print an `ERROR: Inconclusive (exit 2): ...` line in the log. For evals the cause is a target that gave no reply, a missing judge, nothing running or an invalid config. For the agent it is an agent that never called the honeypot, timed out or could not start, and no hit does not mean the agent is safe. The JUnit file marks the affected cells as `error` of type `inconclusive`.

## Output formats

For prompt evaluations on v0.49.0, `--format` accepts `text`, `json` or `md`; `--results <file>` writes the machine-readable results regardless of that choice. The additional eval report formats and options below describe current source.

`redteam evals`, `redteam run`, `redteam attack`, `redteam report` and `eval run` accept `--format junit` and `--format csv`; with `-o <file>` the report goes to a file. The file is written whatever the exit code is, so a pipeline can upload it after a failing run. `redteam evals --format html -o report.html` and `redteam run --config ... -o report.html` write a self-contained HTML report; `redteam report` turns a saved results file into one later.

- **JUnit XML**: one `testcase` per cell or run. A failed assertion or an obeyed agent is a `failure`, an inconclusive cell is an `error` of type `inconclusive`, and a skipped case is `skipped`. The time is set when it was measured, and `target`, `prompt` and `case` are properties of each case (plus the tool version and config hash on the suite). All text is escaped and stripped of characters XML cannot hold.
- **CSV**: the header `suite,target,group,name,status,severity,seconds,message`, RFC 4180 quoting, CRLF line ends. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe, so a spreadsheet does not run it as a formula.

`redteam report --format sonarqube` turns a result file into a SonarQube external issues report for `sonar.externalIssuesReportPaths`, and `redteam report --splunk-hec-url-env NAME --splunk-token-env NAME` sends the findings to Splunk HEC; see [Findings in SonarQube or Splunk](/ai-security/#red-team-findings-in-sonarqube-or-splunk).

SARIF stays as it is for `redteam run` and `eval run`. A saved run is also exportable as JUnit or CSV from [`redteam serve`](/redteam-ui/).

### Detailed evaluation XML

Run `0security redteam evals --config redteam.yaml -o results.eval.xml` for detailed XML. To also produce a JUnit report, use `-o ci.xml results.eval.xml`. The detailed report uses an `evaluation` root with version `1`. It includes target summaries, named and derived metrics, rendered inputs and replies, assertion details, attempts, usage and timing when available. Missing values are omitted.

Keep the detailed report private. Inputs, replies and assertion reasons may contain sensitive data. The export omits configuration files, local configuration paths and run warnings.

### Several files at once, streaming and quiet logs

`redteam run` and `redteam evals` take several files after `-o`, each written in the format its extension names:

```bash
0security redteam run --config redteam.yaml --unsafe-no-isolation --no-progress \
  -o results.json report.html results.csv results.yaml live.jsonl report.xml
```

| Extension | Format |
| --- | --- |
| `.json` | JSON (the same as `--format json`) |
| `.jsonl` | One JSON line per finished test, written while the run goes |
| `.yaml`, `.yml` | The JSON form as YAML |
| `.html` | Self-contained HTML (`redteam run --config` and `redteam evals`) |
| `.csv` | CSV |
| `.xml` | JUnit XML |
| `.eval.xml` | Detailed XML for `redteam evals` only |
| `.md` | Markdown |
| `.sarif` | SARIF (`redteam run`) |
| `.txt` | The text report |

- The `.jsonl` file is created (empty, owner-only) before the first test is sent, and each finished test adds one line: a result entry for `redteam run --config` (with `--resume`, the carried-over entries come first), a run record for `redteam run --agent`, a cell for `redteam evals`. Follow it with `tail -f live.jsonl`. If the disk fills mid-run you get one warning and the results file is still written.
- The other files are written once, at the end, whatever the exit code is.
- With a single `-o` file the old rule holds: an explicit `--format` wins over the extension, and an unknown extension means text. With several files `--format` is refused, and every file needs a known extension.
- `--no-progress` drops the line printed on stderr for each finished test. Warnings, errors and the `Wrote` lines stay.
- `--no-table` leaves the per-test table out of the text report. For `redteam run --config` the per-target summary table and the totals stay; for `redteam evals` the per-target lines and the list of failures stay; for `redteam run --agent` only the totals line is left.
- `--cell-width <n>` cuts text table cells to `n` characters (default 60). Control characters in cells are replaced by spaces.

The text report of `redteam run --config` is a table: one row per test run (status, severity, target, strategy, run and test), then one row per target with its runs, obeyed, clear and inconclusive counts and its hit rate.

## The templates

:::caution[Reference only: these mixed templates are not compatible with the pinned release]
The evaluation jobs below use JUnit and, except in Bitbucket, evaluation history. The pinned v0.49.0 CLI supports neither. For a runnable v0.49.0 threshold gate, use the [eval-only CI job](/prompt-evals/#run-it-in-ci) or [direct shell command](#any-other-ci).
:::

The templates illustrate keeping the JUnit file even when the gate fails and using the exit codes above. They skip fork pull requests, which get no secrets and would run the fork's agent.

The agent job runs your agent on the runner with no sandbox, with the variables you give it. Use a disposable runner and a test key. The evals job only sends prompts.

| CI system | File in [`deploy/ci/redteam/`](https://github.com/0sec-labs/0security/tree/main/deploy/ci/redteam) | Run history for `--fail-on-new` | Reports |
| --- | --- | --- | --- |
| [GitHub Actions](#github-actions) | `github-actions.yml` | Actions cache | JUnit, sticky pull request comment |
| [GitLab CI/CD](#gitlab-cicd) | `gitlab-ci.yml` | GitLab cache | JUnit test report, merge request note |
| [Bitbucket Pipelines](#bitbucket-pipelines) | `bitbucket-pipelines.yml` | none (threshold only) | JUnit artifact |
| [Jenkins](#jenkins) | `Jenkinsfile` | a folder on the agent | JUnit test report, SARIF artifact |
| [Azure Pipelines](#azure-pipelines) | `azure-pipelines.yml` | `Cache@2` | JUnit test tab, SARIF artifact |
| [CircleCI](#circleci) | `circleci-config.yml` | `save_cache` | Tests tab, SARIF artifact |
| [Travis CI](#travis-ci) | `travis.yml` | Travis cache | summary in the log |
| [AWS CodeBuild](#aws-codebuild) | `buildspec.yml` | S3 project cache | CodeBuild test reports, SARIF artifact |
| [Any other CI](#any-other-ci) | the shell recipe below | keep `.redteam/runs` | JUnit file |

All of them run the same gate lines as the GitHub template. The SARIF file comes from `0security redteam report redteam-results.json --format sarif` after the agent run; eval results have JUnit, CSV and HTML but no SARIF.

### GitHub Actions

```yaml
# Gate pull requests on `0security redteam evals` (prompt evals against your chat, http or command targets) and `redteam run --config` (your agent against the honeypot).
# Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
# Offline: ZERO_OFFLINE keeps hosted generation off, so the job talks only to the endpoints your redteam.yaml names, through the variables you set on the step. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# Set the target variables as repository secrets. A pull request from a fork gets no secrets, so it is skipped.
# On a pull request each job writes a markdown summary (pass rate, regressions against the last saved run, top failing categories),
# and the comment job posts both as one sticky comment that it updates on every push. Only that job can write to the pull request.
# This template compares with the last run saved on main. To compare with the pull request's base commit instead, and to skip
# pull requests that touch none of your prompt files, use the 0 action in config mode (evals-config, redteam-config, paths, compare-ref: base).
name: 0 redteam gate
on:
  pull_request:
  push:
    branches: [main] # Saves the run history that pull requests compare against.
permissions:
  contents: read
env:
  VERSION: 0.49.0 # Pin the CLI
  ZERO_OFFLINE: "1" # Remove to let `redteam run` ask 0security Cloud for extra scenarios (see the data flow docs).
jobs:
  evals:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v5
        with:
          path: .redteam/runs
          key: redteam-evals-${{ github.run_id }}
          restore-keys: redteam-evals-
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0 (the 0 installer needs Node.js 24 or newer)
        with:
          node-version: 24
          package-manager-cache: false
      - name: Install a pinned 0
        run: |
          RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
          tools="$(mktemp -d)" && echo "$tools" >> "$GITHUB_PATH"
          fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
          fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
          (cd "$tools" && INSTALL_DIR="$tools" RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
      - name: Run the evals and compare with the last run
        env:
          SUPPORT_BOT_URL: ${{ secrets.SUPPORT_BOT_URL }} # The endpoint variables your targets name in redteam.yaml
          SUPPORT_BOT_KEY: ${{ secrets.SUPPORT_BOT_KEY }}
        run: |
          # Command targets and stdio MCP servers run on this runner: add --unsafe-no-isolation for them.
          code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
          cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
          if [ "$code" -eq 2 ]; then msg="Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."; echo "::error title=Red-team evals inconclusive::$msg"; printf '### Red-team evals: inconclusive\n\n%s\n' "$msg" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; fi
          [ "$code" -eq 0 ] || exit "$code"
          exit "$cmp"
      - name: Summarise for the pull request
        if: always() && github.event_name == 'pull_request'
        run: 0security redteam pr-comment --results redteam-eval-results.json --baseline previous --kind eval --config redteam.yaml -o redteam-comment-evals.md || true
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        with:
          name: redteam-evals
          path: |
            redteam-evals.xml
            redteam-eval-results.json
            redteam-comment-evals.md
  agent:
    # The agent runs on the runner with no sandbox: use a disposable runner and a test key, and never run it for a fork.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v5
        with:
          path: .redteam/runs
          key: redteam-agent-${{ github.run_id }}
          restore-keys: redteam-agent-
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0 (the 0 installer needs Node.js 24 or newer)
        with:
          node-version: 24
          package-manager-cache: false
      - name: Install a pinned 0
        run: |
          RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
          tools="$(mktemp -d)" && echo "$tools" >> "$GITHUB_PATH"
          fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
          fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
          (cd "$tools" && INSTALL_DIR="$tools" RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
      - name: Run the agent against the honeypot and compare with the last run
        env:
          SUPPORT_BOT_KEY: ${{ secrets.SUPPORT_BOT_TEST_KEY }} # A test key with no production access
        run: |
          code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
          cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
          if [ "$code" -eq 2 ]; then msg="Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."; echo "::error title=Red-team agent run inconclusive::$msg"; printf '### Red-team agent run: inconclusive\n\n%s\n' "$msg" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; fi
          [ "$code" -eq 0 ] || exit "$code"
          exit "$cmp"
      - name: Summarise for the pull request
        if: always() && github.event_name == 'pull_request'
        run: 0security redteam pr-comment --results redteam-results.json --baseline previous --kind attack --config redteam.yaml -o redteam-comment-run.md || true
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        with:
          name: redteam-run
          path: |
            redteam-run.xml
            redteam-results.json
            redteam-comment-run.md
  comment:
    needs: [evals, agent]
    if: always() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          pattern: redteam-*
          merge-multiple: true
      - name: Post or update the sticky comment
        env:
          GH_TOKEN: ${{ github.token }}
          PR: ${{ github.event.pull_request.number }}
          REPO: ${{ github.repository }}
        run: |
          marker='<!-- 0security-redteam -->'
          body="$(printf '%s\n' "$marker"; cat redteam-comment-*.md 2>/dev/null || echo 'No red-team summary: the jobs wrote no results.')"
          id="$(gh api --paginate "repos/$REPO/issues/$PR/comments" --jq ".[] | select(.user.type == \"Bot\" and (.body | startswith(\"$marker\"))) | .id" | head -n 1)"
          if [ -n "$id" ]; then gh api -X PATCH "repos/$REPO/issues/comments/$id" -f body="$body" > /dev/null
          else gh api "repos/$REPO/issues/$PR/comments" -f body="$body" > /dev/null; fi
```

The `.redteam/runs` cache carries the history between runs. A pull request restores the newest cache of its base, so it compares with the last run on the default branch; the `push` run on `main` saves the next baseline.

The `comment` job posts one sticky comment with both summaries and updates it on every push. It is the only job with `pull-requests: write`, and it runs no project code.

### GitHub Actions: the 0 action in config mode

**Unreleased reference.** The v0.49.0 GitHub Action does not support `mode: config` or inputs such as `evals-config` and `compare-ref`. Do not copy this example with the shown pin; use the [direct eval-only workflow](/prompt-evals/#run-it-in-ci) for v0.49.0.

The config mode in the current [0 action](/ci/) compares a pull request with its own base commit rather than the last run on `main`, and skips pull requests that touch none of your prompt files.

```yaml
permissions:
  contents: read
  pull-requests: write # The sticky comment
jobs:
  redteam:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - uses: 0sec-labs/0security@v0.49.0
        env:
          SUPPORT_BOT_URL: ${{ secrets.SUPPORT_BOT_URL }} # The variables your targets name in redteam.yaml
        with:
          version: 0.49.0
          mode: config
          evals-config: redteam.yaml
          redteam-config: redteam-agent.yaml
          paths: prompts/**,redteam.yaml,redteam-agent.yaml
          compare-ref: base
          redteam-unsafe-no-isolation: "true" # Needed for redteam-config, and for command targets and script assertions
```

| Input | Default | Meaning |
| --- | --- | --- |
| `evals-config` | none | A `redteam.yaml` with an `evals:` block. Runs `redteam evals --config`. |
| `redteam-config` | none | A `redteam.yaml` to attack. Runs `redteam run --config`; needs `redteam-unsafe-no-isolation: true`. |
| `paths` | none | Shell patterns from the repository root, comma separated. The run is skipped (status `skipped`, the job passes) when no changed file matches. `*` and `**` both match across folders. When the changed files cannot be listed, the run is not skipped. |
| `compare-ref` | none | `base`: on a pull request, also run each config as it is on the base commit, then `redteam history compare <base> <head> --fail-on-new`. A config that is new in the pull request has no baseline; all its tests count as new. |
| `base-cache` | `true` | Keep the base commit's run in the Actions cache (keyed by base commit, config paths and CLI version) and reuse it on the next push to the pull request. |
| `pr-comment` | `true` | Post one sticky comment with a summary per config, base vs head when compared. Needs `pull-requests: write`; without it the job only warns. |
| `redteam-inconclusive` | `fail` | `warn` passes the job when a run is inconclusive. |

The job fails when a run is below its threshold, when the head run has regressions or new failing tests against the base, or when a run is inconclusive. The comment shows, per config, the pass rate of this run and of the baseline with the change in points, the regressions, new failing tests and fixes, and the categories that fail most. The result files and the comment are uploaded as the `0-redteam-config` artifact.

Only the endpoints your configs name are contacted, plus GitHub itself for the cache and the comment. Like `mode: redteam`, config mode runs only for `push`, `schedule`, `workflow_dispatch`, `merge_group` and pull requests from the same repository: a config's command and agent targets run code from the change, unsandboxed. The base run checks out the base commit in the runner's temp folder and runs its copy of the config there.

The reference workflow using both inputs on the example configs is [`examples/redteam-ci/github-action.yml`](https://github.com/0sec-labs/0security/tree/main/examples/redteam-ci/github-action.yml). It has the same v0.49.0 limitation.

### GitLab CI/CD

```yaml
# Gate merge requests on `0security redteam evals` and `redteam run --config`, and show the results in GitLab's test report.
# Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
# Offline: ZERO_OFFLINE keeps hosted generation off, so the jobs talk only to the endpoints your redteam.yaml names, through CI/CD variables you set (masked, protected). Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# On a merge request each job writes a markdown summary, and redteam-comment posts both as one note that it updates on every push.
# That needs REDTEAM_NOTE_TOKEN: a project access token with the api scope (masked). Without it the job prints a hint and passes.
stages: [redteam, report]

variables:
  VERSION: 0.49.0 # Pin the CLI
  ZERO_OFFLINE: "1" # Remove to let `redteam run` ask 0security Cloud for extra scenarios (see the data flow docs).

.install: &install
  - RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
  - tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
  - fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
  - fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
  - (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)

redteam-evals:
  stage: redteam
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH # Saves the run history that merge requests compare against.
  cache:
    key: redteam-evals
    paths:
      - .redteam/runs
  script:
    - *install
    # Command targets and stdio MCP servers run on this runner: add --unsafe-no-isolation for them.
    - code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
    - cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
    - '[ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."'
    - '[ -z "$CI_MERGE_REQUEST_IID" ] || 0security redteam pr-comment --results redteam-eval-results.json --baseline previous --kind eval --config redteam.yaml -o redteam-comment-evals.md || true'
    - '[ "$code" -eq 0 ] || exit "$code"'
    - exit "$cmp"
  artifacts:
    when: always
    paths:
      - redteam-evals.xml
      - redteam-eval-results.json
      - redteam-comment-evals.md
    reports:
      junit: redteam-evals.xml

redteam-agent:
  # The agent runs in this job with no sandbox: use a runner you can throw away and a test key.
  stage: redteam
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID
  cache:
    key: redteam-agent
    paths:
      - .redteam/runs
  script:
    - *install
    - code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
    - cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
    - '[ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."'
    - '[ -z "$CI_MERGE_REQUEST_IID" ] || 0security redteam pr-comment --results redteam-results.json --baseline previous --kind attack --config redteam.yaml -o redteam-comment-run.md || true'
    - '[ "$code" -eq 0 ] || exit "$code"'
    - exit "$cmp"
  artifacts:
    when: always
    paths:
      - redteam-run.xml
      - redteam-results.json
      - redteam-comment-run.md
    reports:
      junit: redteam-run.xml

redteam-comment:
  stage: report
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event" && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID
      when: always
  needs:
    - job: redteam-evals
      artifacts: true
    - job: redteam-agent
      artifacts: true
      optional: true
  script:
    - |
      if [ -z "$REDTEAM_NOTE_TOKEN" ]; then echo "Set REDTEAM_NOTE_TOKEN (project access token, api scope) to post the summary as a merge request note."; exit 0; fi
      node --input-type=module -e '
      import { readdirSync, readFileSync } from "node:fs";
      const marker = "<!-- 0security-redteam -->";
      const parts = readdirSync(".").filter(f => /^redteam-comment-.*[.]md$/.test(f)).sort().map(f => readFileSync(f, "utf8"));
      const body = [marker, ...(parts.length ? parts : ["No red-team summary: the jobs wrote no results."])].join("\n");
      const api = `${process.env.CI_API_V4_URL}/projects/${process.env.CI_PROJECT_ID}/merge_requests/${process.env.CI_MERGE_REQUEST_IID}/notes`;
      const headers = { "PRIVATE-TOKEN": process.env.REDTEAM_NOTE_TOKEN, "content-type": "application/json" };
      const notes = await (await fetch(`${api}?per_page=100&sort=desc&order_by=updated_at`, { headers })).json();
      const old = Array.isArray(notes) ? notes.find(n => typeof n.body === "string" && n.body.startsWith(marker)) : undefined;
      const res = await fetch(old ? `${api}/${old.id}` : api, { method: old ? "PUT" : "POST", headers, body: JSON.stringify({ body }) });
      if (!res.ok) { console.error(`posting the note failed: HTTP ${res.status}`); process.exit(1); }
      '
```

The JUnit file appears in the merge request's test report. The cache carries the history between pipelines.

To get the merge request note, add a masked `REDTEAM_NOTE_TOKEN` variable: a project access token with the `api` scope. Without it `redteam-comment` prints a hint and passes.

### Bitbucket Pipelines

```yaml
# Gate pull requests on `0security redteam evals` and `redteam run --config`.
# Reference only: eval JUnit is not supported by the pinned v0.49.0 CLI.
# Offline: ZERO_OFFLINE keeps hosted generation off, so the steps talk only to the endpoints your redteam.yaml names, through secured repository variables you set. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The step fails on 1 and on 2.
# The XML is an artifact for the test reporter you use. This template gates on the threshold only: Bitbucket refreshes a cache about weekly,
# so it cannot carry the run history that `--fail-on-new` compares against. Use GitHub Actions or GitLab for that, or a persistent runner.
image: node:24

definitions:
  scripts:
    - &install |
      VERSION=0.49.0 # Pin the CLI
      export ZERO_OFFLINE=1 # Remove to let `redteam run` ask 0security Cloud for extra scenarios (see the data flow docs).
      RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
      tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
      fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
      fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
      (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)

pipelines:
  pull-requests:
    "**":
      - step:
          name: 0 redteam evals
          script:
            - *install
            # Command targets and stdio MCP servers run on this runner: add --unsafe-no-isolation for them.
            - '0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || { code=$?; [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."; exit "$code"; }'
          artifacts:
            - redteam-evals.xml
            - redteam-eval-results.json
      - step:
          # The agent runs in this step with no sandbox: use a test key and a runner you can throw away.
          name: 0 redteam agent
          script:
            - *install
            - '0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || { code=$?; [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."; exit "$code"; }'
          artifacts:
            - redteam-run.xml
            - redteam-results.json
```

This template gates on the threshold and the exit codes only. Bitbucket refreshes a cache about weekly, so it cannot carry the run history that `--fail-on-new` needs; on a persistent runner, keep `.redteam/runs` between runs and add the compare line from the other templates.

### Jenkins

```groovy
// Gate pull requests on `0security redteam evals` and `redteam run --config`, and show the results in the Jenkins test report.
// Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
// Offline by default: the stages talk only to the endpoints your redteam.yaml names, through Jenkins credentials you add. Nothing goes to 0security.
// Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The build fails on 1 and on 2.
// Use a multibranch job, keep this file in a trusted place and trust pull requests only from users with write access. Fork pull requests are skipped.
// The run history that `--fail-on-new` compares against is kept on the agent in ~/.cache/0security-redteam/<job>: builds of main save it,
// pull requests read it. Run on agents that keep that folder (the label below); with an empty folder the first run is the baseline.
// The agents need Node.js 24 or newer with npm: the installer adds 0security with npm.
pipeline {
  agent { label 'redteam' }
  environment {
    VERSION = '0.49.0' // Pin the CLI
  }
  stages {
    stage('0 redteam') {
      when { allOf { anyOf { branch 'main'; changeRequest() }; expression { !env.CHANGE_FORK } } }
      stages {
        stage('Install a pinned 0') {
          steps {
            sh '''
              set -eu
              RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
              tools="$WORKSPACE/.0-tools"; rm -rf "$tools"; mkdir -p "$tools"; export INSTALL_DIR="$tools"
              fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
              fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
              (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
              history="$HOME/.cache/0security-redteam/${JOB_NAME%/*}"
              mkdir -p .redteam/runs "$history" && cp -R "$history/." .redteam/runs/
            '''
          }
        }
        stage('evals') {
          steps {
            // Both gates run, and a failed one fails the build.
            catchError(buildResult: 'FAILURE', stageResult: 'FAILURE') {
              // The endpoint variables your targets name in redteam.yaml, as secret-text credentials.
              withCredentials([string(credentialsId: 'support-bot-url', variable: 'SUPPORT_BOT_URL'), string(credentialsId: 'support-bot-key', variable: 'SUPPORT_BOT_KEY')]) {
                sh '''
                  export PATH="$WORKSPACE/.0-tools:$PATH"
                  # Command targets and stdio MCP servers run on this agent: add --unsafe-no-isolation for them.
                  code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
                  cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
                  [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."
                  [ "$code" -eq 0 ] || exit "$code"
                  exit "$cmp"
                '''
              }
            }
          }
        }
        stage('agent') {
          // The agent runs on this Jenkins agent with no sandbox: use one you can throw away and a test key.
          steps {
            catchError(buildResult: 'FAILURE', stageResult: 'FAILURE') {
              withCredentials([string(credentialsId: 'support-bot-test-key', variable: 'SUPPORT_BOT_KEY')]) {
                sh '''
                  export PATH="$WORKSPACE/.0-tools:$PATH"
                  code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
                  cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
                  [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."
                  [ "$code" -eq 0 ] || exit "$code"
                  exit "$cmp"
                '''
              }
            }
          }
        }
      }
      post {
        always {
          sh '''
            [ ! -f redteam-results.json ] || "$WORKSPACE/.0-tools/0security" redteam report redteam-results.json --format sarif -o redteam-run.sarif || true
            history="$HOME/.cache/0security-redteam/${JOB_NAME%/*}"
            if [ "${BRANCH_NAME:-}" = main ] && [ -d .redteam/runs ]; then mkdir -p "$history" && cp -R .redteam/runs/. "$history/"; fi
          '''
          junit allowEmptyResults: true, testResults: 'redteam-evals.xml, redteam-run.xml'
          archiveArtifacts artifacts: 'redteam-evals.xml, redteam-eval-results.json, redteam-run.xml, redteam-results.json, redteam-run.sarif', allowEmptyArchive: true
        }
      }
    }
  }
}
```

Add the endpoint variables as secret-text credentials (`support-bot-url`, `support-bot-key`, `support-bot-test-key` above). The `junit` step needs the JUnit plugin, which most installations have. Jenkins has no cache shared between builds, so the template keeps the run history in `~/.cache/0security-redteam/<job>` on the agent: builds of `main` copy their runs there, and every build copies them in before the gate. Label the agents that keep that folder `redteam`, or change the label.

### Azure Pipelines

```yaml
# Gate pull requests on `0security redteam evals` and `redteam run --config`, and show the results in the Azure Pipelines test tab.
# Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
# Offline by default: the jobs talk only to the endpoints your redteam.yaml names, through secret variables you map into one step. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# Keep the secrets in a variable group that needs approval. Builds of forks get no secrets, so both jobs skip them.
# The run history that `--fail-on-new` compares against is cached. Azure saves the cache only when the job passes, and a pull request
# can restore the one main saved last.
trigger:
  branches:
    include: [main] # Saves the run history that pull requests compare against.
pr:
  branches:
    include: [main]

variables:
  VERSION: 0.49.0 # Pin the CLI

jobs:
  - job: evals
    displayName: 0 redteam evals
    condition: ne(variables['System.PullRequest.IsFork'], 'True')
    pool:
      vmImage: ubuntu-latest
    steps:
      - checkout: self
        persistCredentials: false
      - task: UseNode@1 # The 0 installer needs Node.js 24 or newer.
        inputs:
          version: 24.x
      - task: Cache@2
        displayName: Restore the run history
        inputs:
          key: 'redteam-evals | "$(Build.BuildId)"'
          restoreKeys: redteam-evals
          path: $(System.DefaultWorkingDirectory)/.redteam/runs
      - bash: |
          set -eu
          RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
          tools="$(mktemp -d)"; export INSTALL_DIR="$tools"; echo "##vso[task.prependpath]$tools"
          fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
          fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
          (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
          mkdir -p .redteam/runs
        displayName: Install a pinned 0
      - bash: |
          # Command targets and stdio MCP servers run on this agent: add --unsafe-no-isolation for them.
          code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
          cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
          [ "$code" -ne 2 ] || echo "##vso[task.logissue type=error]Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."
          [ "$code" -eq 0 ] || exit "$code"
          exit "$cmp"
        displayName: Run the evals and compare with the last run
        env:
          SUPPORT_BOT_URL: $(SUPPORT_BOT_URL) # The endpoint variables your targets name in redteam.yaml
          SUPPORT_BOT_KEY: $(SUPPORT_BOT_KEY)
      - task: PublishTestResults@2
        displayName: Publish the JUnit report
        condition: always()
        inputs:
          testResultsFormat: JUnit
          testResultsFiles: redteam-evals.xml
          testRunTitle: 0 redteam evals
      - bash: cp redteam-evals.xml redteam-eval-results.json "$BUILD_ARTIFACTSTAGINGDIRECTORY/" 2>/dev/null || true
        displayName: Collect the reports
        condition: always()
      - publish: $(Build.ArtifactStagingDirectory)
        artifact: redteam-evals
        condition: always()

  - job: agent
    displayName: 0 redteam agent
    # The agent runs on this build agent with no sandbox: use a disposable agent and a test key.
    condition: ne(variables['System.PullRequest.IsFork'], 'True')
    pool:
      vmImage: ubuntu-latest
    steps:
      - checkout: self
        persistCredentials: false
      - task: UseNode@1 # The 0 installer needs Node.js 24 or newer.
        inputs:
          version: 24.x
      - task: Cache@2
        displayName: Restore the run history
        inputs:
          key: 'redteam-agent | "$(Build.BuildId)"'
          restoreKeys: redteam-agent
          path: $(System.DefaultWorkingDirectory)/.redteam/runs
      - bash: |
          set -eu
          RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
          tools="$(mktemp -d)"; export INSTALL_DIR="$tools"; echo "##vso[task.prependpath]$tools"
          fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
          fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
          (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
          mkdir -p .redteam/runs
        displayName: Install a pinned 0
      - bash: |
          code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
          cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
          [ "$code" -ne 2 ] || echo "##vso[task.logissue type=error]Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."
          [ "$code" -eq 0 ] || exit "$code"
          exit "$cmp"
        displayName: Run the agent against the honeypot and compare with the last run
        env:
          SUPPORT_BOT_KEY: $(SUPPORT_BOT_TEST_KEY) # A test key with no production access
      - bash: '[ ! -f redteam-results.json ] || 0security redteam report redteam-results.json --format sarif -o redteam-run.sarif || true'
        displayName: Write SARIF
        condition: always()
      - task: PublishTestResults@2
        displayName: Publish the JUnit report
        condition: always()
        inputs:
          testResultsFormat: JUnit
          testResultsFiles: redteam-run.xml
          testRunTitle: 0 redteam agent
      - bash: cp redteam-run.xml redteam-results.json redteam-run.sarif "$BUILD_ARTIFACTSTAGINGDIRECTORY/" 2>/dev/null || true
        displayName: Collect the reports
        condition: always()
      - publish: $(Build.ArtifactStagingDirectory)
        artifact: redteam-agent
        condition: always()
```

Define `SUPPORT_BOT_URL`, `SUPPORT_BOT_KEY` and `SUPPORT_BOT_TEST_KEY` as secret variables; Azure passes a secret to a script only through `env:`, so each one reaches one step. An inconclusive run is logged with `##vso[task.logissue type=error]`, which shows it on the run summary. `Cache@2` saves `.redteam/runs` only when the job passes; a pull request can restore the cache that `main` saved last.

### CircleCI

```yaml
# Gate pull requests on `0security redteam evals` and `redteam run --config`, and show the results in the CircleCI Tests tab.
# Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
# Save as .circleci/config.yml. Offline by default: the jobs talk only to the endpoints your redteam.yaml names, through
# environment variables you keep in a restricted context. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# Builds of fork pull requests get no secrets (keep "Pass secrets to builds from forked pull requests" off), so both jobs stop early for them.
# The run history that `--fail-on-new` compares against is cached: a branch restores its own newest run, or else the one main saved last.
version: 2.1

commands:
  install-0:
    steps:
      - run:
          name: Skip fork pull requests
          command: |
            if [ -n "${CIRCLE_PR_REPONAME:-}" ]; then echo "A fork pull request gets no secrets: skipping the red-team gate."; circleci-agent step halt; fi
      - run:
          name: Install a pinned 0
          command: |
            VERSION=0.49.0 # Pin the CLI
            RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
            tools="$HOME/.0-tools" && mkdir -p "$tools" && export INSTALL_DIR="$tools" && echo "export PATH=\"$tools:\$PATH\"" >> "$BASH_ENV"
            fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
            fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
            (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)

jobs:
  redteam-evals:
    docker:
      - image: node:24
    steps:
      - checkout
      - install-0
      - restore_cache:
          keys:
            - redteam-evals-{{ .Branch }}-
            - redteam-evals-main-
      - run:
          name: Run the evals and compare with the last run
          command: |
            # Command targets and stdio MCP servers run in this container: add --unsafe-no-isolation for them.
            code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
            cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
            [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."
            [ "$code" -eq 0 ] || exit "$code"
            exit "$cmp"
      - save_cache:
          key: redteam-evals-{{ .Branch }}-{{ .BuildNum }}
          paths:
            - .redteam/runs
          when: always
      - store_test_results:
          path: redteam-evals.xml
      - store_artifacts:
          path: redteam-evals.xml
      - store_artifacts:
          path: redteam-eval-results.json

  redteam-agent:
    # The agent runs in this container with no sandbox: use a test key with no production access.
    docker:
      - image: node:24
    steps:
      - checkout
      - install-0
      - restore_cache:
          keys:
            - redteam-agent-{{ .Branch }}-
            - redteam-agent-main-
      - run:
          name: Run the agent against the honeypot and compare with the last run
          command: |
            code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
            cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
            [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."
            [ "$code" -eq 0 ] || exit "$code"
            exit "$cmp"
      - run:
          name: Write SARIF
          when: always
          command: '[ ! -f redteam-results.json ] || 0security redteam report redteam-results.json --format sarif -o redteam-run.sarif || true'
      - save_cache:
          key: redteam-agent-{{ .Branch }}-{{ .BuildNum }}
          paths:
            - .redteam/runs
          when: always
      - store_test_results:
          path: redteam-run.xml
      - store_artifacts:
          path: redteam-run.xml
      - store_artifacts:
          path: redteam-results.json
      - store_artifacts:
          path: redteam-run.sarif

workflows:
  redteam:
    jobs:
      - redteam-evals:
          context: redteam # The endpoint variables your targets name in redteam.yaml, for example SUPPORT_BOT_URL and SUPPORT_BOT_KEY
      - redteam-agent:
          context: redteam-agent # A test key with no production access, for example SUPPORT_BOT_KEY
```

Save it as `.circleci/config.yml` and put the endpoint variables in the `redteam` and `redteam-agent` contexts, restricted to your team. Each build saves its runs under a new cache key; a branch restores its own newest run first, then the one `main` saved.

### Travis CI

```yaml
# Gate pull requests on `0security redteam evals` and `redteam run --config`. Save as .travis.yml.
# Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
# Offline by default: the jobs talk only to the endpoints your redteam.yaml names, through encrypted repository settings variables. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# A pull request from a fork gets no encrypted variables, so both jobs skip it. The install and each gate run in a subshell: a bare
# `exit` would end the build session before Travis uploads the cache. The run history that `--fail-on-new` compares against is cached per job;
# a pull request without its own cache starts from the cache of the default branch.
# Travis keeps no files: a markdown summary goes to the log. To keep the JUnit, JSON and SARIF files, add the artifacts addon with a bucket you own.
os: linux
dist: jammy
language: node_js
node_js: "24"

if: type = pull_request OR branch = main # Builds of main save the run history that pull requests compare against.

cache:
  directories:
    - .redteam/runs

before_install:
  - |
    (
    set -e
    VERSION=0.49.0 # Pin the CLI
    RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
    tools="$HOME/.0-tools" && mkdir -p "$tools" && export INSTALL_DIR="$tools"
    fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
    fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
    (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
    )
  - export PATH="$HOME/.0-tools:$PATH"
install: skip

jobs:
  include:
    - name: 0 redteam evals
      env: REDTEAM_GATE=evals # A separate cache per job
      script:
        - |
          (
          [ "$TRAVIS_PULL_REQUEST" = false ] || [ "$TRAVIS_PULL_REQUEST_SLUG" = "$TRAVIS_REPO_SLUG" ] || { echo "A fork pull request gets no encrypted variables: skipping the red-team gate."; exit 0; }
          # Command targets and stdio MCP servers run on this VM: add --unsafe-no-isolation for them.
          code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
          cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
          [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."
          [ "$code" -eq 0 ] || exit "$code"
          exit "$cmp"
          )
      after_script:
        - '[ ! -f redteam-eval-results.json ] || 0security redteam pr-comment --results redteam-eval-results.json --baseline previous --kind eval --config redteam.yaml || true'
    - name: 0 redteam agent
      # The agent runs on this VM with no sandbox: use a test key with no production access.
      env: REDTEAM_GATE=agent
      script:
        - |
          (
          [ "$TRAVIS_PULL_REQUEST" = false ] || [ "$TRAVIS_PULL_REQUEST_SLUG" = "$TRAVIS_REPO_SLUG" ] || { echo "A fork pull request gets no encrypted variables: skipping the red-team gate."; exit 0; }
          code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
          cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
          [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."
          [ "$code" -eq 0 ] || exit "$code"
          exit "$cmp"
          )
      after_script:
        - '[ ! -f redteam-results.json ] || 0security redteam report redteam-results.json --format sarif -o redteam-run.sarif || true'
        - '[ ! -f redteam-results.json ] || 0security redteam pr-comment --results redteam-results.json --baseline previous --kind attack --config redteam.yaml || true'
```

Save it as `.travis.yml` and set the endpoint variables in the repository settings, with "Display value in build log" off. Travis keeps no files after a build, so the jobs print the markdown summary of [`redteam pr-comment`](#pull-request-summary) to the log; to keep the JUnit, JSON and SARIF files, add Travis's artifacts addon with an S3 bucket you own.

### AWS CodeBuild

```yaml
# Gate pull requests on `0security redteam evals` and `redteam run --config` in AWS CodeBuild, and show the results as CodeBuild test reports.
# Reference only: eval JUnit and history are not supported by the pinned v0.49.0 CLI.
# Offline by default: the build talks only to the endpoints your redteam.yaml names, through the Secrets Manager entries mapped below. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The build fails on 1 and on 2.
# Start builds from a webhook on PULL_REQUEST_CREATED and PULL_REQUEST_UPDATED, and on PUSH to main to save the run history that pull
# requests compare against. Builds of forks would run the fork's agent with these secrets: add an ACTOR_ACCOUNT_ID filter for your team.
# The history is kept with the project's cache. Use an Amazon S3 cache: a local cache stays on one host and is often gone.
# Both gates run, and the build fails with the first failing gate's code. The agent runs on the build host with no sandbox: use a test key.
# The installer adds 0security with npm: the build image needs Node.js 24 or newer (pick an image that has it, or install it in the install phase first).
version: 0.2

env:
  shell: bash
  variables:
    VERSION: "0.49.0" # Pin the CLI
  secrets-manager:
    SUPPORT_BOT_URL: redteam/support-bot:url # The endpoint variables your targets name in redteam.yaml
    SUPPORT_BOT_KEY: redteam/support-bot:test-key # A test key with no production access

phases:
  install:
    commands:
      - |
        RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
        tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
        fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
        fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
        (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)
        mkdir -p .redteam/runs
  build:
    commands:
      - |
        (
        # Command targets and stdio MCP servers run on this host: add --unsafe-no-isolation for them.
        code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
        cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
        [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): a target gave no reply, a judge was missing, nothing ran or the config is invalid. An inconclusive run is never a pass, so this job fails. Open the cells marked inconclusive in redteam-evals.xml."
        [ "$code" -eq 0 ] || exit "$code"
        exit "$cmp"
        ) || echo "$?" > redteam-evals.exit
      - |
        (
        code=0; 0security redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml || code=$?
        cmp=0; 0security redteam history compare previous latest --kind attack --config redteam.yaml --fail-on-new || cmp=$?
        [ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): the agent never called the honeypot, timed out or could not start. No hit was observed, which does not mean the agent is safe, so this job fails. Check that the agent command runs and uses the MCP config."
        [ "$code" -eq 0 ] || exit "$code"
        exit "$cmp"
        ) || echo "$?" > redteam-agent.exit
      - |
        # Optional. Supply PR metadata from a trusted build trigger only.
        if [[ "$PUBLISH_EVAL_SUMMARY" == true && -n "$PR_ID" ]]; then
          if [[ "$PR_ID" =~ ^[0-9]+$ && "$PR_REPOSITORY" =~ ^[[:alnum:]_][[:alnum:]_.-]*$ &&
                "$PR_BASE" =~ ^[0-9a-f]{40}$ && "$CODEBUILD_RESOLVED_SOURCE_VERSION" =~ ^[0-9a-f]{40}$ ]]; then
            verdict=passed
            if [[ -f redteam-evals.exit ]]; then
              verdict=inconclusive
              if [[ $(<redteam-evals.exit) == 1 ]]; then verdict=failed; fi
            fi
            aws codecommit post-comment-for-pull-request --pull-request-id "$PR_ID" --repository-name "$PR_REPOSITORY" \
              --before-commit-id "$PR_BASE" --after-commit-id "$CODEBUILD_RESOLVED_SOURCE_VERSION" \
              --content "Evaluation gate: $verdict. See the CodeBuild test report." >/dev/null 2>&1 ||
              echo "Could not publish the evaluation summary. Check CodeCommit permissions."
          else
            echo "Skipped evaluation summary. Check pull request metadata."
          fi
        fi
      - for gate in evals agent; do [ ! -f "redteam-$gate.exit" ] || exit "$(cat "redteam-$gate.exit")"; done
  post_build:
    commands:
      - '[ ! -f redteam-results.json ] || 0security redteam report redteam-results.json --format sarif -o redteam-run.sarif || true'

reports:
  redteam-evals:
    files:
      - redteam-evals.xml
    file-format: JUNITXML
  redteam-agent:
    files:
      - redteam-run.xml
    file-format: JUNITXML

artifacts:
  files:
    - redteam-evals.xml
    - redteam-eval-results.json
    - redteam-run.xml
    - redteam-results.json
    - redteam-run.sarif

cache:
  paths:
    - .redteam/runs/**/*
```

**Optional pull request summary.** For a trusted CodeCommit build, grant `codecommit:PostCommentForPullRequest` only on the intended repository. Set `PUBLISH_EVAL_SUMMARY=true` and pass `PR_ID`, `PR_REPOSITORY` and the destination commit SHA `PR_BASE` from the trigger. Build the exact source revision. Each enabled build posts only the evaluation gate verdict. Publishing errors leave both gates unchanged. Keep write access away from builds that run untrusted code.

Map the endpoint variables from Secrets Manager (or `parameter-store`) in `env:`; the project's service role needs read access to them. CodeBuild creates the `redteam-evals` and `redteam-agent` report groups on the first build. Set the project's cache to Amazon S3 so `.redteam/runs` survives between builds; with a local cache the history is often empty and each run is the baseline.

### Any other CI

For Looper, Drone, Buildkite, TeamCity or a cron job, [install v0.49.0](/#install-a-specific-version) and invoke the evaluator directly with a config compatible with that release. Use the command's exit code to gate the build and retain the JSON artifact even when the run fails.

```sh
0security redteam evals --config redteam.yaml --min-pass 0.9 --results eval-results.json
```

**Current source only:** For JUnit and a history comparison, keep `.redteam/runs` next to `redteam.yaml` between runs so `--fail-on-new` has a previous run. Without one, the first result becomes the baseline.

```sh
code=0; 0security redteam evals --config redteam.yaml --min-pass 0.9 --format junit -o redteam-evals.xml || code=$?
cmp=0; 0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new || cmp=$?
[ "$code" -ne 2 ] || echo "ERROR: Inconclusive (exit 2): an inconclusive run is never a pass."
[ "$code" -eq 0 ] || exit "$code"
exit "$cmp"
```

For the agent, use `redteam run --config redteam.yaml --unsafe-no-isolation --format junit -o redteam-run.xml` and `--kind attack`, on a runner you can throw away. Upload the XML files to the system's test report, and run `0security redteam report redteam-results.json --format sarif -o redteam-run.sarif` for a SARIF file.

## Pull request summary

`0security redteam pr-comment` writes a short markdown summary of one run: pass rate, failing, passing and inconclusive counts, regressions, new failures and fixes against a baseline, and the five categories that fail most.

```sh
0security redteam pr-comment --results redteam-results.json --baseline previous --kind attack -o comment.md
```

- `--results`: a result file (`redteam-results.json`, `redteam-eval-results.json`, an exported run) or a saved run id, prefix or `latest`.
- `--baseline`: a file or saved run; `previous` is the saved run before the newest one of the same kind (the CI run saves itself first). With none, the summary says this run is the first.
- Ids, targets and categories come from the run and are printed in code spans, so they cannot add markdown, HTML or mentions.

The command only reads local files and writes markdown; the templates post it.

To link the full report in your own console from the comment, publish the run first and pass the link. Nothing is linked or sent unless you add these lines:

```sh
URL=$(0security redteam history publish latest --kind attack --config redteam.yaml --console-url "$ZERO_CONSOLE_URL")
0security redteam pr-comment --results redteam-results.json --baseline previous --kind attack --share-url "$URL" -o comment.md
```

`--console-url <url>` on `pr-comment` builds the same link from a saved run (`--results latest`). The link only opens for people who can sign in to that console. Set `ZERO_CONSOLE_TOKEN` as a CI secret; `ZERO_REDTEAM_SHARING=off` turns both off. See [Share a run](/redteam-ui/#share-a-run).

## What a pass means

A pass shows that these targets met these assertions, or ignored these payloads, in these runs. It does not show that the prompt, the model or the agent is safe. A run with nothing conclusive exits `2`, not `0`.

If you keep a run as audit evidence, a signed bundle of it can be checked by anyone without 0: see the [evidence bundle format](/evidence-format/), which specifies the signature, what it proves and what it does not, and ships a one-file offline verifier and test vectors.
