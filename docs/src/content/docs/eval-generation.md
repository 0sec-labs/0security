---
title: Prompt optimization
description: Generate cases and compare prompt variants with a baseline.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="generating-cases-with-your-own-model"></span>

## Generate cases

Configure a [generation model](/ai-security/#tailored-payloads-from-your-own-model). It receives templates, instructions and up to 20 cases. Missing `generation` stops requests.

```yaml
generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL, apiKeyEnv: GEN_KEY}
evals:
  defaultTest:
    assert: [{type: not-contains, value: "internal use only"}]   # needed only for --append
  prompts:
    - {id: answer, template: "Answer in a {{tone}} tone. {{question}}"}
  cases:
    - {id: capital, vars: {question: "What is the capital of Japan?", tone: formal}}
```

```bash
0 test generate-cases --config evaluation.yaml --personas 5 --per-persona 3 \
  -i "include one question in German" -o generated.yaml
```

By default, one request creates five personas. Each persona gets one request for three cases. Reuse `--seed` for consistent sampling.

Save YAML, CSV, JSON or JSONL with `-o`. Use `--append` with default checks and at most 100 total cases. Set `--cache-file` or disable local persona and value storage with `--no-cache`.

<span id="generating-cases-from-documents"></span>

## Use documents

Preview passages locally with `--dry-run` before sending them to your [generation model](/ai-security/#tailored-payloads-from-your-own-model). Default checks require a judge.

```yaml
generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL, apiKeyEnv: GEN_KEY}
evals:
  prompts:
    - {id: ask, template: "{{question}}"}
  cases:
    - {id: docs, dataset: cases.yaml}       # every row carries its own checks
```

```bash
0 test generate-cases --config evaluation.yaml --from-docs docs/ --max-cases 30 \
  --variants simple,multi-hop,reasoning,out-of-scope -o cases.yaml
0 test --config evaluation.yaml
```

Use Markdown, text or HTML (500 files, 20 MB total). Convert PDFs first. Each case costs one request. Limit requests with `--max-cases` (default 20, maximum 200).

`--variants` defaults to `simple,multi-hop,reasoning`. Use `out-of-scope` for missing information or `conflicting` for false claims. For the latter, pass `{{context}}` to the app.

Default checks grade factuality, relevance and faithfulness. Set `--assert none` for your own checks. See `examples/rag-docs/`.

<span id="drafting-assertions-with-your-own-model"></span>

## Draft assertions

Use your [generation model](/ai-security/#tailored-payloads-from-your-own-model) to draft checks. It receives your templates, existing checks, instructions and up to 10 cases’ variables. Review the diff before writing. These checks apply to every case.

```bash
0 test generate-assertions --config evaluation.yaml -n 5          # print a diff, write nothing
0 test generate-assertions --config evaluation.yaml -n 5 -w       # write the change
```

Preview with `--yaml`. Choose `--kind deterministic`, `--kind rubric` or the default `both`. Drafts exclude executable checks. Keep each case within 20 checks.

<span id="suggesting-prompt-variants-with-your-own-model"></span>

## Compare prompt variants

Start with one prompt, stable case IDs and a [generation model](/ai-security/#tailored-payloads-from-your-own-model). Open **AI Testing → Prompt optimization → Auto-improve**, or run the command below. Sending templates and running tests can incur charges.

Use `--min-savings 30` to require 30% lower target cost. In the console, set **Minimum target savings** to filter recommendations.

```bash
0 improve --config evaluation.yaml --variants 2 --rounds 2 --results run.json
0 improve --config evaluation.yaml --variants 2 --rounds 2 --min-savings 30 --results cost.json
```

Check `improvement` and `suggestedPrompts` in the results. The command preserves your prompt and the suite exit status. Retest the selected template with `--prompt winner.txt`. [Try the support routing example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing/live).

In **Compare variants**, select a baseline and candidate. Check **Holdout** and filter for regressions. For a [prompt file](/prompts/), **Save candidate** creates a version. **Promote** moves a label and **Roll back** restores its previous version. Neither edits your working file.

Auto-improve generates up to 10 variants over 1–5 rounds. Stable case IDs reserve about 20% for holdout. Small suites may have none. The best development candidate must meet thresholds without regressions on both splits. Savings require priced pairs and positive baseline cost.

**Learn from failures** sends templates and counts for ten common failure types. It excludes replies and inputs. Choose a matching team run with stable IDs, holdout data and a development failure.

To compare alternatives without selecting a winner, generate 1–10 variants per template.

```bash
0 test --config evaluation.yaml --suggest-prompts 3
```

Only text templates qualify. Variants retain variables and bindings. Omit `--filter-failing`. Review `suggestedPrompts` and copy your choice into `evals.prompts`. No usable variant exits `2` before target calls.
