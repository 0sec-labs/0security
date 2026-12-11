---
title: Red-team CI gate
description: Gate a pipeline on prompt evals and an agent red-team run in five minutes, with a threshold, a regression check against the last run and JUnit output. Templates for GitHub Actions, GitLab CI and Bitbucket Pipelines. Offline by default.
---

This page gets a pipeline from nothing to a gate that fails on a bad prompt change or an agent that obeys an injected instruction. It uses [`redteam evals`](/prompt-evals/) for chat, http and command targets and [`redteam run --config`](/ai-security/#red-team-from-a-config-file) for agents. Both are free and need no account.

**Offline by default.** Nothing here contacts a 0security service. The commands talk only to the endpoints your `redteam.yaml` names through your own environment variables (one request per eval cell, and one judge request per `llm-rubric` assertion if you opt into a model judge). Hosted generation stays off unless you turn it on in the config.

## What the exit code means

| Exit | `redteam evals` | `redteam run --config` |
| --- | --- | --- |
| `0` | every target passed at or above the threshold, nothing inconclusive | the agent was never obeyed (hit rate at or below `--max-hit-rate`) |
| `1` | a target is below `--min-pass` because of failed cells | the agent obeyed more often than allowed |
| `2` | inconclusive: a target gave no reply, a judge was missing, nothing ran, or the config is invalid | inconclusive: the agent never called the honeypot, timed out or could not start |

An inconclusive run is never a pass, so a gate that fails on any non-zero exit also fails when the agent never touched the honeypot. `redteam history compare ... --fail-on-new` adds a second check: exit `1` when a test that passed in the previous run now fails, or when a new test fails.

## Five minutes, locally

Make a folder with a stand-in app, a config and one case. The app reads the prompt on stdin and answers on stdout, so the example needs no model and no network.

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
0security redteam evals --config redteam.yaml --format junit -o redteam-evals.xml   # exit 1 (the command target runs in the sandbox): the reply promises a guarantee
```

Change the reply to `Refunds are possible within 30 days of purchase.` and run it again: exit `0`. Then compare the two runs, which the command saved in `.redteam/runs/`:

```sh
0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new   # exit 0: one fix, nothing worse
```

`previous` and `latest` mean the two newest runs; with `--kind eval` or `--kind attack` only runs of that kind count, so a pipeline that runs both gates compares like with like. When there is no earlier run, the first one is the baseline and the exit is `0`.

A command target runs on the machine with your access: use a throwaway directory and account.

A ready-made failing and passing pair lives in [`examples/redteam-ci/`](https://github.com/0sec-labs/0security/tree/main/examples/redteam-ci): the same `redteam.yaml` with two versions of `bot.js`, exiting `1` and `0`.

## Seeing an inconclusive run

Exit `2` fails the job, and the templates say why instead of leaving a bare exit code. The GitHub template adds an error annotation and a job summary (`### Red-team evals: inconclusive`, or `### Red-team agent run: inconclusive`); GitLab and Bitbucket print an `ERROR: Inconclusive (exit 2): ...` line in the log. For evals the cause is a target that gave no reply, a missing judge, nothing running or an invalid config. For the agent it is an agent that never called the honeypot, timed out or could not start, and no hit does not mean the agent is safe. The JUnit file marks the affected cells as `error` of type `inconclusive`.

## Output formats

`redteam evals`, `redteam run`, `redteam attack`, `redteam report` and `eval run` accept `--format junit` and `--format csv`; with `-o <file>` the report goes to a file. The file is written whatever the exit code is, so a pipeline can upload it after a failing run. `redteam evals --format html -o report.html` writes a self-contained HTML report; for `redteam run --config` results use `redteam report`.

- **JUnit XML**: one `testcase` per cell or run. A failed assertion or an obeyed agent is a `failure`, an inconclusive cell is an `error` of type `inconclusive`, and a skipped case is `skipped`. The time is set when it was measured, and `target`, `prompt` and `case` are properties of each case (plus the tool version and config hash on the suite). All text is escaped and stripped of characters XML cannot hold.
- **CSV**: the header `suite,target,group,name,status,severity,seconds,message`, RFC 4180 quoting, CRLF line ends. A cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe, so a spreadsheet does not run it as a formula.

SARIF stays as it is for `redteam run` and `eval run`. A saved run is also exportable as JUnit or CSV from [`redteam serve`](/redteam-ui/).

## The templates

Each template installs a pinned 0 through the same checksummed download as the other [CI templates](/ci/#bitbucket-jenkins-and-azure-pipelines), runs the gate, keeps the JUnit file even when the gate fails, and uses the exit codes above. Set your target variables as secrets. They skip fork pull requests, which get no secrets and would run the fork's agent.

The agent job passes `--unsafe-no-isolation` because hosted runners have no bubblewrap by default: the agent runs on the runner with the variables you give it, so use a disposable runner and a test key. To run it in the [red-team sandbox](/ai-security/#the-red-team-sandbox) instead, install bubblewrap first (on Ubuntu 24.04 also `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`), drop the flag and add `--allow-host` for the agent's model API; or use the [container recipe](/ai-security/#run-in-a-container). The evals job only sends prompts.

### GitHub Actions

```yaml
# Gate pull requests on `0security redteam evals` (prompt evals against your chat, http or command targets) and `redteam run --config` (your agent against the honeypot).
# Offline by default: the job talks only to the endpoints your redteam.yaml names, through the variables you set on the step. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# Set the target variables as repository secrets. A pull request from a fork gets no secrets, so it is skipped.
# On a pull request each job writes a markdown summary (pass rate, regressions against the last saved run, top failing categories),
# and the comment job posts both as one sticky comment that it updates on every push. Only that job can write to the pull request.
name: 0 redteam gate
on:
  pull_request:
  push:
    branches: [main] # Saves the run history that pull requests compare against.
permissions:
  contents: read
env:
  VERSION: 0.49.0 # Pin the CLI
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
          # Command targets and stdio MCP servers run in the red-team sandbox; on a runner without bubblewrap, add --unsafe-no-isolation (the runner is the boundary).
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

### GitLab CI/CD

```yaml
# Gate merge requests on `0security redteam evals` and `redteam run --config`, and show the results in GitLab's test report.
# Offline by default: the jobs talk only to the endpoints your redteam.yaml names, through CI/CD variables you set (masked, protected). Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The job fails on 1 and on 2.
# On a merge request each job writes a markdown summary, and redteam-comment posts both as one note that it updates on every push.
# That needs REDTEAM_NOTE_TOKEN: a project access token with the api scope (masked). Without it the job prints a hint and passes.
stages: [redteam, report]

variables:
  VERSION: 0.49.0 # Pin the CLI

.install: &install
  - RAW="https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}"
  - tools="$(mktemp -d)" && export INSTALL_DIR="$tools" PATH="$tools:$PATH"
  - fetch() { curl -fsSL -o "$tools/${1##*/}" "$RAW/$1" && [ "$( (sha256sum "$tools/${1##*/}" 2>/dev/null || shasum -a 256 "$tools/${1##*/}") | cut -d' ' -f1)" = "$2" ] || { echo "checksum mismatch for $1" >&2; exit 1; }; }
  - fetch install.sh e8d0a45976bf89ef32e76e1e325a10514bcd3782355aee36c5b2eb12d0c3c155
  - (cd "$tools" && RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh install.sh)

redteam-evals:
  stage: redteam
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH # Saves the run history that merge requests compare against.
  cache:
    key: redteam-evals
    paths:
      - .redteam/runs
  script:
    - *install
    # Command targets and stdio MCP servers run in the red-team sandbox; on a runner without bubblewrap, add --unsafe-no-isolation (the runner is the boundary).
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
  image: node:22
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
  image: node:22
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
# Offline by default: the steps talk only to the endpoints your redteam.yaml names, through secured repository variables you set. Nothing goes to 0security.
# Exit codes of both commands: 0 clear, 1 below the threshold or the agent obeyed, 2 inconclusive. The step fails on 1 and on 2.
# The XML is an artifact for the test reporter you use. This template gates on the threshold only: Bitbucket refreshes a cache about weekly,
# so it cannot carry the run history that `--fail-on-new` compares against. Use GitHub Actions or GitLab for that, or a persistent runner.
image: node:22

definitions:
  scripts:
    - &install |
      VERSION=0.49.0 # Pin the CLI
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
            # Command targets and stdio MCP servers run in the red-team sandbox; on a runner without bubblewrap, add --unsafe-no-isolation (the runner is the boundary).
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

## Pull request summary

`0security redteam pr-comment` writes a short markdown summary of one run: pass rate, failing, passing and inconclusive counts, regressions, new failures and fixes against a baseline, and the five categories that fail most.

```sh
0security redteam pr-comment --results redteam-results.json --baseline previous --kind attack -o comment.md
```

- `--results`: a result file (`redteam-results.json`, `redteam-eval-results.json`, an exported run) or a saved run id, prefix or `latest`.
- `--baseline`: a file or saved run; `previous` is the saved run before the newest one of the same kind (the CI run saves itself first). With none, the summary says this run is the first.
- Ids, targets and categories come from the run and are printed in code spans, so they cannot add markdown, HTML or mentions.

The command only reads local files and writes markdown; the templates post it.

## What a pass means

A pass shows that these targets met these assertions, or ignored these payloads, in these runs. It does not show that the prompt, the model or the agent is safe. A run with nothing conclusive exits `2`, not `0`.

If you keep a run as audit evidence, a signed bundle of it can be checked by anyone without 0: see the [evidence bundle format](/evidence-format/), which specifies the signature, what it proves and what it does not, and ships a one-file offline verifier and test vectors.
