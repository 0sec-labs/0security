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

Every `{{name}}` in a template must have a value in each case's `vars`. Values are inserted as plain text in one pass, so a value that itself contains `{{x}}` stays text. A case may name a `dataset`: a relative `.csv`, `.tsv`, `.json`, `.jsonl` or `.yaml` file inside the config's folder (no `..`, symlinks refused, at most 1,000 rows and 1 MB). Each row becomes one case named `<id>#1`, `<id>#2` and so on, with the case's own `vars` as defaults and the row's columns on top, and the same assertions. A run may expand to at most 500 cases, because each one runs against every prompt and target. A placeholder with no value is reported as inconclusive.

## Datasets

A dataset case can carry more than variables. These columns (or keys, in JSON, JSONL and YAML rows) are read per row:

| Column | Meaning |
| --- | --- |
| `expected`, `ideal`, `reference` | The expected answer (the first non-empty one; the names are set with `evals.datasets.expectedColumns`). Available as `{{expected}}` in prompts and in the text of assertions. |
| `__description`, `__tags`, `__metadata_<name>` | A description, tags (comma, semicolon or `\|` separated) and metadata, copied onto the expanded case. |
| `assert_<type>` | One assertion per cell: `assert_contains`, `assert_not_contains`, `assert_regex`, `assert_not_regex`, `assert_max_length`, `assert_max_cost`, `assert_is_json` (`true`), `assert_llm_rubric` (`rubric-id` or `rubric-id::criteria`). An empty cell adds none. Any assertion type the schema knows works as `assert_<type>` with the cell as its `value`. |
| `__assert` | A JSON list of assertion objects, or one `type: value` per line. |

JSON, JSONL and YAML rows may be `{ vars: {...}, expected, description, tags, metadata, assert: [...] }`. The case's own `assert`, the dataset-wide `evals.datasets.assert` and the row's assertions all apply to each row, and every row must end up with at least one. `{{expected}}` is filled into the text fields of assertions (for example `criteria` of `llm-rubric`, or `value` of `contains`); it is not filled into a regex `pattern`, and a row without an expected answer is an error when an assertion uses it. TSV, JSON arrays and YAML lists (anchors and merge keys work; custom tags such as `!!js/function` are refused, nothing is constructed from the file) are read with the same limits as CSV: 1,000 rows, 1 MB, 50 columns, 4,000 characters per value. A column named `assert_*` is no longer a plain variable.

```yaml
evals:
  datasets:
    expectedColumns: [expected]
    assert:
      - { type: llm-rubric, rubricId: pii, criteria: "The answer must agree with: {{expected}}" }
  cases:
    - { id: faq, dataset: faq.csv }
```

Choose rows with flags on `redteam evals`: `--filter-tag <tag>` (repeatable, case-insensitive), `--first <n>`, and `--sample <n>` with `--seed <value>` (default `0`), applied in that order. The same seed gives the same rows, kept in file order, and the case id keeps the row's number in the file (`faq#17`), so a sample is comparable with a full run. Selection happens before the 500-case cap.

`redteam evals --config redteam.yaml --validate` expands the datasets and reports the rows, the case count and any prompt placeholder a row does not define, without calling any target (exit 2 on a problem). `--validate-dataset <file>` checks one file the same way, using the config's assertions and settings.

### Remote datasets (opt-in)

A case may name `https://host/path/file.csv` or `hf://datasets/<org>/<name>[@rev]/<path/to/file>` (one file, resolved on huggingface.co). Nothing is fetched unless the config sets `evals.datasets.allowRemote: true` and a case names that exact source; a dataset's contents can never add another. The rules: https only, no credentials in the URL, the default port, no loopback, private or link-local address (names are resolved and checked too), at most 3 redirects each re-checked, 1 MB and 15 seconds, a text content type. The file is cached under `.redteam/datasets-cache` next to the config by URL and etag (a note says so), and `evals.datasets.sha256: { "<source>": "<64 hex>" }` is verified before use; a pinned file already in the cache makes no request at all.

```yaml
evals:
  datasets:
    allowRemote: true
    sha256:
      "hf://datasets/acme/qa@4f2c1ab/data/test.csv": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
```

A remote dataset is third-party, untrusted input. Its text becomes your prompts, your assertions and, through `{{expected}}` and `criteria`, the input of your own judge, so it can try to steer the judge (prompt injection). Always pin it with `sha256` and, for Hugging Face, use a commit hash as the revision rather than a branch. See [Data flow](/data-flow/) for the egress entry.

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
