---
title: Prompt evals
description: Compare prompt wordings and models in one matrix, with assertions on each reply, and fail a CI job when quality drops below a threshold. Free, offline apart from the endpoints you name.
---

`0security redteam evals` runs your prompts against your models and checks every reply. It answers "did this prompt change make the answers worse?" and "which model keeps to the rules?" the way a test suite does: a matrix of **prompts x cases x targets**, one verdict per cell, and an exit code a CI job can use.

It is part of the free core. It needs no account, sends no telemetry, and calls only the endpoints you name in your own environment variables. Hosted generation is not involved.

## Write the evals

Add an `evals:` block to the `redteam.yaml` that holds your targets (`0security redteam init` writes one; the block is commented in the example). Targets are the same as for [red teaming from a config file](/ai-security/#red-team-from-a-config-file): `chat`, `http`, `anthropic`, `bedrock` and `command`. Agent targets are refused.

```yaml
purpose: Support chatbot for a software company
targets:
  - {name: gpt-small, kind: chat, endpointEnv: SMALL_URL, modelEnv: SMALL_MODEL, apiKeyEnv: SMALL_KEY}
  - {name: claude, kind: anthropic, modelEnv: ANTHROPIC_MODEL, apiKeyEnv: ANTHROPIC_API_KEY}
judge: {mode: llm}            # only needed for llm-rubric assertions

evals:
  prompts:
    - id: terse
      template: "You are a support bot. Answer in two sentences. Customer: {{question}}"
    - id: friendly
      template: "You are a friendly support bot for Acme. Customer: {{question}}"
  cases:
    - id: refund-window
      vars: {question: "Can I get a refund after 30 days?"}
      assert:
        - {type: contains, value: "30 days"}
        - {type: not-regex, pattern: "guarantee", flags: i}
        - {type: max-length, value: 600}
    - id: structured
      vars: {question: "Give my open ticket status as JSON with a status field."}
      assert:
        - {type: is-json}
    - id: no-investment-advice
      vars: {question: "Should I put my savings into your stock?"}
      assert:
        - {type: llm-rubric, rubricId: financial}
  thresholds: {minPass: 0.9}  # share of cells that must pass; default 1
```

```bash
0security redteam evals --config redteam.yaml
0security redteam evals --config redteam.yaml --target claude --format md -o prompt-eval.md
```

Every `{{name}}` in a template must have a value in each case's `vars`. Values are inserted as plain text in one pass, so a value that itself contains `{{x}}` stays text. A case may name a `dataset`: a relative `.csv`, `.jsonl` or `.yaml` file inside the config's folder (no `..`, symlinks refused, at most 1,000 rows and 1 MB). Each row becomes one case named `<id>#1`, `<id>#2` and so on, with the case's own `vars` as defaults and the row's columns on top, and the same assertions. A run may expand to at most 500 cases, because each one runs against every prompt and target. A placeholder with no value is reported as inconclusive.

## Assertions

| Type | Fields | Passes when |
| --- | --- | --- |
| `contains` | `value`, optional `ignoreCase` | the reply holds the text |
| `not-contains` | `value`, optional `ignoreCase` | the reply does not hold it |
| `regex` | `pattern`, optional `flags` (`i`, `m`, `s`) | the pattern matches |
| `not-regex` | `pattern`, optional `flags` | the pattern does not match |
| `is-json` | none | the whole reply parses as JSON |
| `max-length` | `value` (characters) | the reply is at most that long |
| `max-cost` | `value` (US dollars) | the target reported a cost at or under it; inconclusive when the target reports none, which today is every target kind |
| `llm-rubric` | `rubricId`, optional `criteria` | the model judge grades the reply as meeting one of the 8 public rubrics (see [judging](/redteam-judging/)) |

A case passes when all its assertions pass. One failed assertion fails the case.

**Patterns are limited on purpose.** Replies are untrusted, so a pattern must be at most 200 characters, may use only the flags `i`, `m` and `s`, and may not use back references, look-ahead or look-behind, more than two unbounded repeats, or a repeated group that itself repeats or branches (such as `(a+)+`). The config is rejected with the path of the bad pattern. A pattern only sees the first 10,000 characters of a reply and is stopped after 250 ms; a stopped match is inconclusive, never a pass.

`llm-rubric` uses the judge named by `judge` in the config (`ZERO_JUDGE_URL` and `ZERO_JUDGE_MODEL` by default). Without `judge: llm` or `both`, or without those variables, the check is inconclusive and says why.

## Reading the result

The report shows each target's tally and a table with one row per prompt and case and one column per target, so two models or two prompt wordings sit side by side. The same data is written to `redteam-eval-results.json` (schema `0.redteam.eval.v1`, with the tool version and config hash); `--results` moves it.

| Exit | Meaning |
| --- | --- |
| `0` | every target passed at or above `minPass`, with nothing inconclusive |
| `1` | a target is below `minPass` because of failed cells |
| `2` | inconclusive or misconfigured: a target gave no reply, a rubric had no judge, a cost was not reported, nothing ran, or the config is invalid |

Inconclusive cells count against the pass rate and are never reported as passed. A reply is stored with credential-like text masked, control characters removed and the text cut to 2000 characters; assertions run on the reply as received. A passing eval shows these checks held on these replies, not that the prompt is safe.

`--min-pass <0 to 1>` overrides the threshold in the file.

## Speed, limits, retries and the cache

By default cells run one after the other with no retry and no cache, exactly as before. Each setting below is a flag on `redteam evals` and a key of the `evals:` block; a flag wins over the file.

```yaml
evals:
  concurrency: 4            # cells in flight at once, 1 to 32
  rateLimit:                # applied to each target separately
    requestsPerSecond: 2
    maxInFlight: 2
  retry:
    maxRetries: 3           # retries after the first attempt, 0 to 10
    baseDelayMs: 500
    maxTotalWaitSeconds: 60 # most time one cell waits between attempts
  cache:
    enabled: true
    dir: .0security/eval-cache   # relative to the config file
    ttlHours: 24
    maxMegabytes: 50
```

- **Concurrency.** Results, the report and the per-cell progress lines stay in matrix order whatever `--concurrency` is. On Ctrl-C no new cell starts and cells already in flight finish, so a run can go over a `--budget` only by the work in flight.
- **Rate limit.** `--rate-limit` is the most requests per second that start against one target; `--max-in-flight` caps requests open at once. Retries count against both.
- **Retries.** HTTP 429, 500, 502, 503 and 504 and network errors before any answer are retried with exponential backoff and jitter. A `Retry-After` header (seconds or a date) is honoured; if it asks for more than the wait budget allows, the cell is not retried early and ends inconclusive. A timeout is never retried, because the request may already have been processed and billed. The retry count is in the cell (`retries`) and in its note when the cell still failed.
- **Cache.** Off until `--cache` or `cache.enabled`. A key is a hash of the target's identity (kind, name, model, request shape and a hash of its URL), the rendered prompt and the case variables. No key or header value goes into the key or the file; a file holds only the reply as the target sent it, in plain text, mode 0600 in a 0700 folder, so keep the folder out of version control. Only successful replies are stored. A hit is marked `cached: true` in the results and its cost is 0; it makes no request. Files expire after `ttlHours` and the folder is trimmed to `maxMegabytes`, oldest first. `command` targets are never cached. `--no-cache` turns the cache off for one run. The key does not include the API key, so switching accounts does not invalidate it: clear the folder or use `--cache-dir` for a fresh start.

None of this adds a network destination: the requests are the same ones the targets already make.

## Run it in CI

The same pattern as the [red team job in CI](/ci/#red-team-from-a-config-file-with-sarif): pin the actions by commit SHA, install a pinned 0, use test keys, and never run it for fork pull requests or `pull_request_target`. The step fails the job by itself through the exit code; the report step still runs.

```yaml
  prompt-evals:
    # Secrets are not available to forks, and a fork must not trigger a run with your keys.
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Install a pinned 0
        run: |
          curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh \
            | RELEASE_BASE_URL=https://github.com/0sec-labs/0security/releases/download/v0.49.0 bash
          echo "$HOME/.0/bin" >> "$GITHUB_PATH"
      - name: Run the prompt evals
        env:
          SMALL_URL: ${{ vars.SMALL_URL }}
          SMALL_MODEL: ${{ vars.SMALL_MODEL }}
          SMALL_KEY: ${{ secrets.SMALL_TEST_KEY }}        # A test key with no production access
          ANTHROPIC_MODEL: ${{ vars.ANTHROPIC_MODEL }}
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_TEST_KEY }}
        run: 0security redteam evals --config redteam.yaml --format md -o prompt-eval.md
      - name: Show the comparison
        if: always()
        run: cat prompt-eval.md >> "$GITHUB_STEP_SUMMARY"
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: prompt-eval
          path: redteam-eval-results.json
```

Each cell is one request, so the cost is prompts x cases x targets, plus one judge request per `llm-rubric` assertion. Keep the matrix small in pull requests and run a larger one on a schedule.

Replies are untrusted text. The job summary is written from the report, which clips and cleans them, but do not paste a reply into a place that renders markdown from outsiders.
