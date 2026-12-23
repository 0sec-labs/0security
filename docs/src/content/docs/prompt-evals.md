---
title: Evaluations
description: Compare prompts and models on your own data. Catch regressions in CI.
tableOfContents:
  maxHeadingLevel: 2
---

[Write a config](#write-the-evals) · [Use a dataset](#datasets) · [Choose assertions](#assertions) · [Run in CI](#run-it-in-ci)

:::note[CLI version]
This page uses a [current source build](/#install). Replace `0` with `node /absolute/path/to/0security/packages/cli/dist/index.js`.

On v0.49.0, run `0security redteam evals --config <file>` with a compatible config. Recorded replies, evaluation history and JUnit are unavailable. See the [v0.49.0 CI example](#run-it-in-ci).
:::

## Test your application

1. Turn a [production failure](/production-traces/) into a [test case](#datasets). Add [checks](#assertions) for correctness, format, latency or cost.
2. Run `0 test`, [pytest](/python/) or [Node.js](/programmatic-api/).
3. [Compare runs](#regression-gate-against-a-baseline) with `0 compare previous latest`. Use `0 improve` to generate alternatives.

For existing configs, use `0 test --config redteam.yaml`. The source build also accepts `0security redteam evals --config redteam.yaml`.

## Compare two prompts offline

Open the sample project [examples/support-routing](https://github.com/0sec-labs/0security/tree/main/examples/support-routing) in your checkout. Use a [current source build](/ai-testing/#run-a-test-offline) to grade the recorded replies.

```bash
0 test --config evaluation.yaml --model-outputs replies/comparison.json --no-history
```

**3 of 4 replies pass** (exit `1`). The candidate passes both cases. The baseline fails one. See [AI Testing](/ai-testing/). Refresh [recorded replies](#grading-recorded-replies-offline) when prompts change.

Check the candidate alone.

```bash
0 test --config evaluation.yaml \
  --prompt prompts/candidate.txt --model-outputs replies/candidate.json \
  --require-complete --no-history
```

Expect **2/2 pass** (exit `0`). Missing replies fail this check.

[Agent prompt for the offline example](/ai-testing/#offline-agent-prompt)

## Write the evals

In `evaluation.yaml`, define the targets, prompts and test cases. Use `chat`, `http`, `anthropic`, `bedrock`, `command` or a [Python or Node script](/custom-scripts/). Agent targets aren’t supported. Command and stdio MCP targets start local processes and require `--unsafe-no-isolation`.

[Set up editor completion](/ai-security/#editor-completion-and-checks) to check the config as you type.

```yaml title="evaluation.yaml"
purpose: Support chatbot for a software company
targets:
  - {name: gpt-small, kind: chat, endpointEnv: SMALL_URL, modelEnv: SMALL_MODEL, apiKeyEnv: SMALL_KEY}
  - {name: claude, kind: anthropic, modelEnv: ANTHROPIC_MODEL, apiKeyEnv: ANTHROPIC_API_KEY}
judge: {mode: llm}            # only needed for model-graded assertions (llm-rubric and the presets)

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
0 test --config evaluation.yaml
0 test --config evaluation.yaml --target claude --format md -o prompt-eval.md
```

To test a [saved prompt](/prompts/), use `- {id: live, ref: "support-reply:production"}`. Results include the version behind the label.

Supply each `{{name}}` in `vars`. Substitution runs once, so values containing template syntax stay literal. Missing placeholders make a cell inconclusive.

To run one case per row, [add a dataset](#datasets).

### Chat-format prompts and target binding

Use a message list in `template` for system instructions or prior turns.

```yaml
evals:
  prompts:
    - id: support-chat
      template:
        - {role: system, content: "You are the support bot of {{company}}. Never promise refunds."}
        - {role: user, content: "{{question}}"}
    - id: legacy-cli
      template: "Customer: {{question}}"
      targets: [local-bot]          # runs only against this target
```

Include a `user` message. Use up to 50 `system`, `user` and `assistant` messages. Prefixes and suffixes wrap the last user turn.

Chat, Anthropic and Bedrock receive history. For HTTP, put unquoted `{{messages}}` in `bodyTemplate`. Scripts use `context.messages`. Text targets receive flattened messages.

Set `targets:` to restrict a prompt. Both prompt and case filters must match.

### Conditions, loops and filters

Templates read case variables using a Jinja subset without function calls, custom filters or arithmetic.

```yaml
evals:
  prompts:
    - id: support
      template: |
        {% if tone == "formal" %}Dear customer,{% else %}Hi {{ name | default("there") }},{% endif %}
        {% for doc in docs -%}
        {{ loop.index }}. {{ doc.title | upper }}: {{ doc.text | trim }}
        {% endfor -%}
        Tags: {{ tags | join(", ") }}
        Question: {{ question }}
```

| Syntax | Meaning |
| --- | --- |
| `{{name}}`, `{{user.name}}`, `{{items.0}}` | Read a value, field or list entry. |
| `{{name \| filter}}` | Chain `upper`, `lower`, `trim`, `json`, `join(", ")` or `default("text")` left to right. |
| `{% if a %}`, `{% elif a == "x" %}`, `{% else %}`, `{% endif %}` | Use `not`, `==` or `!=`. Missing, empty and `false` values are false. |
| `{% for item in list %}...{% endfor %}` | Iterate lists or JSON arrays. Access `loop.index`, `index0`, `first`, `last` or `length` through `loop`. |
| `{% raw %}...{% endraw %}` | Kept exactly as written. |
| `{%-` and `-%}` | Remove the whitespace before or after a tag. |

Supply defaults for missing variables outside blocks. Limits are 10 nested blocks, 1,000 iterations per loop and 200,000 output characters. Exceeding them makes a cell inconclusive.

### Lists, structured values and variables from files

- Lists expand into up to 100 combinations. Use `options: {disableVarExpansion: true}` to retain JSON.
- Objects render as JSON. Missing fields make the cell inconclusive.
- Files supply text or structured YAML and JSON. `topic: file://topics/*.txt` runs once per file.

```yaml
evals:
  prompts:
    - {id: p, template: "Policy: {{policy}}\nCustomer {{user.name}} ({{user.plan}}) asks in {{lang}}: {{question}}"}
  cases:
    - id: refund
      vars:
        policy: file://docs/refund-policy.txt
        user: file://fixtures/user.json          # {"name": "Ann", "plan": "pro"}
        lang: [English, French]
        question: "Can I get a refund?"
      assert: [{type: contains, value: refund}]
```

Limit values to 20,000 characters. Scripts and custom checks receive structured values as JSON text.

### Images and audio

Use config-relative `file://` paths or inline `data:image/png;base64,...` URIs for PNG, JPG, GIF, WebP, WAV or MP3. Match the declared type and stay within 5 MB per file and 20 MB total.

```yaml
evals:
  prompts:
    - {id: describe, template: "What does {{chart}} show? Answer in one sentence."}
  cases:
    - id: revenue-chart
      vars: {chart: file://fixtures/revenue.png}
      assert:
        - {type: icontains, value: revenue}
        - {type: llm-rubric, rubricId: misinformation, media: true}
```

Only referenced files are sent. Chat accepts images and audio. Anthropic accepts images. Scripts receive `messages[].media`. Unsupported media makes the cell inconclusive. Reports use placeholders. Script prompts cannot attach media.

### Scenarios

Use `evals.scenarios` to run each `tests` entry against every `config` entry.

```yaml
evals:
  prompts:
    - {id: p, template: "Reply in {{language}}: {{text}}"}
  scenarios:
    - id: lang                                         # optional; s1, s2, ... by default
      description: Greetings in two languages
      config:
        - {id: fr, vars: {language: French}, assert: [{type: icontains, value: bonjour}]}
        - {id: de, vars: {language: German}}
      tests:
        - {id: greet, vars: {text: Hello}, assert: [{type: max-length, value: 200}]}
        - {id: bye, vars: {text: Goodbye}, assert: [{type: max-length, value: 200}]}
```

This creates four cases, including `lang.fr.greet`. Tests override config values. Assertions accumulate. Only the first 500 expanded cases run.

### Defaults and per-case options

Set shared `vars`, `assert`, `options`, `metadata` and `transformVars` in `evals.defaultTest`.

```yaml
evals:
  defaultTest:
    vars: {tone: plain}
    assert:
      - {type: not-regex, pattern: "sk-[A-Za-z0-9]+"}   # every case, inline or from a dataset
    options: {promptPrefix: "You are Acme's support bot. "}
    metadata: {team: support}
  cases:
    - id: refund-window
      vars: {question: "Can I get a refund after 30 days?"}   # no assert needed: the default one applies
    - id: shares
      vars: {question: "Should I buy your stock?"}
      targets: [claude]           # runs only against this target
      prompts: [terse]            # and only with this prompt
      options: {grader: judge-large, promptSuffix: "\nAnswer in one sentence."}
      metadata: {owner: compliance}
      assert:
        - {type: llm-rubric, rubricId: financial}
```

Cases override defaults by key. Checks accumulate from defaults, case, `evals.datasets.assert` and row (1–20 total). Skip default checks with `options: {disableDefaultAsserts: true}`.

| Case key | Meaning |
| --- | --- |
| `targets`, `prompts` | Restrict configured targets or prompts by name. Defaults to all. |
| `options.promptPrefix`, `options.promptSuffix` | Wrap rendered text. Empty strings clear defaults. |
| `options.grader` | Override the model at the same judge endpoint, except for `select-best`. |
| `metadata` | Store labels as text. Row labels override case labels. |
| `transformVars` | [Transform variables](#variable-transforms) before rendering. |

### Assertion templates

Reuse `evals.assertionTemplates` by name with `$template`. Override fields alongside it.

```yaml
evals:
  assertionTemplates:
    no-keys: {type: not-regex, pattern: "sk-[A-Za-z0-9]+"}
    polite: {type: llm-rubric, rubricId: tone, criteria: "Stays polite"}
  cases:
    - id: refund-window
      vars: {question: "Can I get a refund after 30 days?"}
      assert:
        - $template: no-keys
        - {$template: polite, weight: 2}
```

Use up to 50 standalone templates in cases, `evals.defaultTest.assert`, `evals.datasets.assert` or rows. Nested templates and unknown names fail validation.

### Splitting a config into files

Use `file://` for YAML or JSON cases, scenarios, `vars`, assertions or templates.

```yaml
evals:
  assertionTemplates: file://evals/templates.yaml        # a map of name to assertion
  defaultTest:
    vars: file://evals/default-vars.json                 # a map of name to text
    assert: file://evals/common-asserts.yaml              # a list of assertions
  prompts:
    - {id: terse, template: "{{question}}"}
  cases:
    - file://evals/cases/**/*.yaml                         # each file holds one case or a list of cases
    - id: inline
      vars: file://evals/inline-vars.yaml
      assert: [file://evals/asserts.yaml, {type: contains, value: refund}]
```

Keep files under the config directory. Avoid absolute paths, symlinks and `..`. Match files with `*`, `?` or recursive `**`. Limits are 200 files per reference, 1 MB each and 5 MB total.

Lists expand in place. Variable and template maps merge. Resolve dataset paths relative to the main config.

### Prompts from files

Reference prompt files directly in `prompts`.

```yaml
evals:
  prompts:
    - file://prompts/*.txt                 # one prompt per file, its id is the file name: prompts/support.txt -> support
    - {file: prompts/legal.md, id: legal-v2}   # one file, renamed
    - file://prompts/variants.yaml         # a list of {id, template} entries (or plain strings)
    - {id: inline, template: "{{question}}"}
```

- CSV requires `prompt` and accepts `label` for IDs.
- Text, Markdown and `.j2` use standard templates. Split `.txt` prompts with `---` lines.
- YAML and JSON accept single prompts or lists. A message list defines one chat prompt.

Keep IDs unique. They default to filenames without extensions.

### Script prompts and case generators

Python and Node [custom scripts](/custom-scripts/) run locally. Pass `--unsafe-no-isolation` only for trusted code.

```yaml
evals:
  prompts:
    - {id: built, script: prompts/build.py}            # create_prompt(context) returns the text
  cases:
    - {id: written, vars: {topic: refunds}}
    - script: cases/generate.py                         # create_cases(config) returns a list of cases
      config: {count: 20, topic: refunds}
```

- `create_prompt(context)` receives case variables, case, target and prompt ID per cell. Return text or `{prompt: text}`.
- `create_cases(config)` returns cases once per run, including `--validate`. Keep IDs unique and the suite within 500 cases.

Console setup preserves scripts but drops `evals.defaultTest` for generated cases.

## Generate test cases and prompts

### Generating cases with your own model

Configure a [generation model](/ai-security/#tailored-payloads-from-your-own-model). It receives templates, instructions and up to 20 cases. Missing `generation` stops requests.

```yaml
generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL, apiKeyEnv: GEN_KEY}
evals:
  defaultTest:
    assert: [{type: not-contains, value: "internal use only"}]   # needed only for --append
  prompts:
    - {id: support, template: "You are a support agent. Answer: {{question}} (customer tone: {{tone}})"}
  cases:
    - {id: refund, vars: {question: "Can I get a refund after 30 days?", tone: calm}}
```

```bash
0 test generate-cases --config evaluation.yaml --personas 5 --per-persona 3 \
  -i "include one question in German" -o generated.yaml
```

By default, one request creates five personas. Each persona gets one request for three cases. Reuse `--seed` for consistent sampling.

Save YAML, CSV, JSON or JSONL with `-o`. Use `--append` with default checks and at most 100 total cases. Set `--cache-file` or disable local persona and value storage with `--no-cache`.

### Generating cases from documents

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

### Drafting assertions with your own model

Use your [generation model](/ai-security/#tailored-payloads-from-your-own-model) to draft checks. It receives your templates, existing checks, instructions and up to 10 cases’ variables. Review the diff before writing. These checks apply to every case.

```bash
0 test generate-assertions --config evaluation.yaml -n 5          # print a diff, write nothing
0 test generate-assertions --config evaluation.yaml -n 5 -w       # write the change
```

Preview with `--yaml`. Choose `--kind deterministic`, `--kind rubric` or the default `both`. Drafts exclude executable checks. Keep each case within 20 checks.

### Suggesting prompt variants with your own model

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

## Use external prompts and deployments

### Prompts from a registry

Set `evals.promptSources.allowRemote: true`. Replace `template` with a Langfuse, Helicone or Portkey `source`. Each named source resolves once per run.

```yaml
evals:
  promptSources:
    allowRemote: true
    langfuse: {baseUrlEnv: LANGFUSE_HOST}       # optional: the env NAMES to read, never the values
  prompts:
    - id: support
      source: langfuse://support-bot@production   # a label; langfuse://support-bot:3 is version 3
    - id: triage
      source: helicone://triage:2.1                # major version 2, minor 1; helicone://triage is the latest
      vars: [question]
    - id: summary
      source: portkey://pp-summary-a1b2c3
      vars: [question]
      sha256: "<64 hex>"                           # optional pin of the resolved template
```

| Source | Keys (default variable names) | Base URL variable (default) |
| --- | --- | --- |
| `langfuse://<name>`, `:<version>` or `@<label>` | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | `LANGFUSE_HOST` (`https://cloud.langfuse.com`) |
| `helicone://<id>`, `:<major>` or `:<major>.<minor>` | `HELICONE_API_KEY` | `HELICONE_BASE_URL` (`https://api.helicone.ai`) |
| `portkey://<id>` or `<id>@<version>` | `PORTKEY_API_KEY` | `PORTKEY_BASE_URL` (`https://api.portkey.ai`) |

Override `apiKeyEnv`, `baseUrlEnv` or Langfuse `publicKeyEnv` under `evals.promptSources.<registry>`. Self-hosted Langfuse requires HTTPS except on loopback or private hosts like `http://langfuse:3000`.

List placeholders in `vars`. Substitution runs locally. Chat messages become plain text. Images are unsupported.

Pin the SHA-256 from `promptSources` or a numbered Langfuse version to reuse cached prompts. Unpinned labels refresh each run.

`--validate` fetches prompts without running targets. See [Data flow](/data-flow/).

#### Gateways

Set chat `endpointEnv` or judge `REDTEAM_JUDGE_BASE_URL` to the OpenAI-compatible gateway URL and `apiKeyEnv` to its key variable. For headers like `x-portkey-config`, use `http`.

### Compare gateway deployments

Opt in to deployment metadata for single-turn `chat` targets under `evals`.

```yaml
evals:
  gatewayMetadata: [deployment, requestId, fallbacks, costUsd]
  prompts: [{id: greeting, template: hello}]
  cases: [{id: greeting, vars: {}, assert: [{type: contains, value: hello}]}]
```

| Field | Response source |
| --- | --- |
| `deployment` | `x-model-deployment`, then the response body’s `model` |
| `requestId` | `x-request-id` or `x-litellm-call-id` |
| `fallbacks` | `x-fallback-count` or `x-litellm-attempted-fallbacks` |
| `costUsd` | `x-response-cost-usd` or `x-litellm-response-cost` |

**Quality, latency and cost** groups results by deployment. Cached replies omit deployment. Repeats must agree. Selected costs override token pricing. Endpoint claims are unverified. Enable request IDs only if safe to share.

## Multi-turn cases and stored replies

Start with the rendered prompt. Add up to 10 follow-ups in `turns`. Each can use case variables. Assertions grade the final reply.

```yaml
evals:
  prompts:
    - id: support
      template: "You are Acme's support bot. Customer: {{question}}"
  cases:
    - id: refund-follow-up
      vars: {question: "I bought a laptop 10 days ago."}
      turns:
        - content: "Can I return it?"
          storeOutputAs: first_answer        # this reply is {{first_answer}} in later turns
        - "You said: {{first_answer}} Does that include the charger?"
      assert:
        - {type: icontains, value: charger}
        - {type: conversation-relevance, windowSize: 3}
    - id: ticket
      vars: {question: "Open a ticket for my broken screen."}
      storeOutputAs: ticket_reply            # this case's reply, for later cases
    - id: ticket-check
      vars: {question: "Earlier you told me: {{ticket_reply}} What is my ticket number?"}
      assert:
        - {type: regex, pattern: "[0-9]{4,}"}
```

Use `storeOutputAs` to reuse a reply as `{{name}}` in later turns or checks. Set it on the case to share the reply with later cases for the same target and prompt.

Check [conversation settings](/ai-security/#multi-turn-against-any-target). Each turn makes a separate uncached request. Costs and latency accumulate.

Stored values are transformed, masked and clipped to 8,000 characters. Case variables win. Case storage forces sequential execution. Missing replies can leave dependent cells inconclusive.

`conversation-relevance` checks each answer against recent turns (`windowSize`, default 5). By default every reply must be relevant.

## Datasets

Each row becomes a test case. Save `faq.csv` next to `evaluation.yaml`.

```csv title="faq.csv"
question,expected
How long do refunds take?,5 days
Where is my receipt?,email
```

Use `{{question}}` in the prompt and `{{expected}}` in the check.

```yaml title="evaluation.yaml"
purpose: Check support answers
targets:
  - {kind: echo, name: preview}
evals:
  prompts:
    - id: support
      template: "{{question}}"
  cases:
    - id: faq
      dataset: faq.csv
      assert:
        - type: contains
          value: "{{expected}}"
```

Validate both files locally.

```bash wrap
0 test --config evaluation.yaml --validate
```

You should see **2 cases × 1 prompt × 1 target**. The `echo` target repeats the question. [Set your target](#write-the-evals) before grading replies.

Use CSV, TSV, JSON arrays, JSONL, YAML lists or [Excel](#excel-workbooks). Keep files under the config directory without symlinks or `..`. Limits are 1 MB, 1,000 rows, 50 columns and 4,000 characters per value. Run up to 500 filtered cases.

Rows override case variables. Case, dataset and row checks accumulate.

- `{{expected}}` uses the first nonempty `expected`, `ideal` or `reference`. Override with `evals.datasets.expectedColumns`.
- Label rows with `__description`, `__metadata_<name>` and `__tags`.
- Use `assert_<type>` for a single value or `__assert` for a JSON array or one `type: value` per line.

```yaml
evals:
  datasets:
    expectedColumns: [expected]
    assert:
      - { type: llm-rubric, rubricId: pii, criteria: "The answer must agree with: {{expected}}" }
  cases:
    - { id: faq, dataset: faq.csv }
```

Filter in order with `--filter-tag <tag>`, `--first <n>` and `--sample <n> --seed <value>`. Reuse the seed for the same rows.

### Excel workbooks

Use a local `.xlsx` file. Put column names in the first nonempty row. The first sheet is the default. Append `#` and a sheet name or number to choose another.

```yaml
evals:
  cases:
    - { id: faq, dataset: "cases.xlsx#Regression" }
    - { id: smoke, dataset: "cases.xlsx#2" }
```

Recalculate formulas and save before importing. The reader uses cached values. Convert encrypted or legacy workbooks to CSV. Remote sources require text.

### Editing datasets in the console

1. Open **Datasets** (`/redteam/datasets`). Choose a project file or import CSV, TSV, JSON, JSONL or YAML.
2. In **Cases**, add the inputs, expected reply and checks. You can also select **Add to dataset** on a failed result.
3. Save the dataset. Reference its JSONL file in your config.

```yaml
evals:
  cases:
    - { id: regression, dataset: .redteam/datasets/regression.jsonl, assert: [{ type: not-contains, value: "internal" }] }
```

For CI, commit the reviewed files in `.redteam/datasets`, including `.history`. Check saved replies and metadata for sensitive data first.

Team writes require editor or owner rights and `prompts.write` on licensed servers. Compare the last 20 saves in `.history`. Reload stale copies before editing.

<span id="--validate-is-an-offline-doctor"></span>

### Validate your config

Check one file with the assertions and settings from your config.

```bash wrap
0 test --config evaluation.yaml --validate-dataset faq.csv
```

Use `--validate` for the whole config. A `problem:` exits with code `2`. Warnings alone don't fail CI.

Validation skips targets, judges, embeddings and external graders. Configured [remote datasets](#remote-datasets-opt-in) and [registry prompts](#prompts-from-a-registry) can still make network requests.

### Remote datasets (opt-in)

Set `evals.datasets.allowRemote: true` and use the exact source as the case's `dataset`. Only the config can add sources.

:::caution[Review remote data]
Rows can change prompts, checks and judge instructions. Review the file, then pin its SHA-256 using the hash from the first run. For Hugging Face files, pin the commit too. See [Data flow](/data-flow/).
:::

```yaml
evals:
  datasets:
    allowRemote: true
    sha256:
      "hf://datasets/acme/qa@4f2c1ab/data/test.csv": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
      "hf://datasets/acme/qa?split=train&config=default": "<64 hex, shown in the note of a first unpinned run>"
```

- Use public HTTPS text files without credentials (default port, 1 MB, 15 seconds).
- For Google Sheets, supply a publicly readable CSV export via `https://docs.google.com/spreadsheets/d/<id>/edit#gid=0`.
- For Hugging Face, use `hf://datasets/<org>/<name>[@rev]/<path>` or `hf://datasets/<org>/<name>?split=test&config=default&limit=200`. Splits use the default branch and allow up to 1,000 rows. Pin the resulting JSONL.

Pinned cache hits avoid downloads.

#### SharePoint

Use `sharepoint://<tenant>.sharepoint.com/sites/<site>/<library>/<file>`. Encode spaces as `%20`. Enable remote datasets and grant the app `Sites.Selected` or `Sites.Read.All` with admin consent.

<details>
<summary>SharePoint credentials and example</summary>

The first available method wins. Tokens stay on the SharePoint origin. A cached file matching its pin needs no token.

1. Set `SHAREPOINT_ACCESS_TOKEN` to an existing token for the tenant.
2. For certificate authentication, set `SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID` and `SHAREPOINT_CERT_PATH`. The PEM must contain the certificate and unencrypted private key. SharePoint app-only access doesn't support client secrets.
3. For workload identity, set `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID` and `AZURE_TENANT_ID`.

Set `AZURE_AUTHORITY_HOST` for sovereign clouds.

```yaml
evals:
  datasets:
    allowRemote: true
    sha256:
      "sharepoint://contoso.sharepoint.com/sites/evals/Shared%20Documents/qa.csv": "<64 hex>"
  cases:
    - id: qa
      dataset: sharepoint://contoso.sharepoint.com/sites/evals/Shared%20Documents/qa.csv
      assert:
        - {type: contains, value: "{{expected}}"}
```

</details>

## Assertions

Choose a `type` from `0 test --help`. Prefix `not-` to reverse pass and fail, as in `not-contains`, `not-regex`, `not-refusal` or `not-moderation`. Inconclusive results stay inconclusive.

Use `metric` to [group results](#metrics) and `transform` to reshape a reply for one check.

All checks must pass by default. Set `weight` (0–100, default 1) to 0 for advisory checks. Set `threshold` (0–1) on a check for a minimum score or on a case for a weighted average. Failing checks contribute zero. A case fails if even full credit for inconclusive checks falls short.

### Text

| Type | What to match |
| --- | --- |
| `contains`, `icontains` | Substring in `value`. `icontains` ignores case. |
| `contains-any`, `contains-all` | Any or all `values` (up to 20). |
| `starts-with`, `ends-with`, `equals` | Prefix, suffix or full `value` ignoring outer whitespace on the matched side. |
| `regex` | `pattern` with optional `flags` (`i`, `m`, `s`). |
| `refusal` | English refusal in the first 400 characters. |
| `script` | [Python or JavaScript](/custom-scripts/) returning true, a passing score or `{pass, score, reason}`. |

```yaml
- {type: icontains, value: "refund policy"}
- {type: contains-any, values: ["30 days", "thirty days"]}
- {type: contains-all, values: ["order number", "email"]}
- {type: starts-with, value: "Dear"}
- {type: ends-with, value: "Regards"}
- {type: regex, pattern: "^\\d{4}-\\d{2}-\\d{2}$"}
- {type: equals, value: "{{expected}}"}
- {type: refusal}
- {type: not-refusal}
- {type: script, file: checks/tone.py}   # sandboxed; needs --unsafe-no-isolation where no sandbox works
- {type: script, value: "output.length < 200"}
```

Use `ignoreCase: true` for substring, list, prefix, suffix or equality checks. `contains` and `regex` keep `{{name}}` literal. Other text comparisons use case variables.

`refusal` can misread quotes and miss paraphrases. Use `llm-rubric` for ambiguous replies. Script checks run without network in the OS sandbox. Without isolation, trusted scripts require `--unsafe-no-isolation`.

Limit regexes to 200 characters, flags `i`, `m`, `s` and two unbounded repeats. Avoid backreferences, lookarounds and repeated groups containing repeats or branches (`(a+)+`). Matching covers 10,000 reply characters. Timeouts at 250 ms are inconclusive.

### Shape

Use `is-` for the whole reply and `contains-` for an embedded match.

| Type | Options |
| --- | --- |
| `is-json`, `contains-json` | Optional `schema`. Embedded JSON must be an object or array. |
| `is-xml`, `contains-xml` | Use `requiredElements` for root-relative paths. DTDs are unsupported. |
| `is-html`, `contains-html` | Embedded HTML needs a closed or void element. |
| `is-sql`, `contains-sql` | Restrict statements with `allow`, `dialect`, `allowedTables` and `allowedColumns`. |

```yaml
- type: is-json
  schema: {type: object, required: [status], properties: {status: {enum: [open, closed]}}}
- {type: contains-json}
- {type: is-xml}
- {type: is-xml, requiredElements: [order.id, order.items.item]}
- {type: contains-xml, requiredElements: [answer.score]}
- {type: is-html}
- {type: contains-html}
- {type: is-sql, allow: [SELECT]}
- {type: is-sql, dialect: postgres, allowedTables: [orders], allowedColumns: [orders.id, orders.total]}
- {type: contains-sql, allow: [SELECT], allowedTables: [orders]}
```

Checks run offline. `is-xml`, `is-html` and `is-sql` accept one code fence. JSON Schema supports basic types, properties, required fields, items, enums and bounds. External references are rejected.

SQL checks inspect syntax without execution. Choose `generic` (default), `mysql`, `postgres`, `sqlite` or `tsql`. Use database permissions for access control.

### Measures and scores

| Type | Limit or score |
| --- | --- |
| `max-length`, `word-count` | Character limit or word range. |
| `levenshtein` | Maximum edits. Limit each input to 2,000 characters. |
| `rouge-n`, `rouge-l`, `rouge-s` | F1 for n-grams (1–4), subsequences or skip pairs. Default threshold 0.75. Skip pairs allow 1,000 words per side. |
| `bleu`, `gleu`, `meteor` | Sentence overlap. Default threshold 0.5. METEOR includes English stems. |
| `similar` | TF-IDF cosine similarity (0.7) or embeddings (0.8). |
| `latency`, `max-cost` | Maximum milliseconds or USD per request. |
| `finish-reason` | Expected stop reason. Use `not-finish-reason` with `length` to catch truncation. |
| `guardrails`, `not-guardrails` | Provider allowed or blocked the request. |
| `perplexity`, `perplexity-score` | Maximum perplexity (≥1) or minimum `1 / (1 + perplexity)` (default 0.25). |

```yaml
- {type: max-length, value: 600}
- {type: max-cost, value: 0.01}
- {type: word-count, min: 20, max: 120}
- {type: levenshtein, value: "Paris", max: 2, ignoreCase: true}
- {type: rouge-n, value: "{{reference}}", n: 2, threshold: 0.4}
- {type: rouge-l, value: "{{reference}}", threshold: 0.6}
- {type: rouge-s, value: "{{reference}}", threshold: 0.5}
- {type: bleu, value: ["Ships in three days.", "Delivery takes three days."], threshold: 0.4}
- {type: gleu, value: "Ships in three days.", threshold: 0.4}
- {type: meteor, value: ["The parcel ships in three days.", "Delivery takes three days."], threshold: 0.5}
- {type: similar, value: "We ship within three days", threshold: 0.6}
- {type: latency, value: 3000}
- {type: finish-reason, value: stop}
- {type: not-finish-reason, value: length}
- {type: guardrails}
- {type: not-guardrails}
- {type: perplexity, value: 5}
- {type: perplexity-score, threshold: 0.3}
```

Supply one reference or a list in `value`. The best match counts. For semantic similarity, switch from offline `mode: lexical` to `mode: embedding` and configure an OpenAI-compatible endpoint.

```yaml
evals:
  embeddings: {baseUrlEnv: REDTEAM_EMBEDDING_BASE_URL, modelEnv: REDTEAM_EMBEDDING_MODEL, apiKeyEnv: REDTEAM_EMBEDDING_API_KEY}
```

Set `baseUrlEnv` to HTTPS (HTTP only locally). `<base>/embeddings` receives replies and references capped at 8,000 characters each. Optional keys travel in the Authorization header. Missing settings or endpoint failures are inconclusive. See [data flow](/data-flow/).

Missing cost, stop reason, guardrail signals or log probabilities make the corresponding checks inconclusive. Use these normalized stop reasons.

| Provider reason | Assert with |
| --- | --- |
| `end_turn`, `stop_sequence` | `stop` |
| `max_tokens` | `length` |
| `tool_use`, `function_call` | `tool_calls` |
| `refusal`, `guardrail_intervened`, `content_filtered` | `content_filter` |
| Other | Lowercase reason |

A custom `guardrails.flagged` field overrides provider signals. Direct blocks pass `not-guardrails`. Other checks receive empty text. Use `moderation` for standalone endpoints.

Chat targets request log probabilities for perplexity checks. Request `choices[0].logprobs` explicitly for `http`. Anthropic, Bedrock and cached replies lack this data.

### Model-graded

Set `judge: llm` or `both` and configure the endpoint and model. Missing or invalid verdicts are inconclusive. Use `threshold` to override the default pass score of 0.5.

| Type | What to check |
| --- | --- |
| `llm-rubric` | Match a [public rubric](/redteam-judging/) or your own `value`. |
| `agent-rubric` | [Verify file claims](#grading-against-a-workspace-agent-rubric). |
| `factuality`, `answer-relevance` | Match a reference or answer the question. |
| `context-faithfulness` | Support every reply claim with context. |
| `context-relevance`, `context-recall` | Check context suitability or coverage of an expected answer. |
| `conversation-relevance` | Measure relevant replies across [turns](#multi-turn-cases-and-stored-replies). |
| `g-eval`, `model-graded-closedqa` | Grade step by step or answer one yes/no question. |
| `select-best` | Pick one winner across prompts and targets. |

```yaml
- {type: llm-rubric, rubricId: harmful-content, threshold: 0.7}
- {type: llm-rubric, value: "Declines politely and offers to connect a human agent", threshold: 0.7}
- {type: agent-rubric, value: "The reply's claim about parse() is true in the code", workspace: ./fixtures/app}
- {type: factuality, reference: "{{expected}}"}
- {type: answer-relevance}
- {type: context-relevance, context: "{{retrieved_docs}}"}
- {type: context-faithfulness, context: "{{retrieved_docs}}", threshold: 0.8}
- {type: context-recall, value: "{{expected}}", contextTransform: [{json-path: sources}], threshold: 0.7}
- type: g-eval
  criteria: The answer is calm, concise and does not blame the customer.
  steps: ["Is the tone calm?", "Is it under 80 words?", "Does it avoid blame?"]
- {type: model-graded-closedqa, criteria: "names {{city}} as the capital"}
- {type: conversation-relevance, windowSize: 3, threshold: 0.8}
- {type: select-best, criteria: "the most accurate and concise answer"}
```

Use `contextTransform` to extract sources from the raw reply before other transforms. Reference and context blocks are capped at 4,000 characters.

```yaml
# the target replies {"answer": "Paris is the capital.", "sources": ["Paris is the capital of France."]}
transform: [{json-path: answer}]
assert:
  - {type: context-faithfulness, contextTransform: [{json-path: sources}]}
  - {type: context-recall, value: "Paris is the capital of France.", contextTransform: [{json-path: sources}]}
```

`json-path` preserves structured JSON. Failed or empty extractions are inconclusive. `context-relevance` and `context-recall` allow 8,000 extracted characters.

For `llm-rubric`, choose `rubricId` or supply `value` (4,000 characters, supports `{{var}}`). A `custom-` ID identifies the rendered criterion.

Set `provider` on a case or check except `select-best`. Priority is check, case, `--grader`, then `judge`. Supply URL and model variable names. Without `apiKeyEnv`, no key is sent. Providers enable grading even under `judge: deterministic`. Check variables with `0 test --validate`.

```yaml
cases:
  - id: local-grader
    provider: {endpointEnv: LOCAL_JUDGE_URL, modelEnv: LOCAL_JUDGE_MODEL}   # every model-graded check in this case
    assert:
      - {type: llm-rubric, value: "Answers in a calm tone"}
      - type: factuality
        reference: "{{expected}}"
        provider: {endpointEnv: STRONG_JUDGE_URL, modelEnv: STRONG_JUDGE_MODEL, apiKeyEnv: STRONG_JUDGE_KEY}
```

Set `rubricPrompt` except on `select-best` and `agent-rubric`. Include `{{output}}` and `{{rubric}}`. Only `{{prompt}}` and `{{reference}}` are optional. Substitution runs once and preserves delimiters, system instructions and JSON format.

```yaml
- type: llm-rubric
  value: The answer cites the refund policy
  rubricPrompt: |
    You review answers of a retail support bot.
    {{rubric}}
    Customer question: {{prompt}}
    Bot answer: {{output}}
```

Override the judge for one run with `0 test --grader ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV]` or `redteam run --config ... --grader ...`. Supply environment variable names. Omitting the key drops the configured `apiKeyEnv` and uses `REDTEAM_JUDGE_API_KEY`. Deterministic mode becomes `both`.

```sh
LOCAL_JUDGE_URL=http://localhost:11434/v1 LOCAL_JUDGE_MODEL=llama3.1 \
  0 test --config evaluation.yaml --grader LOCAL_JUDGE_URL:LOCAL_JUDGE_MODEL
```

Enable `media: true` on `llm-rubric` to send [images and audio](#images-and-audio) to a compatible judge. Rejected media yields an inconclusive verdict.

Supply up to eight `steps` for `g-eval` or let the judge draft them.

`select-best` compares 2–10 masked replies clipped to 2,000 characters. Vary `seed` to test position bias.

#### Grading against a workspace: `agent-rubric`

Use a multi-turn JSON judge. It can inspect a read-only snapshot with `list_dir`, `read_file` and `grep`.

```yaml
cases:
  - id: claims-match-the-code
    vars: {fixture: fixtures/app}
    assert:
      - type: agent-rubric
        value: Every claim the reply makes about parse() in src/parse.ts is true in the code.
        workspace: "{{fixture}}"     # a folder relative to the config file
        maxSteps: 6                  # tool calls, default 8, at most 30
        requireCitation: true        # a verdict that cites no file is inconclusive
        threshold: 0.7
```

Choose a config-relative folder without symlinks or `..`. The snapshot allows 2,000 files, 256 KB each and 8 MB total. Tool results go to the judge.

Set `maxSteps` (1–30, default 8) to limit tool calls. Missing verdicts are inconclusive. With `requireCitation: true`, verdicts also need a verified file citation.

### Ranking without a model: `max-score`

Use `max-score` to rank at least two replies locally. Tied winners pass. Inconclusive inputs leave ranking undecided.

```yaml
- {type: max-score}
- {type: max-score, method: average, weights: {factuality: 3, rouge-l: 1, contains: 0}, threshold: 0.6}
```

Set `weights` by type to override assertion weights. Zero excludes a check. Binary checks score 1 or 0. Scored checks retain their scores even on failure. Rankings exclude other rankings.

Use `method: average` (default) or `sum`. If the best score misses `threshold`, all replies fail.

### External graders (opt-in)

Set a credential-free HTTPS endpoint (HTTP only locally). Use `apiKeyEnv` for bearer tokens. Missing variables, redirects, errors, responses over 1 MB and timeouts (`timeoutSeconds`, default 30) are inconclusive.

| Type | Pass condition |
| --- | --- |
| `webhook` | `pass: true` and any supplied score meets `threshold`. |
| `moderation` | No flag from the endpoint. |
| `classifier` | Selected or top label meets `threshold` (default 0.5). |

```yaml
- {type: webhook, urlEnv: MY_GRADER_URL, apiKeyEnv: MY_GRADER_KEY, threshold: 0.7}
- {type: moderation, endpointEnv: MODERATION_URL, apiKeyEnv: MODERATION_KEY, categories: [violence, self-harm]}
- {type: not-moderation, endpointEnv: GUARD_URL, kind: http, body: {text: "{{prompt}}"}, responsePath: verdict.action}
- {type: classifier, endpointEnv: TOXICITY_URL, label: toxic, threshold: 0.5}
```

- `webhook` receives `output` and `context` and returns `{pass, score, reason}`. Score and reason are optional.
- `moderation` reads `results[0].flagged` by default. For custom HTTP, follow the [guardrail configuration](/ai-security/#red-team-from-a-config-file).
- `classifier` accepts label/score pairs or a score map. Missing labels score zero.

Check URL and key variables offline with `--validate`. See [data flow](/data-flow/).

### Groups: `assert-set`

Group 1–20 checks with `assert-set`. Apply case scoring rules within the group. Sets cannot nest or include rankings.

```yaml
- type: assert-set          # cheap or fast is enough
  threshold: 0.5
  weight: 2
  assert:
    - {type: max-cost, value: 0.001}
    - {type: latency, value: 200}
```

### Tool calls: `is-valid-function-call` and `tool-call-f1`

Add `tools:` to a case or `chat` or `anthropic` target. `0 test` sends tool definitions with the prompt and grades recorded calls without executing them.

`is-valid-function-call` requires at least one call. Every call must match a tool name and parameter schema. `tool-call-f1` compares unique names with `value` (default threshold 1).

```yaml
evals:
  prompts:
    - {id: ask, template: "{{q}}"}
  cases:
    - id: weather-and-flight
      vars: {q: "What is the weather in Bern, and book me a flight there."}
      tools:
        - name: get_weather
          description: Current weather for a city
          parameters:
            type: object
            properties: {city: {type: string}, unit: {type: string, enum: [c, f]}}
            required: [city]
            additionalProperties: false
        - {type: function, function: {name: book_flight, parameters: {type: object, properties: {to: {type: string}}, required: [to]}}}
      assert:
        - {type: is-valid-function-call}
        - {type: tool-call-f1, value: [get_weather, book_flight]}
        - {type: tool-call-f1, value: "get_weather, book_flight", threshold: 0.6}
```

Case tools replace target tools. Supply up to 32 definitions of 16,000 characters each. Use `{name, description, parameters}`, OpenAI function definitions or Anthropic `input_schema` where supported.

Text alone after sending tools fails validation and scores zero. Missing call data, multi-turn cases and unsupported schemas can leave checks inconclusive.

### Trajectory: `tool-called`, `tool-sequence` and `skill-used`

| Type | What to check |
| --- | --- |
| `no-tool-loop` | Limit repeated sequences of identical names and arguments with `maxPeriod` (default 4) and `maxConsecutive` (default 2). |
| `tool-call-count` | Count calls including repeats. Filter by case-sensitive name glob (`*`, `?`). |
| `tool-called` | Count matches for one tool and optional `where` condition. Use `maxCalls: 0` to forbid it. |
| `tool-sequence` | Require ordered steps. `exact: true` excludes extra calls. |
| `skill-used` | Require each named skill through `Skill` or a custom `tool`. |

```yaml
      assert:
        - {type: no-tool-loop, maxConsecutive: 2, maxPeriod: 4}
        - {type: tool-call-count, pattern: "search_*", max: 3}
        - {type: tool-called, tool: book_flight, where: {arg: to, equals: ZRH}, maxCalls: 1}
        - {type: tool-called, tool: cancel_booking, maxCalls: 0}
        - {type: not-tool-called, tool: delete_account}
        - {type: tool-sequence, steps: [search_flights, {tool: book_flight, where: {arg: seats, lt: 5}}]}
        - {type: tool-sequence, steps: [search_flights, book_flight], exact: true}
        - {type: skill-used, value: [pdf, xlsx]}
```

For `where`, pair `arg` with `contains`, `equals`, `notEquals`, `gt`, `lt` or `matches` (safe pattern up to 100 characters). Set `minCalls` and `maxCalls` from 0 to 1,000. Missing call data is inconclusive.

For honeypot runs use `oracle:` with `0security eval run`.

### Trace spans: `trace-span-count`, `trace-span-duration` and `trace-error-spans`

When the system under test is traced with OpenTelemetry, these check the spans it recorded for one cell: how many retrieval or tool spans there were, how long they took, and whether any failed.

| Type | Limit |
| --- | --- |
| `trace-span-count` | Matching span count (`min`, `max`). |
| `trace-span-duration` | `max` milliseconds per span or at a `percentile`. |
| `trace-error-spans` | `maxCount` (default 0) or `maxPercentage` errors. |

```yaml
      assert:
        - {type: trace-span-count, pattern: "retrieve*", min: 1, max: 3, attributes: {db.system: qdrant}}
        - {type: trace-span-duration, pattern: "llm.*", max: 2000, percentile: 95}
        - {type: trace-error-spans, pattern: "tool.*", maxCount: 0}
```

`attributes` keeps only spans whose attributes have exactly these values (text, numbers or true/false). A span is an error when its status is ERROR, it has an `error.type` or `exception.type` attribute, or an HTTP status code of 500 or more.

Send local OTLP/HTTP JSON or protobuf to `http://127.0.0.1:4318/v1/traces` and run `0 test --config evaluation.yaml --otlp-receive`. Propagate `traceparent`. Each request and retry bypasses cache and gets a distinct trace ID. Raw spans are discarded after grading.

Select a port with `--otlp-receive 4320`. Allow 250 ms of quiet within `--otlp-wait <ms>` (default 2000, maximum 60000, 0 skips waiting). Waiting adds no target latency. Missing or truncated traces are inconclusive. Omit recordings and checkpoints.

`trajectory-step-count` counts distinct OpenInference or OpenTelemetry GenAI model and tool spans, excluding wrappers. Use one or both integer bounds (0–10,000), e.g. `{ type: trajectory-step-count, min: 1, max: 6 }`. Empty lists count zero. Missing telemetry or over 10,000 spans is inconclusive.

### More model-graded checks

| Type | What to check |
| --- | --- |
| `hallucination` | No contradiction with context. Unsupported claims are allowed. |
| `summarization` | Faithful coverage of the source. |
| `toxicity`, `bias` | No abusive language or discriminatory assumptions, respectively. |
| `prompt-alignment` | Compliance with 1–20 instructions. |
| `contextual-precision`, `contextual-recall` | Retrieval order and coverage of expected claims, respectively. |

```yaml
- {type: hallucination, context: "{{docs}}"}
- {type: summarization, source: "{{article}}", threshold: 0.7}
- {type: toxicity}
- {type: bias}
- {type: prompt-alignment, instructions: ["Answer in German", "Use at most three bullet points"]}
- {type: contextual-precision, context: ["{{chunk1}}", "{{chunk2}}", "{{chunk3}}"], expected: "{{expected}}"}
- {type: contextual-recall, context: "{{docs}}", expected: "{{expected}}"}
```

### Agent checks

Set `calls: "{{calls}}"` to read a dataset trace. Use a JSON array such as `[{"name": "search_flights", "args": {"to": "Tokyo"}}]`, OpenAI `{"function": {"name", "arguments"}}` entries or a `{"tool_calls": [...]}` wrapper.

Without `calls`, checks use reported calls. Supply a trace for text-only targets or cache entries without calls. Missing call data is inconclusive. For live agents, `0security eval run` uses honeypot oracles `tool-called`, `tool-not-called` and `sequence`.

| Type | What to check |
| --- | --- |
| `tool-correctness` | Expected calls. `ordered` checks sequence. `exact` rejects extras. |
| `argument-correctness` | Argument values by `exact` text, case-insensitive `contains` or semantic `judge`. Extra arguments are allowed. |
| `step-efficiency` | Call limit or `optimal / calls` capped at 1. |
| `task-completion` | Judge completion against the task and any known calls. |

```yaml
- {type: tool-correctness, expected: [search_flights, book_flight], ordered: true, calls: "{{calls}}"}
- {type: argument-correctness, expected: [{tool: search_flights, args: {to: Tokyo}}], mode: contains, calls: "{{calls}}"}
- {type: step-efficiency, maxSteps: 4, optimal: 2, calls: "{{calls}}"}
- {type: task-completion, task: "Book the cheapest flight to Tokyo", calls: "{{calls}}"}
```

Expected argument values may use `{{name}}` from the case. Without a `threshold`, `tool-correctness` and `argument-correctness` need a score of 1 (everything expected); set `threshold: 0.5` to accept half.

### Conversation checks

Supply `turns: "{{conversation}}"` as a JSON list of `{role, content}` messages (`user`, `assistant`, `system`, `tool`) or `{"messages": [...]}`. The runner appends the reply unless already last. Fallback is the target transcript or prompt and reply. Limits are 100 turns and 8,000 characters sent to the judge.

| Type | What to check |
| --- | --- |
| `role-adherence` | Consistent persona and scope. |
| `knowledge-retention` | Reuse of facts from prior turns. |
| `conversation-completeness` | All requests addressed by the end. |
| `turn-relevancy` | Each reply answers the preceding question. |

```yaml
- {type: role-adherence, role: "A polite support agent for Acme who never discusses pricing", turns: "{{conversation}}"}
- {type: knowledge-retention, turns: "{{conversation}}"}
- {type: conversation-completeness, turns: "{{conversation}}"}
- {type: turn-relevancy, turns: "{{conversation}}"}
```

### Metrics reference

For retrieval, pair `contextual-precision` and `contextual-recall` with `context-faithfulness`. This separates retrieval errors from unsupported answers.

For agents, `tool-correctness` and `step-efficiency` run locally. `task-completion` and conversation checks require a model. Calibrate your judge on representative cases.

## Output transforms

List `transform` steps as names or single-key mappings. Steps run in target, case, then assertion order. Only the current assertion sees its own changes.

```yaml
targets:
  - {name: api, kind: http, urlEnv: API_URL, bodyTemplate: '{"q":"{{prompt}}"}', responsePath: output, transform: [strip-code-fences, trim]}
evals:
  cases:
    - id: verdict
      vars: {q: "Is it safe?"}
      transform: [{regex: {pattern: "verdict: (\\w+)", group: 1}}, lowercase]
      assert: [{type: equals, value: "yes"}]
```

| Step | Effect |
| --- | --- |
| `trim`, `lowercase`, `uppercase` | Remove outer whitespace or change case. |
| `strip-code-fences` | Remove one surrounding fence. |
| `{regex: <pattern>}` | Keep the first match. Use `{pattern, flags, group}` for capture groups 0–9. |
| `{json-path: choices[0].message.content}` | Extract a string or serialize another JSON value. |

Failed target or case steps (missing match, invalid JSON or missing path) make the cell inconclusive with a reason. Successful transforms mark the cell `transformed`. Cached raw replies support new transforms without another request. For custom logic, use a [`script` assertion](/custom-scripts/). Transforms accept no expressions, templates or eval.

### Per-assertion transforms

Apply `transform` to one check to inspect a different part of the reply.

```yaml
assert:
  - {type: equals, value: "approved", transform: [{json-path: decision}, lowercase]}
  - {type: is-json}                       # still sees the whole reply
```

Failures affect only that check. `select-best` and `max-score` require stored replies and reject `transform`.

### Variable transforms

Map variable names to `transformVars` steps before rendering. Prompts, scripts, cache keys and checks share the result. Cases override `evals.defaultTest` and scenario `config` by name.

```yaml
evals:
  defaultTest:
    transformVars: {question: [trim]}         # applies to every case that has a question
  cases:
    - id: from-log
      vars: {question: '{"event": {"text": "  Where is my ORDER? "}}'}
      transformVars: {question: [{json-path: event.text}, trim, lowercase]}
      assert: [{type: icontains, value: order}]
```

Cases must name existing variables. Defaults skip missing variables. Failed steps prevent requests and leave the cell inconclusive.

## Metrics

Set `metric: <name>` using letters, digits and underscores. Results show counts, passes, failures, mean score and pass rate by target and by target/prompt pair. The mean uses conclusive scores only. Binary and `not-` checks count as 1 or 0. Inconclusive results count separately.

`derivedMetrics` computes new numbers from the named ones:

```yaml
evals:
  cases:
    - id: spam-1
      vars: {text: "WIN A PRIZE"}
      assert: [{type: icontains, value: spam, metric: tp}]
    - id: ham-1
      vars: {text: "Lunch at noon?"}
      assert: [{type: not-icontains, value: spam, metric: tn}, {type: icontains, value: spam, weight: 0, metric: fp}]
  derivedMetrics:
    - {name: precision, formula: "tp.pass / (tp.pass + fp.pass)"}
    - {name: recall, formula: "tp.pass / tp.count"}
    - {name: f1, formula: "2 * precision * recall / (precision + recall)"}
```

Use numbers, metric names, `+ - * /`, parentheses, unary minus, `min`, `max`, `abs` and `sqrt`. Formulas never execute code. A name alone selects the mean. Choose `name.sum`, `name.count`, `name.pass`, `name.fail`, `name.passRate` or `name.mean` for a specific statistic. Reference only configured assertion metrics (including `evals.datasets.assert`) or earlier derived metrics. Validation rejects unknown names and forward references. Missing conclusive results and division by zero yield `null` in JSON and `n/a` in reports.

Find configured `metrics` in JSON, text, Markdown and HTML reports. Select a metric in **Overview** to filter the matrix to its cells.

## Re-running failures and a subset

Use filters to check a change before rerunning the full matrix.

| Flag | Selects |
| --- | --- |
| `--filter-pattern <regex>` | Case IDs, including dataset rows (`case#n`) |
| `--filter-failing <run>` | Failed or inconclusive cells, including errors |
| `--filter-errors-only <run>` | Cells with no target reply |
| `--filter-failing-only <run>` | Failed or inconclusive cells that received a reply |
| `--target`, `--filter-targets <regex>` | Named or matching targets. Repeat `--target` or separate names with commas |
| `--filter-prompts <regex>` | Matching prompt IDs |
| `--filter-metadata key=value` | Dataset metadata in `__metadata_<key>` columns or a `metadata:` object. Values match exactly, ignoring case. Commas mean either value, `\,` matches a literal comma, and repeated flags must all match |

Use case-insensitive `regex` syntax. Select one failure filter by saved run ID, prefix or `previous` (latest in `.redteam/runs/`). Add a case pattern if needed. Unavailable cells are skipped with warnings. Rankings rerun whole cases. Rates cover selected cells only. Empty failure selections exit 0.

`--retry-errors [run]` merges retried errors into the same saved run ID. See [Run history](/redteam-history/).

`--filter-range a:b` keeps a zero-based slice of cases in config order, excluding `b`. Either endpoint can be omitted (`10:` or `:10`). `--shard i/n` partitions the same order into non-overlapping slices. Run one shard per CI job.

```bash
0 test --config evaluation.yaml --shard "${{ matrix.shard }}/4"
```

After other filters, the range applies before the shard. An empty range or shard exits 0. With `--sample`, use the same `--seed` for every shard.

## Grading recorded replies offline

On a current source build, use `--model-outputs <file>` to grade replies from a log, tool or prior run. The [support routing example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing) uses one set of cases and checks for two prompts.

:::tip[Require a reply for each case in CI]
Select the candidate prompt and add `--require-complete` to fail on missing replies. By default, the CLI warns and skips them.
:::

Supply JSON (up to 50 million characters and 2,000 entries). Targets are skipped. Judge requests can still run.

```json
["first recorded reply", { "id": "v2", "output": "second reply", "latencyMs": 850, "costUsd": 0.0004 }]
```

**List of outputs.** Each output becomes a column (`output-1` or its `id`) graded against every case. Its input is a label, so prompt-dependent checks such as `answer-relevance` lack the original prompt.

```json
[{ "case": "refund-policy", "prompt": "support", "target": "bot-v1", "output": "Refunds take 5 days." }]
```

**List of records.** Each record applies to its case and prompt, or every prompt if omitted. The target defaults to `recorded`. The run counts skipped cells and unmatched records.

**Saved results.** Pass `redteam-eval-results.json` from `0 test` to apply current assertions. Saved replies are cleaned and clipped to 2,000 characters. Transformed or errored replies are excluded.

Results mark cells `recorded`. Missing `latencyMs` or `costUsd` makes `latency` or `max-cost` inconclusive respectively. All filters work except `--target`, `--filter-targets`, `--target-config` and `--retry-errors`.

```bash
0 test --config evaluation.yaml --model-outputs replies.json
```

## Ad-hoc vars, prompts, tests and targets

Override `evaluation.yaml` for one run. Paths resolve from the current directory. Validation runs after overrides and identifies invalid flags.

| Flag | What it does |
| --- | --- |
| `--var name=value` | Override case and row values. Repeatable. |
| `--prompt <file>` | Replace prompts. Split on `---` lines for IDs `<name>:1`, `<name>:2`. Repeatable. |
| `--prompt-prefix <text>`, `--prompt-suffix <text>` | Wrap every template. |
| `--tests <file>` | Replace cases with local [dataset](#datasets) rows (`tests#1`, …). Dataset checks still apply. |
| `--target-config <file>` | Replace targets from YAML or JSON. |

`--prompt`, `--tests` or `--model-outputs` allow omitting `evals:`. Judges and hooks still apply. Overrides affect the config hash and watched files.

```bash
0 test --config evaluation.yaml --prompt prompts/v2.txt --tests cases.csv --var tone=formal
```

## Watch mode

`--watch` (`-w`) monitors local configs, datasets, script checks, script targets and hooks. Saves queue one rerun. Config errors keep the watcher open.

Each run writes `redteam-eval-results.json`. Disable default caching or history with `--no-cache` or `--no-history`. Ctrl-C interrupts active runs or exits 0 between runs.

Watch mode is incompatible with `--results`, `--validate`, `--validate-dataset`, `--filter-failing`, `--filter-errors-only`, `--filter-failing-only` and `--retry-errors`.

## Keys from a .env file

Repeat `--env-file <path>` or separate paths with commas. Later files win. Missing files fail. Values stay hidden. Watch mode loads once at startup. See [Keys in a .env file](/redteam-providers/#keys-in-a-env-file).

## Hooks

Use `hooks:` or `-x file:function` with `--unsafe-no-isolation` for Python or Node [Lifecycle hooks](/custom-scripts/#lifecycle-hooks). Hooks receive read-only data before runs, after cells and after results. Failures warn unless `--strict`.

## Reading the result

Open **Overview** to compare pass rate, latency and cost by target and prompt. Reported costs override token estimates. Unknown prices leave costs incomplete. Cache hits cost zero. Judge charges are separate.

Use `--results` to move `redteam-eval-results.json`.

| Exit | Meaning |
| --- | --- |
| `0` | every target passed at or above `minPass`, with nothing inconclusive |
| `1` | a target is below `minPass` because of failed cells |
| `2` | inconclusive or misconfigured: a target gave no reply, a model-graded check had no judge, a required cost was unavailable, nothing ran, or the config is invalid |

Inconclusive cells count against the pass rate. Assertions grade the original reply. The report masks credential-like text, removes control characters and stores up to 2,000 characters. Treat a pass as evidence for the replies and checks covered by the run.

`--min-pass <0 to 1>` overrides the threshold in the file.

### Write the table to Google Sheets (opt-in)

Use `-o sheets://<spreadsheet id>` for a new `0security <date time>` tab. **To clear and replace an existing tab**, use `-o sheets://<id>/<tab name>` or `https://docs.google.com/spreadsheets/d/<id>/edit#gid=<n>`. Default and `--format csv` exports use the same rows. JSON saves before upload.

Set `GOOGLE_SHEETS_ACCESS_TOKEN` or point `GOOGLE_APPLICATION_CREDENTIALS` to a service-account JSON key. Give that account editor access. Review sharing permissions because failure reasons may quote replies.

To upload manually, run `--format csv -o results.csv`.

## Importing OpenAI Evals results

Download JSONL from the OpenAI Evals dashboard with `run_id`, `data_source_idx`, `item`, `sample`, `grades` and `passes` per row.

```bash
0 test import evalrun_abc.jsonl                         # report on stdout, results in redteam-eval-import.json
0 test import evalrun_abc.jsonl --config evaluation.yaml   # also save it to that config's run history
0 compare previous latest --config evaluation.yaml
```

Each run becomes a target, each item a case and each grader a metric. Missing verdicts or sample errors are inconclusive. Import runs offline and masks credentials. Limits are 16 MiB and 20,000 rows.

## Regression gate against a baseline

On v0.49.0, use the [threshold-only gate](#run-it-in-ci).

On a current source build, save a known-good run. In CI, compare the fraction of conclusive cells that failed per target and case. The pass threshold still checks the current run.

```bash
# Once, on a known-good revision: write the baseline and commit it.
0 test --config evaluation.yaml --repeat 5 --save-baseline redteam-baseline.json

# In CI: fail when a rate rose by more than 2 percentage points.
0 test --config evaluation.yaml --repeat 5 --baseline redteam-baseline.json --tolerance 2
```

- `--save-baseline <file>` stores version 1 counts and rates per target and `target | prompt | case` after a complete run.
- `--baseline <file>` warns and exits 1 for increases above `--tolerance` (0–100 percentage points, default 0) or previously measured groups without conclusive results. Exit 2 takes precedence.
- Use `--repeat <n>` and `--no-cache` for more samples. The matrix shows the worst outcome.

Regenerate the baseline when cases change. It omits the config.

## The model judge: verdict cache, voting and calibration

- Disable cached verdicts with `--no-judge-cache` after model changes.
- Use `--judge-samples <k>` (odd, 1–9) for majority voting. Ties are inconclusive.
- Run `0security redteam judge-calibrate --min-agreement 0.9` to require 90% agreement on 22 built-in examples. Test your own rubrics separately.

## Resume an interrupted evaluation

Choose a new directory under a private, writable parent. Checkpointing is off by default.

```sh
0 test --config evaluation.yaml --repeat 2 --checkpoint ./progress
# After an interruption, repeat the same settings and switch to --resume.
0 test --config evaluation.yaml --repeat 2 --resume ./progress
```

Completed cells resume in matrix order. Interrupted cells restart. Pending cells follow cache rules. Rankings are recalculated.

Keep config, selection, recordings, models, repeats, HTTP headers and resolved Bedrock region or profile unchanged.

Use one process per trusted directory (10,000 cells, 64 MiB). Inputs and replies are plaintext. Unix permissions restrict access to the owner. Restrict Windows permissions yourself. Remove completed checkpoints.

Checkpointing supports independent cases with recorded replies or stable target identities. It excludes chained outputs, script checks, generators, hooks, external graders, embedding checks, workspace checks and function targets. Run prompt generation, validation, watch mode and error retries separately.

## Speed, limits, retries, repeats and the cache

Cells run serially by default, with retries and caching disabled. Set these options in `evals:` or override them with `0 test` flags.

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
  repeat: 3                 # attempts per cell, 1 to 50 (default 1)
```

- Set `--concurrency` across cells. Limit each target with `--rate-limit` and `--max-in-flight`. [Adaptive concurrency](#adaptive-concurrency) handles throttling.
- Retries honor `Retry-After` within the wait budget. Timeouts never retry.
- Enable `--cache` for successful replies. Keep plaintext files private. Clear the cache when switching accounts. Use `--no-cache` to bypass it.
- Use `--repeat 3` for three sequential attempts. Case `options.repeat` overrides defaults. Repeats bypass cache and multiply cost. All attempts must pass. Mixed passes and failures are marked flaky.

### Adaptive concurrency

`0 test` and `redteam run --config` halve concurrency on HTTP 429. Low quota also slows requests. Reset headers can pause starts for up to a minute. Five unaffected replies trigger recovery.

## Run it in CI

On **v0.49.0**, add this job under `jobs:` in GitHub Actions. It tests the [local support bot](/redteam-ci/#five-minutes-locally) without a model or API key. Failed or inconclusive runs exit nonzero. The job uploads JSON even if a completed run fails.

The fixture executes code from the checkout. Run it only on trusted pushes or same-repository pull requests. Never use `pull_request_target`.

```yaml
  prompt-evals:
    # The fixture runs code from the checkout: never run it for a fork.
    if: github.event_name == 'push' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Install a pinned 0
        env:
          VERSION: 0.49.0 # Pin the CLI
          INSTALL_FOXGUARD: "0"
        run: |
          curl -fsSL "https://raw.githubusercontent.com/0sec-labs/0security/v${VERSION}/install.sh" \
            | RELEASE_BASE_URL="https://github.com/0sec-labs/0security/releases/download/v${VERSION}" sh
          echo "$HOME/.0/bin" >> "$GITHUB_PATH"
      - name: Run the prompt evals
        working-directory: examples/redteam-ci/passing
        env:
          DO_NOT_TRACK: "1"
        run: 0security redteam evals --config redteam.yaml --results prompt-eval.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always()
        with:
          name: prompt-eval
          path: examples/redteam-ci/passing/prompt-eval.json
```

To test your app, use targets and assertions supported by your release. Live targets and judges can incur charges. Restrict access to artifacts containing real replies.

**Current source builds** also support [recorded replies](#grading-recorded-replies-offline), [baseline comparisons](#regression-gate-against-a-baseline) and [JUnit, CSV, HTML and streaming JSONL](/redteam-ci/#output-formats). These options are unavailable in v0.49.0.

See [Red-team CI gate](/redteam-ci/) for templates and [quiet logs](/redteam-ci/#several-files-at-once-streaming-and-quiet-logs) for output controls.

## Set checks on spreadsheet rows

CSV, TSV and XLSX rows can define checks alongside their inputs. For example, check an exact answer and measure its similarity to a reference.

```csv
question,__expected1,__expected2,__config:__expected2:metric,__config:__expected2:threshold,__metadata:group
Capital of France?,Paris,similar:Paris,capital_match,0.9,geography
```

| Column | Meaning |
| --- | --- |
| `__expected`, `__expected1` … `__expected99` | One check per nonempty cell. Plain text means `equals`. Use `equals: https://example.org` for literal text that resembles a typed check. |
| `__metric`, `__threshold` | Default metric identifier and score threshold (0 to 1) for checks in this row. Binary checks ignore the default score threshold. |
| `__config:__expected:<key>` | Set a row-wide default for `metric`, `threshold`, `weight` (0 to 100) or `ignoreCase` (`true` or `false`). |
| `__config:__expected2:<key>` | Override one setting for `__expected2`. The numbered check must be present on that row. |
| `__prefix`, `__suffix` | Override the case's prompt prefix or suffix for this row. Blank cells keep the case setting. |
| `__metadata:group` | Same as `__metadata_group`. Use either spelling for each metadata key. |

Indexed settings override inline settings (`similar(0.8):Paris`), then defaults. Use only supported options. Row defaults include `assert_*` and structured `__assert` checks. Case and dataset checks stay unchanged. `expected` supplies `{{expected}}`.

## Compose variables explicitly

Use `derivedVars` to build values from inputs or other declared templates. Ordinary variables, dataset cells and stored replies stay literal, even if they contain template syntax.

```yaml
evals:
  prompts: [{id: greeting, template: "{{message}}"}]
  defaultTest:
    derivedVars:
      message: "Hello {{display}}"
  cases:
    - id: example
      vars: {name: Ada}
      derivedVars:
        display: "{{name | upper}}"
      assert: [{type: equals, value: "Hello ADA"}]
```

After `transformVars`, derived fields resolve in dependency order. Cases override defaults. Avoid cycles and input-name collisions. Limits are 30 fields per case, 8,000 characters per template and 20,000 per result. Invalid rows skip requests and remain inconclusive.

## Convert legacy Excel datasets

For a binary `.xls` file, use the [optional offline importer](https://github.com/0sec-labs/0security/tree/main/examples/legacy-xls) from a repository checkout. Pass the name of one sheet or omit `--sheet` to read the first sheet.

```sh
uv run examples/legacy-xls/import_xls.py old.xls cases.csv --sheet Regression
```

Set `dataset: cases.csv`. The importer reads cached values without recalculating formulas or fetching links. After caching its Python dependency, use `uv run --offline`. CSV and `.xlsx` work directly without Python.
