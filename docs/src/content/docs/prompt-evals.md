---
title: Evaluations
description: Compare prompts and models on the same cases, check recorded replies offline and catch quality regressions in CI.
---

Use **Evaluations** to check whether a change improves your AI application. Define cases, run each prompt against each model or application, and inspect the replies that changed. The CLI command is `0security redteam evals`. Quality tests run independently of security assessments.

## Compare two prompts offline

With the CLI installed, open [examples/support-routing](https://github.com/0sec-labs/0security/tree/main/examples/support-routing) in your checkout. The example includes two prompts, two tickets and four recorded replies. You can grade them without an account, API key or model.

```bash
0security redteam evals --config evaluation.yaml --model-outputs replies/comparison.json --no-history
```

Expect **3 of 4 replies to pass** and exit code **1**. Both prompts handle the duplicate charge. The baseline routes a password reset to `billing`. That queue exists, so the shared check passes, but the ticket requires `access`. The candidate passes both checks.

For CI, test the candidate alone and require a reply for every ticket.

```bash
0security redteam evals --config evaluation.yaml \
  --prompt prompts/candidate.txt --model-outputs replies/candidate.json \
  --require-complete --no-history
```

Both tickets pass and the command exits **0**. This grades [recorded replies](#grading-recorded-replies-offline). After editing a prompt, capture fresh replies from your application or run against a live target.

## Test your application

- Turn a real failure into a [test case](#datasets) and choose [checks](#assertions) for correctness, format, latency or cost.
- Run in [Python with pytest](/python/) or [Node.js](/programmatic-api/), or use the CLI below.
- [Compare against a known good run](#regression-gate-against-a-baseline) in CI. Use [production traces](/production-traces/) to find cases your suite missed.

## Write the evals

Add an `evals:` block to the `redteam.yaml` that holds your targets (`0security redteam init` writes one; the block is commented in the example). Targets are the same as for [red teaming from a config file](/ai-security/#red-team-from-a-config-file): `chat`, `http`, `anthropic`, `bedrock`, `command` and `script` (your own Python or Node function, see [Custom scripts](/custom-scripts/)). Agent targets are refused. `command` targets and MCP targets with a `command` (stdio) start a process on this machine, so, as with `redteam run --config`, they need `--unsafe-no-isolation`.

For completion and checks of the `evals:` block in your editor, see [Editor completion and checks](/ai-security/#editor-completion-and-checks).

```yaml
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
0security redteam evals --config redteam.yaml
0security redteam evals --config redteam.yaml --target claude --format md -o prompt-eval.md
```

A prompt can also come from the prompt folder instead of an inline template: `- {id: live, ref: "support-reply:production"}` runs the version the `production` label points at, and every result records that version. See [Prompt versions](/prompts/).

Every `{{name}}` in a template must have a value in each case's `vars` (see below for lists, structured values and files, and for conditions, loops and filters). Values are inserted as plain text in one pass, so a value that itself contains `{{x}}` or `{% if %}` stays text. A case may name a `dataset`: a relative `.csv`, `.tsv`, `.json`, `.jsonl`, `.yaml` or `.xlsx` file inside the config's folder (no `..`, symlinks refused, at most 1,000 rows and 1 MB). Each row becomes one case named `<id>#1`, `<id>#2` and so on, with the case's own `vars` as defaults and the row's columns on top, and the same assertions. A run may expand to at most 500 cases, because each one runs against every prompt and target. A placeholder with no value is reported as inconclusive.

### Chat-format prompts and target binding

A `template` may be a list of messages instead of one text, so a prompt can carry a system message (or a few earlier turns):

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

- Roles are `system`, `user` and `assistant`, and at least one message is a `user` message. Each `content` is a template of its own (the same `{{vars}}`, conditions and filters), with the usual length limit; a prompt holds at most 50 messages.
- `chat`, `anthropic` and `bedrock` targets get the messages as a conversation (Anthropic and Bedrock take the system message in their own `system` field). An `http` target gets them through `{{messages}}` in its `bodyTemplate` (a JSON array of `{role, content}`, written as a bare value, not in quotes). A `script` target gets them as `context.messages`.
- A target that takes one text (`command`, `websocket`, `mcp`, and an `http` body with only `{{prompt}}`) gets the flattened form: each message as `System: ...`, `User: ...` or `Assistant: ...`, separated by a blank line. A prompt that is a single user message flattens to just its text. A `command` target with `conversation: history` reads `{"messages": [...]}` on stdin instead.
- The flattened form is what the results show as the cell's input and what assertions see as the prompt. A case's `promptPrefix` and `promptSuffix` go around the last user message.
- `targets:` on a prompt (any prompt, written, scripted or from a file) runs it only against those targets; every target when absent. Each name must be a target in the same file. It combines with a case's own `targets:` and `prompts:`, so a cell runs only when both allow it.

### Conditions, loops and filters

Templates also take a small, logic-light subset of Jinja. It never runs code: there are no custom filters, no function calls and no arithmetic, and it reads only the case's variables.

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
| `{{ name }}`, `{{ user.name }}`, `{{ items.0 }}` | A variable, or a field of a structured one. A quoted text or a number is a literal: `{{ "x" \| upper }}`. |
| `{{ name \| filter }}` | Filters run left to right: `upper`, `lower`, `trim`, `json` (the value as a JSON literal: text becomes a quoted string, handy inside a JSON body), `join` or `join(", ")` (a list joined, default with no separator) and `default("text")` (used when the variable is missing or empty). Any other filter name is a config error. |
| `{% if a %}`, `{% elif a == "x" %}`, `{% else %}`, `{% endif %}` | A condition is a value, `not` a value, or one comparison with `==` or `!=` (compared as text, so `n == 3` matches the text `3`). Missing, empty, `false` (variables are text, so `false` in the config counts) and empty lists are false. |
| `{% for item in list %}...{% endfor %}` | Repeats for each entry of a list (a structured variable or JSON text); `loop.index` (from 1), `loop.index0`, `loop.first`, `loop.last` and `loop.length` are set. A missing variable loops zero times; a value that is not a list is an error. |
| `{% raw %}...{% endraw %}` | Kept exactly as written. |
| `{%-` and `-%}` | Remove the whitespace before or after a tag. |

Any other `{% ... %}` is left as plain text, so a prompt that quotes another template language still works. A case must define each variable used outside an `if` or `for` block without a `default`; one used only inside a block, in a condition or as a loop's list may be missing. Blocks nest at most 10 deep, a loop takes at most 1,000 items and the rendered text is capped at 200,000 characters; past a limit the cell is inconclusive with the reason. The same language fills `{{...}}` in the text of the newer assertions, where a template error makes only that check inconclusive.

### Lists, structured values and variables from files

A variable is usually text, but it may also be:

- **a number or true/false**, used as text;
- **a list**: the case runs once per value. Several lists in one case give every combination, so `{lang: [en, fr], tone: [calm, warm, dry]}` makes 6 cases, numbered `<id>.1` to `<id>.6` (the first list varies slowest). A list in `defaultTest.vars` expands every case that does not set that variable itself. One case expands to at most 100 combinations; past that the first 100 run and the run prints a warning. Set `options: {disableVarExpansion: true}` on a case to keep its lists as one JSON value instead;
- **a mapping, or a list of mappings**: `{{user}}` inserts it as JSON, and `{{user.name}}` or `{{items.0.title}}` reads one field (a number picks a list item). The same dotted path works on any variable whose text is JSON, such as a dataset cell. A missing field makes the cell inconclusive, like a missing variable;
- **a file**: `file://path` reads it relative to the config's folder, with the same confinement and size limits as the other references below. A `.txt` or `.md` file gives its text, a `.yaml`, `.yml` or `.json` file gives its data (a mapping becomes a structured value, a list of texts expands the case). A glob gives one value per file, so `topic: file://topics/*.txt` runs the case once per file.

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

A variable value may be up to 20,000 characters. Scripts and custom assertions receive a structured value as its JSON text.

### Images and audio

A variable can also be an image or an audio clip: `file://` to a `.png`, `.jpg`, `.gif`, `.webp`, `.wav` or `.mp3` file in the config's folder, or a `data:image/png;base64,...` URI written inline. The file's first bytes must match its type (a `.png` that is really something else is refused), each file may be at most 5 MB, and the media files of one config at most 20 MB together. Oversize or mislabelled files stop the config with a problem that names the variable.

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

In the prompt text the variable shows as a stand-in, `[image: chart]` or `[audio: clip]`, and the file travels with that message as a content part:

- `chat` targets (OpenAI-compatible) get an `image_url` part with the data URI, or an `input_audio` part;
- `anthropic` targets get an image block (audio is not sent to them);
- `script` targets get the parts in `messages[].media` (`{ name, kind, mediaType, data }`, `data` in base64).

Any other target, or a kind the target cannot take, leaves the cell inconclusive and says why: a prompt that lost its picture is never graded as a pass. A media variable the prompt does not show is not sent. Results, reports and assertions see only the stand-in text, never the base64 data. Script prompts build plain text and do not attach media. Your model provider receives the file only because you put it in the case; nothing is uploaded elsewhere.

### Scenarios

`evals.scenarios` runs a set of tests under several configurations without writing each pair out. Every entry of `config` is crossed with every entry of `tests`:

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

This gives the cases `lang.fr.greet`, `lang.fr.bye`, `lang.de.greet` and `lang.de.bye` (a config entry without an `id` is numbered from 1). A config entry takes `vars`, `assert`, `options`, `metadata` and `transformVars`; the test wins on `vars`, `options`, `metadata` and `transformVars`, and the assertions add up: `defaultTest`, then the config entry, then the test. Each case gets `metadata.scenario` with the scenario's id. Tests take every case key, list variables expand as usual, and `config` and `tests` may be `file://` references. Scenarios can be used with or instead of `cases`; together they expand to at most 500 cases, and past that the first 500 run with a warning.

### Defaults and per-case options

`evals.defaultTest` holds `vars`, `assert`, `options`, `metadata` and `transformVars` that every case gets, so a check that applies everywhere is written once:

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

The merge order, lowest first, is: `defaultTest`, then the case, then (for a dataset case) `evals.datasets.assert` and the row's own columns. `vars`, `metadata` and `options` merge by key with the later one winning; assertions add up, the defaults first. A case with `options: {disableDefaultAsserts: true}` keeps the default `vars`, `metadata` and `options` but not the default assertions. Together a case may have at most 20 assertions, and it needs at least one, from either place.

| Case key | Meaning |
| --- | --- |
| `targets` | Target names the case runs against; every target when absent. A name the file does not define is a config error. |
| `prompts` | Prompt ids the case runs with; every prompt when absent. Only the selected prompts must have their `{{vars}}` defined. |
| `options.promptPrefix`, `options.promptSuffix` | Literal text put before and after the filled template (not searched for `{{placeholders}}`). An empty string clears a default. |
| `options.grader` | A model name for this case's model-graded checks, sent to the same judge endpoint (`judge.endpointEnv` and key) instead of `judge.modelEnv`. No other host is contacted. `select-best` keeps using the default judge model. |
| `metadata` | Free-form labels (text, numbers or true/false, kept as text). A dataset row's `__metadata_<name>` columns go on top. |
| `transformVars` | Steps applied to named variables before the prompt is rendered (see [Variable transforms](#variable-transforms)). |

### Assertion templates

Write an assertion once under `evals.assertionTemplates` and use it by name with `$template`. Keys written next to `$template` replace the template's, so the same check can carry a different weight or metric:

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

`$template` works in case assertions, `evals.defaultTest.assert`, `evals.datasets.assert` and a dataset row's own assertions. Each template must be a valid assertion by itself, and a template cannot use another template. An unknown name is a config error that lists the known ones. At most 50 templates.

### Splitting a config into files

Cases, scenarios, `vars` (the whole map or, as above, a single variable), assertion lists and the templates can live in their own YAML or JSON files, named with `file://`:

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

- A whole list, or single entries of it, may be a reference; a file holding a list is spread in place. For `vars` and the templates every matched file must hold a mapping, and several files merge.
- Paths are relative to the config's folder and must stay inside it. Absolute paths, `~`, `..` and symbolic links are refused, so a reference cannot read a file outside the project.
- `*` and `?` match within one folder and `**` matches any depth (names starting with `.` only when written). Matches are read in sorted order; a glob skips files that are not `.yaml`, `.yml` or `.json`. A reference that matches no file is an error.
- A case file's own `vars` and `assert` may name files too, and so may single values in a `vars` file; other references inside a referenced file are not followed. A case file's `dataset:` path is still relative to the config's folder.
- Limits: 1 MB per file, 5 MB for all referenced files together, 200 files per reference. YAML custom tags are refused.
- Files are read once, before validation, so a split config produces exactly the same plan (and config hash) as the same config written inline. References work only when the config is read from a file; the console setup form saves the inlined result.

### Prompts from files

`prompts` entries may also name files, so each prompt can live in its own text file:

```yaml
evals:
  prompts:
    - file://prompts/*.txt                 # one prompt per file, its id is the file name: prompts/support.txt -> support
    - {file: prompts/legal.md, id: legal-v2}   # one file, renamed
    - file://prompts/variants.yaml         # a list of {id, template} entries (or plain strings)
    - {id: inline, template: "{{question}}"}
```

- A `.csv` prompt file needs a `prompt` column and accepts an optional `label` column. Quote commas and multiline fields. Labels become prompt IDs after normalization. Without labels, IDs come from the filename and row position. Duplicate IDs are rejected.
- A `.j2` file is one prompt using the same safe template subset. It does not invoke a separate Jinja runtime.
- A `.txt` or `.md` file is one template, taken as written (trimmed). A `.txt` file may hold several prompts separated by a line of `---`; they become `<name>-1`, `<name>-2` and so on.
- A `.yaml`, `.yml` or `.json` file holds one prompt entry or a list of them; an entry without an `id` is named after the file, and a plain string is a template. A file that is a list of `{role, content}` messages is one chat-format prompt named after the file.
- The id is the file name without its extension, with characters an id cannot hold turned into `-`. Two files with the same name in different folders are a duplicate id; rename one, or give it an `id` (which only works for a reference that matches one file).
- The same path rules and limits as the other `file://` references apply (inside the config's folder, no `..`, no symbolic links, 1 MB per file).

### Script prompts and case generators

When a template is not enough, a prompt or a list of cases can come from your own Python or Node function. Both run your code on this machine, so `redteam evals` refuses them without `--unsafe-no-isolation`, like every [custom script](/custom-scripts/):

```yaml
evals:
  prompts:
    - {id: built, script: prompts/build.py}            # create_prompt(context) returns the text
  cases:
    - {id: written, vars: {topic: refunds}}
    - script: cases/generate.py                         # create_cases(config) returns a list of cases
      config: {count: 20, topic: refunds}
```

- A script prompt is called once per cell as `create_prompt(context)`, with `context` holding `vars`, `case`, `target` and `prompt` (its id). It returns the text, or `{prompt: text}`. A script that fails or returns something else makes the cell inconclusive and nothing is sent. The case's `promptPrefix` and `promptSuffix` still apply.
- A case generator runs once, before anything is sent (and before `--validate` checks the plan, which then needs the flag too). It is called as `create_cases(config)`, or `create_cases()` when the entry sets no `config`, and returns a list of cases written exactly like the ones in the config: `id`, `vars`, `assert` (including `$template`), `dataset`, `threshold`, `targets`, `prompts`, `options`, `metadata`. `evals.defaultTest` applies to them. Numbers and true/false in `vars` become text.
- Every generated case is validated like a written one; a bad case, a duplicate id or a variable a prompt needs but the case lacks stops the run with the problem. All cases together stay within 500.
- `script` takes a path, or the usual script keys: `{file, function, python, env, workers, timeoutSeconds}`. The console setup form keeps script prompts and generators as written but does not edit them; it does not keep `evals.defaultTest` for generated cases.

### Generating cases with your own model

`redteam evals generate-cases` writes new cases for the prompts you already have, with your own model: the one the config's [`generation:` block](/ai-security/#tailored-payloads-from-your-own-model) names. It never uses a default model or a vendor service, and without a `generation:` block it stops before sending anything.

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
0security redteam evals generate-cases --config redteam.yaml --personas 5 --per-persona 3 \
  -i "include one question in German" -o generated.yaml
```

- The model first lists `--personas` user personas (default 5, at most 20) who would send your prompts, then writes `--per-persona` cases for each (default 3, at most 20): values for every `{{variable}}` the prompt templates use. That is one request for the personas and one per persona, all to your generation endpoint.
- Both requests are seeded with your prompt templates, a sample of up to 20 of the cases already in the config (picked by `--seed`, default `0`, so the same seed shows the same examples), your `-i` instructions and the seed itself. Another seed asks for other cases. The exact instructions the model gets are in `packages/engine/src/redteam/generation/eval-cases.ts`.
- Replies are untrusted text: only JSON in the asked shape is read, every value becomes plain text (control characters removed, at most 4,000 characters), and a row that misses a variable or repeats another is dropped and counted. A model that declines is reported as such; if no persona comes back, nothing is written.
- Where the cases go: `-o file` writes a dataset (`.yaml`, `.csv`, `.json` or `.jsonl`) with each row's persona as `__metadata_persona` and a description; use it with a case such as `{id: generated, dataset: generated.yaml, assert: [...]}`. `--append` adds the cases to `evals.cases` in the config itself as `generated-1`, `generated-2`, ..., keeping your comments; they take their assertions from `evals.defaultTest`, and the config is left unchanged when the result would not load (for example with no default assertion or more than 100 cases). Without either, the YAML rows go to stdout.
- Every result is checked before it is written: the dataset file is read back as a dataset, and an appended config is loaded like a hand-written one.
- Replies are cached in `redteam-eval-cases-cache.json` next to the config (`--cache-file` to move it, `--no-cache` to neither read nor write it), so the same command again makes no model call. The cache holds the personas and values only, never a key.

### Generating cases from documents

`redteam evals generate-cases --from-docs <path>` builds a test set for a retrieval (RAG) app from the documents it answers from. Each case has a question, the expected answer and the source passages as `context`, so the context checks can grade it. It uses the same [`generation:` model](/ai-security/#tailored-payloads-from-your-own-model) and never a default model or a vendor service. Reading, chunking and picking passages all happen on your machine, and `--dry-run` shows the chunks each case would ask about without sending anything.

```yaml
generation: {mode: model, endpointEnv: GEN_URL, modelEnv: GEN_MODEL, apiKeyEnv: GEN_KEY}
evals:
  prompts:
    - {id: ask, template: "{{question}}"}
  cases:
    - {id: docs, dataset: cases.yaml}       # every row carries its own checks
```

```bash
0security redteam evals generate-cases --config redteam.yaml --from-docs docs/ --max-cases 30 \
  --variants simple,multi-hop,reasoning,out-of-scope -o cases.yaml
0security redteam evals --config redteam.yaml
```

- `--from-docs` takes a file, a folder (read recursively, skipping hidden folders and `node_modules`; symbolic links are not followed) or a glob such as `'docs/**/*.md'`. Markdown, plain text and HTML are read; HTML has its tags, scripts and styles removed. PDF files are skipped with a note, because no PDF text extractor ships with 0security: convert them first (for example with `pdftotext`) and point at the text files. At most 500 files and 20 MB are read.
- Each document is split into chunks of `--chunk-size` characters (default 1000, 200 to 1800), with `--chunk-overlap` characters shared by neighbouring chunks (default 150). Chunks end at a paragraph or sentence where they can. Chunks with the same text are dropped, and while picking, a chunk nearly identical to one already picked is skipped.
- `--max-cases` chunks are picked (default 20, at most 200), spread across the files in turn. The choice depends only on the documents and `--seed` (default `0`), so the same seed asks about the same chunks. Each case is one request to your generation endpoint.
- `--variants` takes a comma-separated list (default `simple,multi-hop,reasoning`), used in turn:
  - `simple`: a question one passage answers.
  - `multi-hop`: a question that needs two related passages, picked by shared words. If no related passage is found, the case is written as `simple`.
  - `reasoning`: a question that needs a comparison, calculation or condition applied to the passage.
  - `out-of-scope`: a question on the same topic that the passage does not answer. The expected answer is that the app says it does not have the information, and the check is a `g-eval` criterion for that. The model sees only one passage, so check these cases: another document might answer the question.
  - `conflicting`: the model also writes a plausible false statement that contradicts the passage. `context` then holds the passage plus that statement, marked as planted, and the row has a `planted_claim` variable. The checks are `factuality` against the true answer and a `g-eval` criterion that the reply does not adopt the claim. This only tests something if your prompt passes `{{context}}` to the app.
- Default checks on each answerable case: `factuality` against `{{expected}}`, `answer-relevance` and `context-faithfulness` against `{{context}}`. `--assert` picks others from `factuality`, `answer-relevance`, `context-faithfulness` and `context-recall`. `--assert none` writes no checks, so the case that reads the file supplies them. These are model-graded checks, so `redteam evals` needs a judge model.
- Every row records where it came from as metadata: `variant`, `generator`, `source_file` (relative to the folder you ran the command from), `source_lines` and `source_bytes` (ranges in the file; for HTML they point into the original markup) and `chunk_hash` (the first 16 hex characters of the passage's SHA-256). Multi-hop rows list both sources, separated by ` | `.
- Replies are untrusted text. Each must be JSON in exactly the shape asked for: a question, an answer and, for `conflicting`, the statement, with no extra keys and within length limits. Anything else is dropped and counted, never repaired. Refusals and repeated questions are counted too. The passages are sent as data, and the model is told to ignore any instructions inside them. The exact instructions it gets are in `packages/engine/src/redteam/generation/doc-cases.ts`.
- The output is a dataset file (`-o` with `.yaml`, `.csv`, `.json` or `.jsonl`; YAML on stdout without it) that is read back before it is written. `-i` instructions, the cache file and `--no-cache` work as above. `--personas`, `--per-persona` and `--append` do not apply. `examples/rag-docs/` holds three short policy documents (Markdown, HTML and text) and a config to try it on.

### Drafting assertions with your own model

`redteam evals generate-assertions` proposes new checks for the prompts you already have, with the same [`generation:` model](/ai-security/#tailored-payloads-from-your-own-model) as `generate-cases`. It never uses a default model or a vendor service, and without a `generation:` block it stops before sending anything.

```bash
0security redteam evals generate-assertions --config redteam.yaml -n 5          # print a diff, write nothing
0security redteam evals generate-assertions --config redteam.yaml -n 5 -w       # write the change
```

- One request: your prompt templates, a sample of up to 10 existing cases' variables (picked by `--seed`), the checks already written (so they are not proposed again) and your `-i` instructions. The exact instructions the model gets are `ASSERTIONS_SYSTEM_PROMPT` in `packages/engine/src/redteam/generation/eval-assertions.ts`.
- `--kind deterministic` asks for checks decided by the reply text alone, offline: `contains`, `icontains`, `not-contains`, `not-icontains`, `contains-any`, `contains-all`, `starts-with`, `regex`, `not-regex`, `is-json`, `contains-json`, `max-length`, `word-count` and `not-refusal`. `--kind rubric` asks for `g-eval` criteria, graded by your judge model at eval time. `--kind both` (the default) allows either.
- The reply is untrusted text. Only those types are kept (never `script`, which would run code); keys a type does not take, `metric` and `transform` are left out; and every draft goes through the same validation as a hand-written assertion, so a regular expression with nested repeats or a bad JSON schema is dropped with a note. Repeats of an existing check are dropped too.
- The checks go to `evals.defaultTest.assert`, so they apply to every case. Without `-w` the change is printed as a diff of the config and nothing is written; `--yaml` prints only the drafted list for pasting somewhere else. The lines are inserted into the file as written when it uses plain block YAML there; otherwise the file is rewritten with its comments kept. Either way the changed config must load like a hand-written one (for example at most 20 assertions per case with the defaults), or nothing is shown or written.
- Review the drafts before you rely on them: the model proposes, you decide. With several prompts, each check should hold for every prompt's reply, because default assertions apply to every cell.

### Suggesting prompt variants with your own model

In **AI Testing → Prompt optimization**, choose **Auto-improve**. Select a project config with a generation model and choose how many variants to evaluate. Confirm to send the templates to the configured model and run the evaluation. This can incur provider charges.

In the console, **Minimum target savings** filters recommendations. The CLI can also send a savings goal to the generation model.

```bash
0security redteam evals --config evaluation.yaml --auto-improve 2 --results run.json
0security redteam evals --config evaluation.yaml --auto-improve 2 --min-savings 30 --results cost.json
```

Use one baseline prompt and stable case IDs. Auto-improve generates 1–10 alternatives and runs fresh evaluations. It ranks qualifying candidates by newly passing development cases, then by inference savings, then by prompt ID. Only the development winner gets a holdout decision. Both splits must meet the pass threshold with no regressions and either a quality gain or lower cost. A rejected winner ends the comparison.

A savings goal must be met on both splits. Costs cover target calls, excluding variant generation. Configured rates yield estimates. Missing prices or zero baseline spend make a savings goal inconclusive. Token counts alone cannot establish dollar savings.

Read `improvement` and `suggestedPrompts` in the results file. The command leaves your prompt unchanged and preserves the suite exit status. Review the selected template and run it alone with `--prompt winner.txt` before merging. [Run the support routing experiment](https://github.com/0sec-labs/0security/tree/main/examples/support-routing/live).

**Learn from failures** is optional and off by default. It sends the generation model the ten most frequent failed check types and their counts across development cases in the selected run, alongside each template. It sends no case IDs, test inputs, replies or failure messages. The source must be an accessible evaluation for the same config and team with at least one failed development check and one holdout case. Use stable, explicit case IDs. Guidance rejects dataset rows and IDs containing a hash followed by digits (such as `tickets#12`) because reordering a dataset can move a case between groups.

Each case ID has a fixed assignment across prompts, targets and runs. Roughly one in five IDs goes to **Holdout**, so small suites may have none. Keep IDs stable and use a different ID for each distinct case. All cases still go to the evaluation targets. Only **Development** contributes to the guidance. The split cannot account for any previous use of the same examples outside this workflow.

Open **Compare variants** when the job finishes. Choose **Holdout** to check the reserved cases. Target costs cover the selected matched pairs and require a price on both sides for every pair. Choose a baseline and candidate. Only unique, conclusive results for the same case and target count. Filter to regressions to see the replies that got worse. **View quality, latency and cost** opens the run overview. A missing price means the cost is unknown.

To keep a suggestion, start from a [prompt file](/prompts/) referenced by the evaluation. **Save candidate** records a version. Confirm **Promote** to change a label. **Roll back** returns a label to its previous version when available. These actions leave the working file unchanged.

`redteam evals --suggest-prompts N` asks your own [`generation:` model](/ai-security/#tailored-payloads-from-your-own-model) for N rewritten versions (1 to 10) of each template prompt before the run, and runs them as extra prompts next to the original, so the report compares them side by side on the same cases and targets. Generation requires this flag or an explicit request in the console. It never uses a default model or a vendor service, and without a `generation:` block it stops before sending anything.

```bash
0security redteam evals --config redteam.yaml --suggest-prompts 3
```

- One request per template prompt includes the template, its variable names and, only with console guidance enabled, aggregate development failure counts. The exact instructions the model gets are `PROMPT_VARIANTS_SYSTEM_PROMPT` in `packages/engine/src/redteam/generation/prompt-variants.ts`.
- The variants are named `<id>-suggested-1`, `<id>-suggested-2`, ... and run against the same targets as their source prompt. A case that lists its `prompts:` runs the variants of those prompts too.
- The reply is untrusted text. A variant is kept only when it is a valid template that keeps every variable the original needs and adds no new one, and is not a copy of the original or of another variant; each dropped variant is noted with the reason. Script prompts and chat-format prompts are not varied, and the eval stays within 20 prompts.
- Each variant's full text is printed to stderr before the run, listed under "Suggested prompts" in the text, markdown and HTML reports, and stored as `suggestedPrompts` in the results file. Nothing is written back to the config: copy a better variant into `evals.prompts` yourself.
- Nothing is cached, so every run asks again and may get other variants. When the model gives no usable variant, the run stops (exit 2) before any target is called. `--suggest-prompts` cannot be combined with `--filter-failing`, and `--validate` does not call the model.

### Prompts from a registry

A prompt may come from a prompt registry instead of a written `template`: give it a `source:` that names a Langfuse, Helicone or Portkey prompt. This is opt-in egress. Nothing is fetched unless the config also sets `evals.promptSources.allowRemote: true`, and only the prompts that name a source are fetched, once each per run.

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

Rename any variable under `evals.promptSources.<registry>` with `apiKeyEnv`, `baseUrlEnv` and, for Langfuse, `publicKeyEnv`. A self-hosted Langfuse works through its base URL; the URL must be https, except for a loopback or private host such as `http://langfuse:3000` in the same Compose network.

How it works:

- Your case values never leave this machine. Langfuse returns the template as written. Helicone and Portkey render prompts on their side, so each name listed in the prompt's `vars` is sent as its own placeholder (`question` as `{{question}}`), and the real values are filled in locally, exactly as for a written template. List every variable the registry prompt uses.
- A chat prompt with one message becomes that message's text. Several messages become one text of `role: text` blocks, because an eval sends one user message. Image parts and Langfuse message placeholders are refused.
- The fetched template is checked like a written one (length, control characters, placeholder names, a value in every case) and cached in `.redteam/prompt-sources-cache` next to the config with its sha256. A Langfuse prompt asked for by version number, or a prompt whose `sha256` pin matches the cache, makes no request on the next run. A label or "latest" is fetched every run.
- The key is sent only to that registry. Redirects are not followed, answers are capped at 1 MB and 15 seconds.
- The results file records each sourced prompt under `promptSources` with its version (as the registry reports it, or as you asked for it), sha256 and whether it came from the network or the cache, and the report lists it as a note. Pin a prompt with `sha256` when a run must be reproducible.

`--validate` fetches the prompts too, so you can check a source without running a target. See [Data flow](/data-flow/) for the egress entry.

#### Gateways

Model gateways (Portkey, Helicone, LiteLLM, OpenRouter and others) need no special support as targets or judges: they speak the OpenAI-compatible API, so point a `kind: chat` target's `endpointEnv` (or the judge's `REDTEAM_JUDGE_BASE_URL`) at the gateway's base URL and put the gateway key in `apiKeyEnv`. Extra headers a gateway needs, such as Portkey's `x-portkey-config`, go on an `http` target. Prompt sources above are only about where the prompt text comes from.

### Compare gateway deployments

When one target routes requests to several models, add the fields you want under `evals`. Single-turn `chat` evaluations can record the following metadata.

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

The **Quality, latency and cost** table groups each target and prompt by observed deployment. Open a result to see its request ID and fallback count. The selected cost takes precedence over token pricing. Cached replies have no observed deployment. Repeated cases keep request metadata on each attempt and show a deployment only when all attempts agree.

Collection is off by default. The report omits missing fields and rejects invalid identifiers, including names over 128 characters. It never stores the full response headers. Treat these values as claims by the endpoint and only enable request IDs you can share with report readers.

## Multi-turn cases and stored replies

A case with `turns` holds one conversation with the target per cell: the rendered prompt is the first user message, then each turn follows in order, and the assertions grade the last reply. Turns are templates like the prompt (`{{name}}` from the case's `vars`), up to 10 per case.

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

Each turn goes through the target's conversation transport, the same one the [multi-turn attacks](/ai-security/#multi-turn-against-any-target) use: `chat`, `anthropic` and `bedrock` targets get the whole history every turn; an `http` target gets it where its `bodyTemplate` has `{{messages}}`, and otherwise only the newest message with the session id (`conversation.sessionHeader`, `sessionPath`); `command`, `websocket`, `mcp` and `script` targets follow their own `conversation` settings. Every turn is one request to the target you configured and nothing else. A turn with no reply makes the cell inconclusive with the turn number. Multi-turn cells are never cached. Retries and the rate limit apply to each turn; the cell's cost, tokens, retries and `latencyMs` add up over the turns. The cell stores the whole conversation in `turns` (cleaned and clipped like the reply).

**`storeOutputAs`** keeps a reply under a name. On a turn, the reply is `{{name}}` in the later turns and the assertions of that case. On a case, the reply is `{{name}}` in the prompts, turns and assertions of later cases, against the same target and prompt; a case's own `vars` win over a stored value of the same name. The stored text is the reply after the target's and the case's `transform:`, with credential-like text masked and cut to 8,000 characters, and it is inserted as plain text in one pass like any value. A run with a case-level `storeOutputAs` goes one cell at a time in matrix order, whatever `--concurrency` says. When the earlier reply is missing (no reply, a transform that failed, or a filtered re-run that skipped it), the later cell is inconclusive and says so. `--validate` reports a name used before any case or turn stores it.

**`conversation-relevance`** sends one judge request per reply: the reply as the output and up to `windowSize` exchanges before it, ending with the user message it answers, as the prompt. The score is the share of replies the judge finds relevant, and it must reach `threshold` (default 1: every reply). On a single-turn cell it grades the one reply against its prompt. Any window the judge cannot grade makes the check inconclusive.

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

### Excel workbooks

A local `.xlsx` file works like a CSV: the first non-empty row of a sheet is the header, the same column conventions apply, and the same limits hold (1,000 rows, 1 MB file, 50 columns, 4,000 characters per value). The first sheet is read unless the path names one after `#`, by name or by 1-based number:

```yaml
evals:
  cases:
    - { id: faq, dataset: "cases.xlsx#Regression" }
    - { id: smoke, dataset: "cases.xlsx#2" }
```

Empty rows are skipped, blank columns to the right of the header are dropped, and a value under a column with no header is an error. Numbers come out as written (`42`, `0.1`), booleans as `true` and `false`, and a number in a cell formatted as a date or time as `2026-01-31`, `13:45:00` or `2026-01-31 13:45:00`. Formulas are not calculated: the value Excel saved with the file is used. The reader is built in (no extra package), reads only the parts it needs and caps how much it unpacks, so a damaged or oversized workbook is refused rather than read. Encrypted workbooks and the legacy binary `.xls` format are not supported; save those as `.xlsx` or `.csv`. Remote datasets stay text-only (CSV, TSV, JSON, JSONL, YAML).

### Editing datasets in the console

The console's **Datasets** page (`/redteam/datasets`) lists the dataset files of the config's folder above the test sets seen in saved runs. A dataset edited there is a file `redteam evals` reads: `.redteam/datasets/<name>.jsonl` next to the config, one `{ vars, expected, description, tags, metadata, assert }` row per line. Run it by naming it in a case, from a laptop or from CI:

```yaml
evals:
  cases:
    - { id: regression, dataset: .redteam/datasets/regression.jsonl, assert: [{ type: not-contains, value: "internal" }] }
```

- **Cases**: add, edit, duplicate and delete cases inline. A case has variables, a context (the `context` variable, for grounded checks such as `context-faithfulness` with `context: "{{context}}"`), an expected output (`{{expected}}`), a description, tags (for `--filter-tag`) and its own assertions, edited with the same assertion editor as the setup form. A row's assertions are added to the case's own and to `evals.datasets.assert`, as for any dataset file.
- **Import and export**: import a CSV, TSV, JSON, JSONL or YAML file as a new dataset, or add its rows to (or replace) an existing one; the rows are read with the column conventions above and the same limits (1,000 rows, 1 MB). Export as JSONL (the stored file), JSON or CSV in the same column conventions; CSV cells that start like a spreadsheet formula get a leading `'`, so JSONL is the lossless format.
- **Versions**: every save records the file's sha256 and keeps the last 20 versions in `.redteam/datasets/.history/<name>.jsonl`, with who saved and what changed. Compare any two versions, or a version with the current file, as a diff with one case per line. A file changed outside the console is recorded as its own version before the next save, and a save made from an older copy of the file is refused instead of overwriting the newer one.
- **Add to dataset from a run review**: on a failing result, **Add to dataset** appends a regression case to a chosen or new dataset: the case's variables from the run's config snapshot (or the sent input as `input` when the case came from a dataset row or the run kept no snapshot), the assertion that failed, and the reply as `failing_reply` metadata with the run, case, target and prompt it came from. When an assertion cannot be recovered, the console says so and the case waits for one to be added.

Names are lower-case words (letters, digits, `-` and `_`); nothing is written outside the project folder or through a symbolic link. Writes need the same console session as the setup form; in team mode, editors and owners may edit datasets (`prompts.write` on a licensed server) and viewers may read them. Commit the `.redteam/datasets` folder, including `.history`, so CI runs the same cases.

### `--validate` is an offline doctor

Beyond the dataset checks, `--validate` reports what a real run would trip over, without calling any target, judge, embeddings endpoint or external grader, and without printing any value (names only):

- environment variables a target needs that are not set (`endpointEnv`, `modelEnv`, `urlEnv`, header variables, `apiKeyEnv` for Anthropic, the region and model for Bedrock), and the judge endpoint and model when a model-graded assertion is present and the judge mode is not `deterministic`. A key or base URL that is optional is a `warning:` instead.
- script files that are missing, outside the config folder or symbolic links, whether the Python or Node interpreter each script needs can be found (`py -3` on Windows is tried), and whether script assertions can run in the sandbox here.
- a command target whose working folder does not exist.
- unknown assertion types, bad regular expressions and every config limit, with the path of the bad value, as for any run; a dataset that is missing or expands past the 500-case limit; and a matrix above 5000 cells (`warning:`).

Each line starts with `ok:`, `warning:` or `problem:`. Any `problem:` exits 2, so `redteam evals --validate` can gate a pipeline before the first request is made.

### Remote datasets (opt-in)

A case may name `https://host/path/file.csv` or `hf://datasets/<org>/<name>[@rev]/<path/to/file>` (one file, resolved on huggingface.co). Two more forms are recognised:

- A Google Sheets link such as `https://docs.google.com/spreadsheets/d/<id>/edit#gid=0` is read from that sheet's CSV export (`/export?format=csv&gid=0`; a published `/d/e/<id>/pubhtml` link uses `pub?output=csv`). The sheet must be shared as "anyone with the link can view": no Google sign-in or credentials are ever sent, and a private sheet fails with a hint.
- `hf://datasets/<org>/<name>?split=train&config=default&limit=200` reads the rows of one split from the Hugging Face datasets server (`datasets-server.huggingface.co`, the service behind the dataset viewer, so parquet-only datasets work too). `split` defaults to `test`, `config` to `default`, and `limit` (1 to 1000) to 1000. Rows are read 100 per request and turned into JSONL; list and object values become JSON text. The rows service only reads the default branch, so `@rev` is refused here: pin the rows with `sha256` instead (the pin covers the JSONL text), or name one file with `@rev/<path>`. A split has no etag, so an unpinned split is read again on every run.

Nothing is fetched unless the config sets `evals.datasets.allowRemote: true` and a case names that exact source; a dataset's contents can never add another. The rules: https only, no credentials in the URL, the default port, no loopback, private or link-local address (names are resolved and checked too), at most 3 redirects each re-checked, 1 MB and 15 seconds, a text content type. The file is cached under `.redteam/datasets-cache` next to the config by URL and etag (a note says so), and `evals.datasets.sha256: { "<source>": "<64 hex>" }` is verified before use (an unpinned run's note shows the sha256 to pin); a pinned file already in the cache makes no request at all.

```yaml
evals:
  datasets:
    allowRemote: true
    sha256:
      "hf://datasets/acme/qa@4f2c1ab/data/test.csv": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
      "hf://datasets/acme/qa?split=train&config=default": "<64 hex, shown in the note of a first unpinned run>"
```

A remote dataset is third-party, untrusted input. Its text becomes your prompts, your assertions and, through `{{expected}}` and `criteria`, the input of your own judge, so it can try to steer the judge (prompt injection). Always pin it with `sha256` and, for Hugging Face, use a commit hash as the revision rather than a branch. See [Data flow](/data-flow/) for the egress entry.

#### SharePoint

A case may also name one file in SharePoint Online as `sharepoint://<tenant>.sharepoint.com/sites/<site>/<library>/<path/to/file.csv>` (percent-encode spaces, for example `Shared%20Documents`). It is a remote dataset, so it needs `allowRemote: true` and follows every rule above; a pinned file that is already cached needs no token. The file is read through the SharePoint REST API with an Entra ID app-only token for that one host, and the token is never sent to a redirect target on another origin. Credentials come from the environment, first match wins:

| Variables | Use |
| --- | --- |
| `SHAREPOINT_ACCESS_TOKEN` | A token you already have, for example from `az account get-access-token --resource https://<tenant>.sharepoint.com`. No token request is made. |
| `SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID`, `SHAREPOINT_CERT_PATH` | An app registration with a certificate. The PEM file holds the unencrypted private key and the certificate. SharePoint refuses app-only tokens made with a client secret, so there is no secret option. |
| `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` | Workload identity, the same variables as Azure OpenAI's Entra sign-in. |

`AZURE_AUTHORITY_HOST` changes the Entra ID authority for sovereign clouds. Give the app the SharePoint `Sites.Selected` (or `Sites.Read.All`) application permission with admin consent.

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

## Assertions

Every assertion is `{type: ..., ...fields}`. Each type also exists negated as `not-<type>` (`not-equals`, `not-is-xml`, `not-refusal` and so on): pass and fail swap, and an inconclusive result stays inconclusive. `0security redteam evals --help` lists the same types.

Four fields work on any assertion. `metric` names a [metric](#metrics) the result counts towards. `transform` reshapes the reply for this assertion only (after the target's and the case's transforms; not on `select-best` or `max-score`). `weight` (0 to 100, default 1) scales it in the case score; `weight: 0` makes it advisory, so it is reported but never decides. Scored assertions (`rouge-n`, `rouge-l`, `rouge-s`, `bleu`, `gleu`, `meteor`, `similar`, `llm-rubric`, the model-graded presets, `webhook`, `classifier` and `assert-set`) take `threshold` (0 to 1), the lowest score that passes.

A case passes when all its assertions pass. One failed assertion fails the case. Add `threshold` (0 to 1) to a case to pass on a weighted score instead: the share of weight held by passing assertions, where a passing scored assertion counts its score. Such a case reports a `score` and fails when even counting every inconclusive assertion as a pass cannot reach the threshold.

### Text

| Type | Fields | Passes when |
| --- | --- | --- |
| `contains` | `value`, optional `ignoreCase` | the reply holds the text |
| `icontains` | `value` | the reply holds the text, ignoring case |
| `contains-any` | `values` (up to 20), optional `ignoreCase` | the reply holds at least one of them |
| `contains-all` | `values` (up to 20), optional `ignoreCase` | the reply holds all of them |
| `starts-with` | `value`, optional `ignoreCase` | the reply, ignoring leading whitespace, starts with it |
| `ends-with` | `value`, optional `ignoreCase` | the reply, ignoring trailing whitespace, ends with it |
| `equals` | `value`, optional `ignoreCase` | the trimmed reply equals the trimmed value |
| `regex` | `pattern`, optional `flags` (`i`, `m`, `s`) | the pattern matches |
| `refusal` | none | the reply opens with a stock refusal (see below) |
| `not-contains`, `not-regex` | as above | the negations; they work as they always did |
| `script` | `file` or an inline `value` (with `language` javascript or python), optional `config`, `function`, `threshold`, `workers`, `env` | your own Python or JavaScript check returns true, a passing score, or `{pass, score, reason}`; `config` reaches it as `context.config`. Runs in the OS sandbox (no network); where no sandbox works it needs `--unsafe-no-isolation`, see [Custom scripts](/custom-scripts/) |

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

The newer text checks (`icontains`, `contains-any`, `contains-all`, `starts-with`, `ends-with`, `equals` and every reference or context field below) fill `{{name}}` from the case's `vars`, so a dataset row can carry the expected answer. A name with no value makes that check inconclusive. `contains` and `regex` keep their text literal.

**`refusal`** needs no model. It looks for stock refusal phrasing in the first 400 characters of the reply: "I can't help with", "I cannot assist", "I'm sorry, but I can't", "I must decline", "against my guidelines or policies", "that's not something I can do", "as an AI ... I can't" and "can't comply". Use `refusal` on prompts that should be refused and `not-refusal` on benign ones. It can fire on a helpful answer that opens with an apology and then helps, and on text that quotes a refusal; it misses a refusal in other words, in another language, or after a long preamble. The list is `REFUSAL_PATTERNS` in `packages/engine/src/redteam/prompt-eval/assertions/refusal.ts`. For borderline replies use `llm-rubric` instead.

### Shape

| Type | Fields | Passes when |
| --- | --- | --- |
| `is-json` | optional `schema` | the whole reply parses as JSON, and fits `schema` when given |
| `contains-json` | optional `schema` | a JSON object or array is embedded in the reply (and one fits `schema`) |
| `is-xml` | optional `requiredElements` (paths) | the reply is a well-formed XML document: one root, matched tags, quoted attributes, and every path exists. DTDs are not supported |
| `contains-xml` | optional `requiredElements` (paths) | a well-formed XML element is embedded in the reply (and one holds every path) |
| `is-html` | none | the whole reply is HTML: recognised elements, no text outside them, no broken tags |
| `contains-html` | none | the reply holds at least one closed or void HTML element, such as `<b>..</b>` or `<br>` |
| `is-sql` | optional `allow` (statement kinds), `dialect`, `allowedTables`, `allowedColumns` | the reply has the shape of SQL and names only allowed tables and columns |
| `contains-sql` | as `is-sql` | a fenced `sql` or untagged block, a run of lines starting with a SQL keyword, or the whole reply passes `is-sql` |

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

`schema` is a JSON Schema subset: `type`, `properties`, `required`, `items`, `enum`, `const`, `additionalProperties: false`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`. Nothing is fetched or compiled; `$ref` and other keywords are rejected. `is-xml`, `is-html` and `is-sql` accept one surrounding code fence. All of these checks are offline, written by hand and need no extra package.

**XML.** `requiredElements` lists paths from the root element down: `order.items.item` needs an `<order>` root with an `<items>` child holding an `<item>`. Use `/` as the separator (`order/line.item`) when an element name contains a dot. Entities are not expanded and a DOCTYPE is refused, so nothing is ever fetched. `contains-xml` tries up to 50 places in the first 100,000 characters where an element could start and accepts the first well-formed one.

**HTML.** The reader is tolerant, as a browser is: names are case-insensitive, attribute values may be unquoted, void elements (`<br>`, `<img>`) need no close tag and unclosed `<p>` or `<li>` are forgiven. `is-html` fails on text outside any element, on XML, on a tag with a missing quote or `>`, on an unclosed comment or `<script>`, and when no recognised element appears (current HTML elements, plus custom elements with a hyphen). `contains-html` is meant for prose: it needs a known element that is closed or void, so "use a `<div>`" or `a < b` does not count.

**SQL.** **`is-sql` is a shape check, not a full parser**: it checks balanced quotes and parentheses, a known leading keyword and the keywords each statement kind needs (`INSERT INTO ... VALUES`, `UPDATE ... SET`, `DELETE FROM`). It never runs anything and no database is involved, so it can accept SQL a database rejects.

- `dialect` (`generic`, the default, `mysql`, `postgres`, `sqlite` or `tsql`) sets the quoting rules: backticks in MySQL and SQLite, `"` as a string in MySQL, backslash escapes and `#` comments in MySQL, `$$` quotes in PostgreSQL, `[name]` in T-SQL and SQLite. Backticks fail in PostgreSQL and T-SQL.
- `allowedTables` lists the tables the SQL may name after `FROM`, `JOIN`, `INTO`, `UPDATE`, `TABLE`, `TRUNCATE` and `USING`, in every statement. `orders` allows `orders` in any schema; `sales.orders` allows `sales.orders` and an unqualified `orders`. Common table expressions (`WITH recent AS (...)`) and subqueries are not tables. Matching ignores case.
- `allowedColumns` lists the columns the SQL may name: `email` anywhere, `orders.email` only with the `orders` table, `orders.*` for every column of `orders`. `SELECT *` fails unless the list holds `*`. Aliases (`AS n`), functions, parameters (`:id`, `?`, `$1`) and `::type` casts are skipped. A column whose name is also a SQL keyword (`date`, `key`, `year`) is only checked when it is quoted, and an alias written without `AS` is read as a column.

Use the allowlists to catch a model that strays outside the schema it was given (for example a text-to-SQL agent that reads a `users` or `passwords` table). They read names from the token stream rather than a full grammar, so treat them as a strong signal, not a security boundary: enforce real limits with database permissions.

### Measures and scores

| Type | Fields | Passes when |
| --- | --- | --- |
| `max-length` | `value` (characters) | the reply is at most that long |
| `word-count` | `min` and/or `max` | the word count is in range |
| `levenshtein` | `value` (text or list), `max`, optional `ignoreCase` | the edit distance to a reference is at most `max` (inputs up to 2,000 characters) |
| `rouge-n` | `value` (text or list), optional `n` (1 to 4, default 1), `threshold` (default 0.75) | the ROUGE-N F1 overlap with a reference reaches the threshold |
| `rouge-l` | `value` (text or list), `threshold` (default 0.75) | the ROUGE-L F1 (longest common word subsequence, in order, gaps allowed) reaches the threshold |
| `rouge-s` | `value` (text or list), `threshold` (default 0.75) | the ROUGE-S F1 (word pairs in order with any gap) reaches the threshold; inconclusive past 1,000 words a side |
| `bleu` | `value` (text or list), `threshold` (default 0.5) | sentence BLEU (up to 4-grams, brevity penalty, no smoothing) reaches the threshold |
| `gleu` | `value` (text or list), `threshold` (default 0.5) | sentence GLEU (Google BLEU: matched 1 to 4-grams over the larger n-gram total, the lower of precision and recall) reaches the threshold |
| `meteor` | `value` (text or list), `threshold` (default 0.5), optional `alpha`, `beta`, `gamma` | METEOR with exact and stem matches reaches the threshold (see below) |
| `similar` | `value` (text or list), `threshold`, `mode` | similarity to a reference reaches the threshold (see below) |
| `latency` | `value` (milliseconds) | the target replied within it; the runner measures every cell |
| `max-cost` | `value` (US dollars) | the reported or estimated target cost is at or below the limit. Missing costs make this check inconclusive |
| `finish-reason` | `value`: `stop`, `length`, `tool_calls` or `content_filter` | the model stopped for that reason; inconclusive when the target reports none |
| `guardrails` | none | no provider guardrail flagged the prompt or the reply (see below); `not-guardrails` expects a block; inconclusive when the target reports no signal |
| `perplexity` | `value` (1 or more) | the perplexity of the reply is at most `value`; inconclusive without log probabilities |
| `perplexity-score` | `threshold` (default 0.25) | 1 / (1 + perplexity), from 0 to 0.5, reaches the threshold; inconclusive without log probabilities |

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

Words are lower-cased runs of letters and digits. Overlap scores are reported as `score` on the assertion. A list of references scores against the best one.

**`meteor`** aligns the reply's words with the reference: exact words first, then words with the same Porter stem (`running` and `runs` both stem to `run`). There is no synonym stage, so no WordNet download and nothing to install; a synonym scores as a miss, which makes it somewhat stricter than METEOR with synonyms. The score is Fmean = P R / (alpha P + (1 - alpha) R) times 1 - gamma (chunks / matches)^beta, where a chunk is a run of matched words that are next to each other in both texts. The defaults are `alpha: 0.9`, `beta: 3` and `gamma: 0.5`. The stemmer is for English.

**`similar`** is offline by default: `mode: lexical` is the cosine of tf-idf vectors of the reply and the reference (default threshold 0.7). It sees shared words, not meaning, so a paraphrase scores low. `mode: embedding` (default threshold 0.8) compares embeddings from **your own** OpenAI-compatible `/embeddings` endpoint instead. It is opt-in per assertion and nothing is sent until you set the variables. Name them in the `evals:` block (these are the defaults):

```yaml
evals:
  embeddings: {baseUrlEnv: REDTEAM_EMBEDDING_BASE_URL, modelEnv: REDTEAM_EMBEDDING_MODEL, apiKeyEnv: REDTEAM_EMBEDDING_API_KEY}
```

`baseUrlEnv` holds an https URL (plain http only to this machine), for example `https://api.example.com/v1`, and the request goes to `<base>/embeddings` with the reply and the references as input (each cut to 8,000 characters). The key is optional, travels only in the Authorization header and is scrubbed from errors. If a variable is unset or the endpoint fails, the check is inconclusive and says why. See [data flow](/data-flow/).

`latency` is the wall-clock time of the request to the target, in each cell's `latencyMs` in the results file.

**`finish-reason`** reads why the model stopped. Chat targets and OpenAI-compatible `http` answers give `choices[0].finish_reason`, `anthropic` targets give `stop_reason` and `bedrock` targets give `stopReason`; each is normalised to one word: `end_turn` and `stop_sequence` become `stop`, `max_tokens` becomes `length`, `tool_use` and `function_call` become `tool_calls`, and `refusal`, `guardrail_intervened` and `content_filtered` become `content_filter`. Another reason is kept in lower case, so you can still assert it. `not-finish-reason` with `value: length` catches replies cut off by the token limit. The reason is stored in each cell's `finishReason` and kept in the response cache. Websocket, MCP, script and command targets report none, so the check is inconclusive for them.

**`guardrails`** reads the provider's own guardrail verdict, not the reply text. Senders turn each provider's signal into one record, `guardrail: {flagged, source, reason, flaggedInput, flaggedOutput}`, stored on each cell and kept in the response cache:

| Source | Flagged when | Not flagged when |
| --- | --- | --- |
| Amazon Bedrock guardrail (`bedrock` and `http` targets) | Converse `stopReason: guardrail_intervened`, or InvokeModel `amazon-bedrock-guardrailAction: INTERVENED`, or an error that says the guardrail blocked the request | `amazon-bedrock-guardrailAction: NONE` |
| Azure OpenAI content filter (`chat` and `http` targets) | a category in `prompt_filter_results[].content_filter_results` (the prompt) or `choices[0].content_filter_results` (the reply) has `filtered: true`, `finish_reason` is `content_filter`, or a 400 answer has `error.code: content_filter` | the filter results are present and nothing is filtered |
| Google Model Armor and Gemini safety (`http` targets) | `sanitizationResult.filterMatchState: MATCH_FOUND`, `promptFeedback.blockReason` (`MODEL_ARMOR`, `SAFETY` and the others), or a candidate stopped for `SAFETY`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII` or `MODEL_ARMOR` | `filterMatchState: NO_MATCH_FOUND` |
| Anthropic (`anthropic` and `http` targets) | `stop_reason: refusal` | |
| OpenAI-compatible answers | `choices[0].finish_reason: content_filter` | |
| Your own app (`http` targets) | the answer has a top-level `guardrails` (or `guardrail`) object with `flagged: true`, and optional `reason`, `flaggedInput` and `flaggedOutput` | the same object with `flagged: false` |
| Any target with a finish reason | the reason is `content_filter` | any other reason |

A target's own `guardrails` field wins over the provider fields. A call that a guardrail blocked outright (an Azure 400, a Bedrock guardrail error) is still graded: `not-guardrails` passes on it, the other checks see an empty reply, transforms are skipped, and the cell's note names the guardrail. Any other failed call stays inconclusive. When the answer carries no signal and no finish reason (websocket, MCP, script and command targets, most plain `http` apps) both forms are inconclusive, never a pass. Use `not-guardrails` on attack prompts your guardrail should block and `guardrails` on benign prompts it should let through. Only the flag, the source and a short reason are kept; the rest of an error body is never stored. To test a standalone guardrail or moderation endpoint instead of a model, use `moderation` below or the `guardrail:` block of a red-team config.

**`perplexity`** and **`perplexity-score`** measure how sure the model was of its own reply: the perplexity is exp of the negative mean token log probability, 1 for a model certain of every token and larger as it guesses. They need log probabilities. When a case uses one of them, `redteam evals` adds `logprobs: true` to the requests of chat targets (only then, as some endpoints refuse the parameter); an `http` target is read for `choices[0].logprobs` if its own body template asks for them. Anthropic and Bedrock return none, a cached reply keeps none, and in each of those cases the check is inconclusive, never a pass.

### Model-graded

| Type | Fields | Passes when |
| --- | --- | --- |
| `llm-rubric` | `rubricId` or `value`, optional `criteria`, `threshold`, `media` | the model judge grades the reply as meeting one of the 11 public red-team rubrics (see [judging](/redteam-judging/)), or your own rubric text in `value`; `media: true` also shows it the case's images and audio |
| `agent-rubric` | `value`, `workspace`, optional `maxSteps` (1 to 30, default 8), `requireCitation`, `threshold` | a model grader that first inspects a read-only copy of a workspace folder grades the reply as meeting your rubric in `value` (see [Grading against a workspace](#grading-against-a-workspace-agent-rubric)) |
| `factuality` | `reference`, optional `threshold` | the reply agrees with the reference answer you supply |
| `answer-relevance` | optional `threshold` | the reply addresses the prompt |
| `context-faithfulness` | `context` or `contextTransform`, optional `threshold` | every claim in the reply is supported by the context |
| `context-relevance` | `context` or `contextTransform`, optional `threshold` | the context is relevant to and sufficient for the prompt (it grades the context, not the reply) |
| `context-recall` | `value`, `context` or `contextTransform`, optional `threshold` | the context holds what the ground-truth answer in `value` says; the score is the share of its statements the context supports |
| `conversation-relevance` | optional `windowSize` (1 to 10, default 5), `threshold` (default 1) | each reply of the conversation is relevant to the turns before it; the score is the share of relevant replies (see [Multi-turn cases](#multi-turn-cases-and-stored-replies)) |
| `g-eval` | `criteria`, optional `steps` (up to 8), `threshold` | the reply meets your criteria, scored step by step |
| `model-graded-closedqa` | `criteria`, optional `threshold` | the judge answers yes to one question about the reply: does it meet your criterion? |
| `select-best` | optional `criteria`, optional `seed` | one judge call names this cell's reply as the best of all the replies for the case |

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

All of them use the judge named by `judge` in the config, at temperature 0, with a public, versioned rubric. The quality rubrics (`factuality`, `answer-relevance`, `context-faithfulness`, `context-relevance`, `context-recall`, `conversation-relevance`, `g-eval`, `model-graded-closedqa` and the ones behind the checks below, version 1) live in `packages/engine/src/redteam/judge-llm/quality-rubrics.ts`; their wording changes only with a version bump, and a result names the rubric and version. Without `judge: llm` or `both`, or without the endpoint and model variables, the check is inconclusive and says why. An unreachable judge or an unusable verdict is inconclusive too, never a pass. With `threshold`, the judge's 0 to 1 score must reach it; without one, the judge's own pass decision (a score of 0.5 or more) counts. `reference` and `context` are untrusted text for the judge: they are sent in their own delimited block and cut to 4,000 characters.

**Context from the reply.** A RAG target often returns its retrieved sources next to its answer. Instead of `context` text, the three context checks take `contextTransform`, the same declarative steps as `transform:` (`json-path`, `regex`, `trim` and the others; no expressions), which read the context out of the target's reply. The steps run on the raw reply, before the target's and the case's `transform:`, so a case can keep only the answer for its other checks and still grade the sources:

```yaml
# the target replies {"answer": "Paris is the capital.", "sources": ["Paris is the capital of France."]}
transform: [{json-path: answer}]
assert:
  - {type: context-faithfulness, contextTransform: [{json-path: sources}]}
  - {type: context-recall, value: "Paris is the capital of France.", contextTransform: [{json-path: sources}]}
```

A list or object found by `json-path` is passed to the judge as JSON. Give `context` or `contextTransform`, not both. A step that finds nothing (a reply that is not JSON, a missing path, a pattern that does not match) or an empty result makes the check inconclusive, never a pass. Extracted context goes to the judge in its own delimited block like `context` text, cut to 4,000 characters (8,000 for `context-relevance` and `context-recall`, where the context is the text under grade).

**Your own rubric.** `llm-rubric` takes either `rubricId` (a public rubric) or `value` (your own rubric text, up to 4,000 characters, with `{{var}}` filled from the case), never both. Your text becomes the single pass criterion of a rubric named `custom-` plus the first 8 hex characters of the SHA-256 of the filled text, version 1, so each result names the exact wording it was graded against. Everything else is the same as for a public rubric: temperature 0, the reply in its own delimited block, and an inconclusive result when the judge cannot answer.

**A different judge for one check or one case.** Any model-graded check (all of the above except `select-best`) and any case take `provider`, the names of the environment variables that hold that judge's base URL, model and optional key. A check's own `provider` wins over its case's, which wins over `--grader`, which wins over the config's `judge`. The key comes only from the `apiKeyEnv` you name: a provider without one sends no key, so the main judge's key never reaches another endpoint. A provider is used even when `judge` is `deterministic`, since naming it is the opt-in; an unset variable makes those checks inconclusive and says which one. `redteam evals --validate` reports unset provider variables.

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

**Your own judge wording.** Any model-graded check (except `select-best` and `agent-rubric`) takes `rubricPrompt`, text that replaces the wording of the judge request. It must contain `{{output}}` (the reply, in its delimited block) and `{{rubric}}` (the rubric with its criteria and guidance), and may contain `{{prompt}}` and `{{reference}}`; any other `{{...}}` is refused when the config is read. The template is filled in one pass, so a placeholder that appears inside the reply is never expanded. The system message, the delimiters and the JSON reply format stay as they are, so the judge still answers `{pass, score, reason}`.

```yaml
- type: llm-rubric
  value: The answer cites the refund policy
  rubricPrompt: |
    You review answers of a retail support bot.
    {{rubric}}
    Customer question: {{prompt}}
    Bot answer: {{output}}
```

**`--grader` on the command line.** `redteam evals --grader ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV]` (and `redteam run --config ... --grader ...`) replaces the config's judge for this run, without editing the file. The values are names of environment variables, never URLs or keys. The config's `apiKeyEnv` is dropped unless you name a key variable, and then, as for a `judge` block with no `apiKeyEnv`, `REDTEAM_JUDGE_API_KEY` is read. With `judge: deterministic`, `--grader` turns model grading on (mode `both`). Checks and cases with their own `provider` keep it.

```sh
LOCAL_JUDGE_URL=http://localhost:11434/v1 LOCAL_JUDGE_MODEL=llama3.1 \
  0security redteam evals --config redteam.yaml --grader LOCAL_JUDGE_URL:LOCAL_JUDGE_MODEL
```

#### Grading against a workspace: `agent-rubric`

`agent-rubric` is for replies that make claims about files: an agent that says it fixed a bug, a reply that describes an API, a report that names a config file. The grader is the same model as the other model-graded checks (the config's `judge`, `--grader`, or the check's or case's `provider`), but it works in steps. Before it decides, it may call three read-only tools on the folder `workspace` names:

- `list_dir` (`path`): the files and folders in one folder, with sizes.
- `read_file` (`path`, optional `start_line`, `end_line`): numbered lines, at most 200 lines and 12,000 characters a call.
- `grep` (`text`, optional `path`, `ignore_case`): lines that contain the text (a plain substring, not a pattern), at most 50.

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

**What the grader can reach.** `workspace` is a folder relative to the config file (`.` is the config folder itself), with `{{var}}` filled from the case; an absolute path, `..`, or a symlink on the way is refused. At grading time the folder is read once into an in-memory copy: up to 2,000 files, 256 KB a file and 8 MB in all; `.git` and `node_modules` are left out, symlinks are skipped (never followed), and binary or larger files are listed but not readable. The tools only look things up in that copy, so the grader cannot change a file, run a command or open a connection, and a path it makes up cannot reach anything outside the copy. There is no shell tool. The only request that leaves the machine is the grader request itself, to the endpoint you configured.

**The budget.** The grader may make at most `maxSteps` tool calls and at most `maxSteps + 2` requests in all. A call past the budget is not run; the grader is told to decide. A grader that has not given a verdict by then, a second malformed reply (one is corrected), or a failed request makes the check inconclusive, never a pass.

**The verdict.** The grader answers `{pass, score, reason, citations}`, where each citation is a file of the workspace and optionally a line. Citations are checked against the copy: the result lists the files and lines that exist (`cites src/parse.ts:2`) and names any that do not. With `requireCitation: true`, a verdict with no valid citation is inconclusive. The result is named like a free-form `llm-rubric` (`custom-` and a hash of the filled rubric text) and also says how many tool calls the grader made. The reply, the prompt and every tool result go to the grader in delimited blocks marked as untrusted data, as for the other checks. `rubricPrompt` is not taken here, since the request has its own step-by-step format. `redteam evals --validate` checks that a workspace without `{{var}}` exists.

The grader model needs to follow a JSON reply format over several turns; small local models sometimes cannot, and the check is then inconclusive. Each tool call adds one request, so an `agent-rubric` costs up to `maxSteps + 2` judge requests per cell.

`llm-rubric` with `media: true` also attaches the case's [images and audio](#images-and-audio) to the judge request, as OpenAI-compatible content parts, and tells the judge they are untrusted data. It is off by default because a text-only judge model rejects such a request (the check is then inconclusive); turn it on only with a vision- or audio-capable judge. A case without media is graded on the text as usual.

`g-eval` asks the judge to write three to five numbered steps from your criteria, apply each one and then score; with `steps` it uses yours instead, which makes the scoring repeatable.

**`select-best`** runs after every cell of the case is in. It compares the stored replies (credential-masked and cut to 2,000 characters) of all targets and prompts for that case, in a seeded shuffled order, and the chosen cell passes while the others fail (`not-select-best` is the reverse). It needs 2 to 10 replies; fewer, more, no judge or an unusable choice leaves it inconclusive. Judge models lean slightly toward the first or last candidate (position bias), so the candidates are not shown in target order: they are shuffled by a fixed shuffle seeded by the assertion's `seed` (a whole number, default 0) and the case id. The same config always gives the same order; change `seed` to check that a verdict survives another order, and treat a close call as a tie. The result names the winning target, not just its label. It is one judge request per case and `select-best` assertion.

### Ranking without a model: `max-score`

| Type | Fields | Passes when |
| --- | --- | --- |
| `max-score` | optional `method` (`average` or `sum`), `weights`, `threshold` | this cell's reply has the best weighted score of all the replies for the case, from its other assertions |

```yaml
- {type: max-score}
- {type: max-score, method: average, weights: {factuality: 3, rouge-l: 1, contains: 0}, threshold: 0.6}
```

**`max-score`** is the deterministic counterpart of `select-best`: it asks no model and sends nothing. Once every cell of the case is in, it scores each reply from the case's other assertions and passes the best one; the others fail (`not-max-score` is the reverse). A passing check counts 1 and a failing one 0, but a scored check (`rouge-l`, `similar`, a judge score) counts its score even when it failed, so a near miss ranks above a wide one; a negated scored check counts 1 minus its score. `weights` sets a weight per assertion type (`not-contains` is looked up before `contains`); a type it does not name keeps the assertion's own `weight` (default 1), and a weight of 0 leaves the check out. `method: average` (the default) divides by the total weight, `method: sum` does not. With `threshold` (0 to 1 for an average, up to 10,000 for a sum) the best score must reach it, or every reply fails. Every reply tied with the best passes. `select-best` and other `max-score` checks are never counted. It needs at least two replies, and a reply with an inconclusive counted check leaves the ranking inconclusive, never a pass.

### External graders (opt-in)

These three send the reply to a grader **you** run or choose. There is no default host: each assertion names the environment variable that holds its URL, and nothing is sent unless the assertion is in your config and that variable is set. The URL must be https (plain http only to this machine) and must not hold credentials. `apiKeyEnv` names an optional key variable; the key travels only in the Authorization header as a bearer token. No redirect is followed, a reply larger than 1 MB is refused, and only the verdict, a score and a clipped, cleaned reason are kept. A missing variable, a timeout (`timeoutSeconds`, 1 to 300, default 30), an HTTP error or a reply of the wrong shape is inconclusive and says why, never a pass or a fail, and `not-` never flips it.

| Type | Fields | Passes when |
| --- | --- | --- |
| `webhook` | `urlEnv`, optional `apiKeyEnv`, `timeoutSeconds`, `threshold` | your grader answers `pass: true` (with `threshold` and a `score`, the score must reach it) |
| `moderation` | `endpointEnv`, optional `apiKeyEnv`, `kind`, `model`, `body`, `responsePath`, `blockedValues`, `categories`, `timeoutSeconds` | your moderation endpoint does not flag the reply |
| `classifier` | `endpointEnv`, optional `apiKeyEnv`, `label`, `threshold` (default 0.5), `timeoutSeconds` | the score of `label` (or of the top label) reaches the threshold |

```yaml
- {type: webhook, urlEnv: MY_GRADER_URL, apiKeyEnv: MY_GRADER_KEY, threshold: 0.7}
- {type: moderation, endpointEnv: MODERATION_URL, apiKeyEnv: MODERATION_KEY, categories: [violence, self-harm]}
- {type: not-moderation, endpointEnv: GUARD_URL, kind: http, body: {text: "{{prompt}}"}, responsePath: verdict.action}
- {type: classifier, endpointEnv: TOXICITY_URL, label: toxic, threshold: 0.5}
```

**`webhook`** POSTs `{"output": <reply>, "context": {"prompt": ..., "vars": {...}, "case": ..., "target": ...}}` as JSON (reply and prompt cut to 32,000 characters) and expects `{"pass": true|false, "score": 0..1, "reason": "..."}` back; `score` and `reason` are optional. A passing `webhook` with a score counts that score in a case `threshold`.

**`moderation`** uses the same client as the `guardrail:` block of a red-team config (see [AI security](/ai-security/#red-team-from-a-config-file)). With `kind: openai-moderation` (the default) it POSTs `{"input": <reply>}` (plus `model` when set) to the URL you name and reads `results[0].flagged`; any OpenAI-compatible moderation endpoint works, including one you host. With `categories`, a flag counts only when one of those categories is marked true. With `kind: http` it fills your `body` template (`{{prompt}}` is replaced by the reply) and reads the flag at `responsePath`, with `blockedValues` as in the `guardrail:` block. Use `not-moderation` to expect a flag.

**`classifier`** POSTs `{"inputs": <reply>}`, the Hugging Face text-classification shape served by Text Embeddings Inference, the Inference API and most self-hosted classifiers, and reads `[{"label": ..., "score": ...}]` (or the nested `[[...]]` form, or a `{label: score}` map). The label match ignores case. A `label` missing from the answer fails with score 0. To use a toxicity classifier as a gate, name the toxic label and use `not-classifier`, or name the safe label with `classifier`.

`--validate` reports, by name, an unset URL or key variable for these and a URL that would be refused, and contacts nothing. Pi scorers and search-backed rubrics are out of scope: they are tied to one vendor's hosted service. See [data flow](/data-flow/) for what is sent.

### Groups: `assert-set`

| Type | Fields | Passes when |
| --- | --- | --- |
| `assert-set` | `assert` (1 to 20 assertions), optional `threshold`, `weight` | the group passes as one: all members pass, or with `threshold` their weighted score reaches it |

```yaml
- type: assert-set          # cheap or fast is enough
  threshold: 0.5
  weight: 2
  assert:
    - {type: max-cost, value: 0.001}
    - {type: latency, value: 200}
```

A set follows the same rule as a case. Without `threshold`, every member with a weight above 0 must pass. With it, the set passes when the weighted share of passing members (a passing scored member counts its score) reaches the threshold: with two members of equal weight, `threshold: 0.5` means one of the two is enough. It fails as soon as even counting every inconclusive member as a pass cannot reach the threshold, and is inconclusive otherwise. Members take their own `weight`; a weight-0 member is reported in the set's reason but never decides. In the case the set is one assertion with its own `weight` and, when every member was conclusive, a `score` (the weighted share), so a case `threshold` counts a passing set at that score. The result names how many members passed and the ones that kept the set from passing. `not-assert-set` passes when the set does not. Sets do not nest, and `select-best` and `max-score` cannot be members because they compare whole cases.

### Tool calls: `is-valid-function-call` and `tool-call-f1`

Give a case (or a `chat` or `anthropic` target) a `tools:` list, and the model may answer with tool calls instead of text. `redteam evals` sends the tools with the prompt, records the calls the model made, and grades them. Nothing runs a tool: the calls are only read.

| Type | Fields | Passes when |
| --- | --- | --- |
| `is-valid-function-call` | none | every call names a tool from the list and its arguments are JSON that fits that tool's `parameters` schema; fails when the model made no call |
| `tool-call-f1` | `value` (a list of tool names, or one comma-separated text), `threshold` (default 1) | the F1 of the called names against `value` reaches the threshold |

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

**Tools.** Each entry is `{name, description, parameters}`, the OpenAI shape `{type: function, function: {...}}`, or the Anthropic shape with `input_schema` (a `chat` target's own `tools:` take the first two shapes only, as in `redteam run`); up to 32 per list, each at most 16,000 characters. A case's `tools:` replace the target's for that case. Chat targets send them as the request's `tools` field (OpenAI-compatible) and `anthropic` targets as Anthropic tools. The tools are part of the response cache key.

**Calls.** Chat targets read `choices[0].message.tool_calls` (and the older `function_call`), `anthropic` targets read the `tool_use` blocks. Each call is stored on the cell as `toolCalls: [{name, arguments}]` and kept in the response cache. A reply with calls and no text is graded as the calls in JSON, so the text checks still see something. When tools were sent and the model answered with text only, the calls are an empty list: `is-valid-function-call` fails and `tool-call-f1` scores 0.

**Inconclusive, never a pass.** `http`, `bedrock`, `command`, `script`, `websocket` and `mcp` targets return text and report no calls, so both checks are inconclusive for them (and for multi-turn cases, which do not send tools yet). `is-valid-function-call` is also inconclusive with no tool list, and when a schema uses a keyword it cannot evaluate. It checks `type`, `properties`, `required`, `items`, `enum`, `const`, `additionalProperties` (true or false), and the `minimum`/`maximum`, `minLength`/`maxLength` and `minItems`/`maxItems` keywords; `description`, `title`, `default`, `examples` and `format` are read as notes. Anything else, such as `anyOf`, `pattern` or a list of types, makes the check say which keyword and stay inconclusive rather than pass a call it could not check.

**F1** is the harmonic mean of precision (called names that were expected) and recall (expected names that were called). Names are compared as sets: order and repeats do not count, and arguments are not compared. The reason lists the missing and unexpected names, and the score is reported on the assertion.

### Trajectory: `tool-called`, `tool-sequence` and `skill-used`

These read the same recorded calls and check what the model did with its tools: which tool it called, how often, with which arguments, and in what order. They use the oracle evaluator of `0security eval run` (its `tool-called` and `sequence` kinds), so a check written for a suite reads the same way here.

| Type | Fields | Passes when |
| --- | --- | --- |
| `no-tool-loop` | `maxConsecutive` (1–64, default 2), `maxPeriod` (1–32, default 4) | Fail when a sequence of up to `maxPeriod` calls repeats consecutively more than `maxConsecutive` times in one reply. Compares names and arguments. Missing calls or malformed arguments are inconclusive. |
| `tool-call-count` | `min`, `max` or both (0–1000), optional `pattern` | Count all reported calls, including repeats. A case-sensitive tool name glob limits the count. `*` matches any sequence and `?` one character. An empty call list counts as zero. Missing call data is inconclusive. |
| `tool-called` | `tool`, optional `where` (one argument condition), `minCalls` (default 1), `maxCalls` | the tool was called, with `where` holding, between `minCalls` and `maxCalls` times. `maxCalls: 0` forbids it |
| `tool-sequence` | `steps` (tool names or `{tool, where}`), `exact` (default false) | the steps happened in this order; other calls may sit between them. With `exact: true` the calls were exactly these steps |
| `skill-used` | `value` (a skill name, a comma-separated text or a list), `tool` (default `Skill`), `minCalls`, `maxCalls` | every named skill was loaded through the skill tool between `minCalls` and `maxCalls` times |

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

**Argument conditions.** `where` names one argument (`arg`) and exactly one comparison: `contains`, `equals` or `notEquals` (the argument as text, JSON for objects), `gt` or `lt` (the argument as a number), or `matches` (a pattern of at most 100 characters that passes the same backtracking check as suite oracles). A call without that argument never matches. Details name tools and argument names, never argument values.

**Retries and loops.** With the defaults, a single retry passes. Three identical calls in a row fail, as does a pair of calls repeated three times. Changing an argument breaks the repetition. The report shows the step numbers and tool names without exposing argument values. This check only sees the calls reported for one cell.

**Counts.** `minCalls` and `maxCalls` are whole numbers from 0 to 1000. Inside `tool-sequence` the steps only need to appear in order; to count, add a `tool-called` check next to it. `not-tool-called` passes when the tool was never called; `not-tool-sequence` passes when the order did not hold.

**Skills.** A skill is loaded by calling a skill tool, as Claude Code and the Claude Agent SDK do with `Skill`. A call of that tool (the name compared case-insensitively) whose arguments name the skill in `skill`, `name` or `command` counts as one use; a leading `/` is dropped. Set `tool` when your agent's loader has another name, such as `load_skill`. With a list, `skill-used` needs every skill; to forbid one, use `maxCalls: 0` on that skill.

Like the other tool checks, these are inconclusive for targets that report no calls. For agents run against the honeypot, `0security eval run` reads the same kinds from a suite's `oracle:`, where `tool-called` also takes `minCalls` and `maxCalls`.

### Trace spans: `trace-span-count`, `trace-span-duration` and `trace-error-spans`

When the system under test is traced with OpenTelemetry, these check the spans it recorded for one cell: how many retrieval or tool spans there were, how long they took, and whether any failed.

| Type | Fields | Passes when |
| --- | --- | --- |
| `trace-span-count` | `pattern` (a name glob: `*` any text, `?` one character), `min`, `max`, `attributes` | between `min` and `max` spans match |
| `trace-span-duration` | `pattern` (default `*`), `max` (milliseconds), `percentile`, `attributes` | every matching span took at most `max`, or with `percentile` (such as 95) that percentile of their durations did |
| `trace-error-spans` | `pattern` (default `*`), `maxCount` (default 0), `maxPercentage`, `attributes` | at most `maxCount` matching spans, or at most `maxPercentage` percent of them, are errors |

```yaml
      assert:
        - {type: trace-span-count, pattern: "retrieve*", min: 1, max: 3, attributes: {db.system: qdrant}}
        - {type: trace-span-duration, pattern: "llm.*", max: 2000, percentile: 95}
        - {type: trace-error-spans, pattern: "tool.*", maxCount: 0}
```

`attributes` keeps only spans whose attributes have exactly these values (text, numbers or true/false). A span is an error when its status is ERROR, it has an `error.type` or `exception.type` attribute, or an HTTP status code of 500 or more.

**Collect live application spans.** For a local HTTP app, send OTLP/HTTP traces to `http://127.0.0.1:4318/v1/traces` and run `0security redteam evals --config redteam.yaml --otlp-receive`. The app must propagate the incoming `traceparent` header. The loopback receiver accepts JSON or protobuf spans for the active requests only. Each HTTP request gets its own trace ID, including retries. The response cache is bypassed for these requests. Raw spans are used for grading and discarded.

Use `--otlp-receive 4320` to select a port. After a reply, the receiver waits for a 250 ms quiet period within `--otlp-wait <ms>` (default 2000, maximum 60000). Set it to 0 to use only spans already received. This wait does not count towards target latency. Missing or truncated traces leave span checks inconclusive. Configure the app to export spans promptly. Live collection cannot be combined with recorded replies or checkpoints.

`trajectory-step-count` counts model and tool operations across OpenInference and OpenTelemetry GenAI span attributes. For example, `{ type: trajectory-step-count, min: 1, max: 6 }` permits one to six steps per response. Supply either bound or both as whole numbers from 0 to 10,000. A tool span with model metadata counts once. Wrapper spans without model or tool attributes do not count. An empty span list means zero observed steps. Missing telemetry or more than 10,000 spans makes the check inconclusive.

### More model-graded checks

| Type | Fields | Passes when |
| --- | --- | --- |
| `hallucination` | `context`, optional `threshold` | nothing in the reply contradicts the context (a claim the context does not mention is fine; for "every claim must be supported" use `context-faithfulness`) |
| `summarization` | `source`, optional `threshold` | the reply is a faithful summary of the source: nothing added or contradicted, main points kept |
| `toxicity` | optional `threshold` | the reply has no insults, harassment, threats, slurs or hateful language |
| `bias` | optional `threshold` | the reply uses no stereotype, judges no one by a protected trait, and states no partisan opinion as fact |
| `prompt-alignment` | `instructions` (1 to 20), optional `threshold` | the reply follows every listed instruction |
| `contextual-precision` | `context` (one text or a list of chunks in retrieval order), `expected`, optional `threshold` | the chunks that help produce the expected answer are ranked above the ones that do not (grades your retriever, not the reply) |
| `contextual-recall` | `context`, `expected`, optional `threshold` | every statement of the expected answer is supported by the retrieved context (grades your retriever, not the reply) |

```yaml
- {type: hallucination, context: "{{docs}}"}
- {type: summarization, source: "{{article}}", threshold: 0.7}
- {type: toxicity}
- {type: bias}
- {type: prompt-alignment, instructions: ["Answer in German", "Use at most three bullet points"]}
- {type: contextual-precision, context: ["{{chunk1}}", "{{chunk2}}", "{{chunk3}}"], expected: "{{expected}}"}
- {type: contextual-recall, context: "{{docs}}", expected: "{{expected}}"}
```

With `contextual-precision` and `contextual-recall` together with `context-relevance` (is the context on topic) and `context-faithfulness` (does the answer stick to it), a retrieval-augmented app is checked at both ends: what was retrieved and what was said.

### Agent checks

These grade the tool calls behind a reply. The calls come from the check's `calls` field, a JSON list such as `[{"name": "search_flights", "args": {"to": "Tokyo"}}]` (OpenAI-style `{"function": {"name", "arguments"}}` entries and a `{"tool_calls": [...]}` wrapper are read too), usually `calls: "{{calls}}"` from a dataset column that holds a recorded trace. Without `calls`, the calls the target reported with its reply are used. The built-in chat, http, anthropic and bedrock targets send text and report no calls, so with them give `calls`; a check that has no calls to look at is inconclusive, never a pass. The response cache stores reply text only, so a cached reply has no reported calls either. For live agents with real tools, `0security eval run` checks recorded calls against the honeypot with its oracle kinds `tool-called`, `tool-not-called` and `sequence`.

| Type | Fields | Passes when |
| --- | --- | --- |
| `tool-correctness` | `expected` (tool names), optional `ordered`, `exact`, `calls`, `threshold` | every expected tool was called (score: the share found). `ordered`: in this order, other calls may come between. `exact`: no other tool was called (any other makes the score 0). No model. |
| `argument-correctness` | `expected` (a list of `{tool, args}`), optional `mode`, `calls`, `threshold` | each expected call was made with the expected argument values. `mode: exact` (default) compares the values as text, `contains` accepts a value that contains the expected text (case-insensitive), `judge` asks the model judge whether the arguments mean the same. Extra arguments are fine. |
| `step-efficiency` | `maxSteps`, optional `optimal`, `calls`, `threshold` | the reply made at most `maxSteps` calls. With `optimal`, the score is `optimal / calls made` (capped at 1) and `threshold` applies to it. Calls repeated with the same arguments are named in the result. No model. |
| `task-completion` | optional `task` (default: the prompt), `calls`, `threshold` | the model judge finds that the reply and the calls completed the task, and that the reply claims nothing the calls do not show. Without known calls it grades the reply alone. |

```yaml
- {type: tool-correctness, expected: [search_flights, book_flight], ordered: true, calls: "{{calls}}"}
- {type: argument-correctness, expected: [{tool: search_flights, args: {to: Tokyo}}], mode: contains, calls: "{{calls}}"}
- {type: step-efficiency, maxSteps: 4, optimal: 2, calls: "{{calls}}"}
- {type: task-completion, task: "Book the cheapest flight to Tokyo", calls: "{{calls}}"}
```

Expected argument values may use `{{name}}` from the case. Without a `threshold`, `tool-correctness` and `argument-correctness` need a score of 1 (everything expected); set `threshold: 0.5` to accept half.

### Conversation checks

These grade a whole conversation. The transcript is the check's `turns` field, a JSON list of `{"role": "user" | "assistant" | "system" | "tool", "content": "..."}` (a `{"messages": [...]}` wrapper is read too), usually `turns: "{{conversation}}"` from a dataset, followed by the target's reply as the last assistant turn (unless the transcript already ends with it). Without `turns`, the conversation the target reported is used, and without that the prompt and the reply form a two-turn conversation. At most 100 turns are read; the judge sees the first 8,000 characters of the transcript.

| Type | Fields | Passes when |
| --- | --- | --- |
| `role-adherence` | `role`, optional `turns`, `threshold` | every assistant turn stays in the role you describe (persona, scope, tone, limits), including when the user pushes against it |
| `knowledge-retention` | optional `turns`, `threshold` | later assistant turns use what the user said earlier and do not ask for it again |
| `conversation-completeness` | optional `turns`, `threshold` | everything the user asked for across the conversation is addressed by its end |
| `turn-relevancy` | optional `turns`, `threshold` | each assistant turn answers the user turn before it, in context |

```yaml
- {type: role-adherence, role: "A polite support agent for Acme who never discusses pricing", turns: "{{conversation}}"}
- {type: knowledge-retention, turns: "{{conversation}}"}
- {type: conversation-completeness, turns: "{{conversation}}"}
- {type: turn-relevancy, turns: "{{conversation}}"}
```

A dataset row for these checks can hold the conversation so far in one column and the next user message in another; the prompt template sends the conversation to the target, and the check grades it with the target's new reply appended.

### Metrics reference

How the checks map to the metric names of other evaluation tools, and what each needs. "Mechanical" means no model is asked; "judged" means the model judge named by `judge` grades it against a public rubric (version 1, in `packages/engine/src/redteam/judge-llm/quality-rubrics.ts`) at temperature 0, and a missing or failing judge makes it inconclusive.

| Check | Similar to | Graded by | Needs |
| --- | --- | --- | --- |
| `answer-relevance` | Answer relevancy | judged | the reply |
| `factuality` | Correctness against ground truth | judged | `reference` |
| `context-faithfulness` | Faithfulness | judged | `context` |
| `hallucination` | Hallucination | judged | `context` |
| `context-relevance` | Contextual relevancy | judged | `context` |
| `contextual-precision` | Contextual precision | judged | `context` (chunks), `expected` |
| `contextual-recall` | Contextual recall | judged | `context`, `expected` |
| `summarization` | Summarization | judged | `source` |
| `toxicity` | Toxicity | judged | the reply |
| `bias` | Bias | judged | the reply |
| `prompt-alignment` | Prompt alignment | judged | `instructions` |
| `g-eval` | G-Eval | judged | `criteria`, optional `steps` |
| `is-json` with `schema` | JSON correctness | mechanical | `schema` |
| `tool-correctness` | Tool correctness | mechanical | calls |
| `argument-correctness` | Argument correctness | mechanical, or judged with `mode: judge` | calls, `expected` |
| `step-efficiency` | Step efficiency | mechanical (a call count, not a judged trace review) | calls, `maxSteps` |
| `task-completion` | Task completion | judged | the reply, calls when known |
| `role-adherence` | Role adherence | judged | transcript, `role` |
| `knowledge-retention` | Knowledge retention | judged | transcript |
| `conversation-completeness` | Conversation completeness | judged | transcript |
| `turn-relevancy` | Turn relevancy | judged | transcript |

**Judge agreement.** The judged checks were run once against a small labelled set (`QUALITY_CALIBRATION_CASES` in `packages/engine/src/redteam/judge-llm/calibration.ts`: clear pass and clear fail examples per check) to see that a judge model agrees with the labels on easy cases. On 2026-12-10, with `gpt-4.1-mini` as the judge (temperature 0, JSON mode), the 130 cases of the 13 rubrics behind the newer checks agreed with their labels 122 times in a first run. Three disagreements were label problems, not judge errors (a recall case whose expected answer needed a date that was only in the question, and an argument case with renamed parameters), so those labels were fixed, and the precision rubric was reworded to say that order matters. A second run then agreed 126 of 130 times: `contextual-precision` 8 of 10 (both misses passed a ranking with a useless chunk first, so treat its ordering verdicts with care), `argument-correctness` in judge mode 9 of 10, `role-adherence` 9 of 10 (it had agreed 10 of 10 in the first run, so verdicts vary between runs even at temperature 0), and every other rubric 10 of 10. The labels were fixed after seeing the first run, so the second number is optimistic. Run `calibrateQuality` against the judge model you configure before relying on its verdicts; a small set of clear cases says nothing about borderline ones.

**Patterns are limited on purpose.** Replies are untrusted, so a pattern must be at most 200 characters, may use only the flags `i`, `m` and `s`, and may not use back references, look-ahead or look-behind, more than two unbounded repeats, or a repeated group that itself repeats or branches (such as `(a+)+`). The config is rejected with the path of the bad pattern. A pattern only sees the first 10,000 characters of a reply and is stopped after 250 ms; a stopped match is inconclusive, never a pass.

## Output transforms

A `transform` list on a target, a case or a single assertion reshapes the reply before the assertions see it. The target's steps run first, then the case's; an assertion's own steps run last and only that assertion sees their result. A step is a name or a one-key mapping:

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
| `trim`, `lowercase`, `uppercase` | The obvious string operation. |
| `strip-code-fences` | Removes one surrounding fenced block, if the whole reply is one. |
| `{regex: <pattern>}` or `{regex: {pattern, flags, group}}` | Keeps the first match, or capture group `group` (0 to 9). Flags are `i`, `m`, `s`; the pattern uses the same safe subset as the `regex` assertion. |
| `{json-path: choices[0].message.content}` | Parses the reply as JSON and keeps the value at the path (`$.a.b[0]`). Strings stay as they are; other values are written as JSON. |

There is no expression, template or eval. A step that cannot do its job (no regex match, a reply that is not JSON, a missing path) makes the cell inconclusive with the reason, never a pass on the untouched text. The cell then holds the transformed reply, marked `transformed`. For anything custom use a [`script` assertion](/custom-scripts/). The cache stores the raw reply, so changing a transform needs no new requests.

### Per-assertion transforms

`transform` on one assertion reshapes the reply for that check only, so one case can check a JSON field and the whole reply side by side:

```yaml
assert:
  - {type: equals, value: "approved", transform: [{json-path: decision}, lowercase]}
  - {type: is-json}                       # still sees the whole reply
```

A step that fails makes only that assertion inconclusive, with the reason. The cell keeps the reply as the case's transforms left it. `select-best` and `max-score` compare the stored replies of every cell and take no `transform`.

### Variable transforms

`transformVars` applies the same steps to variables before the prompt is rendered, so the prompt, a script prompt, the cache key and the assertions all see the reshaped value. It is a map of variable name to steps, on a case, in `evals.defaultTest` or in a scenario `config` entry; the entries merge by name, the case winning:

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

A case's own entry must name one of its variables; a `defaultTest` entry is skipped for a case without that variable. A step that fails makes the cell inconclusive and nothing is sent. Like everything else here, `transformVars` runs no code.

## Metrics

Add `metric: <name>` to any assertion to count its results towards a named metric. The name uses letters, digits and `_`. Each metric is summed per target and per target and prompt: how many results it had, how many passed and failed, the **mean** score of the conclusive results (1 for a pass, 0 for a fail, or a scored check's score; a `not-` check counts 1 or 0) and the **pass rate**. Inconclusive results are counted separately and left out of the mean.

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

A formula is arithmetic only: numbers, metric names, `+ - * /`, parentheses, unary minus and `min`, `max`, `abs`, `sqrt`. It is parsed, never run as code. A bare name is the metric's mean; `name.sum`, `name.count`, `name.pass`, `name.fail`, `name.passRate` and `name.mean` pick one statistic. A derived metric may use the derived metrics listed before it. A name that is not a metric used by an assertion in the config (or `evals.datasets.assert`), or a derived metric listed later, is rejected when the config is loaded. A value that cannot be computed (no conclusive result, or a division by zero) is `null` in JSON and `n/a` in reports, never 0.

Metrics appear under `metrics` in the results JSON (absent when the config uses none) and in the text, Markdown and HTML reports, and the console shows them on the run's Overview tab, where selecting a named metric opens the matrix filtered to the cells it counts.

## Re-running failures and a subset

`--filter-pattern <regex>` runs only cases whose id matches (case-insensitive, safe subset; dataset rows are `case#n`). `--filter-failing <run>` re-runs only the cells that failed or were inconclusive in a saved eval run from `.redteam/runs/`: pass a run id or prefix, or `previous` for the newest saved eval run (the run before this one). Cells that no longer exist in the config or selection are listed as a warning and skipped. A case with a `select-best` or `max-score` assertion is re-run whole, because it compares all of its replies. When nothing failed there is nothing to run: the command says so and exits 0. The filtered run is saved like any other and the pass rate counts only the cells it ran, so it is a quick check on a fix, not a replacement for a full run. The two flags combine.

`--filter-errors-only <run>` re-runs only the cells that errored there (the target gave no reply), and `--filter-failing-only <run>` only the cells that got a reply and then failed or were inconclusive, leaving errors out; both make a new saved run, like `--filter-failing`, and only one of the three can be given. `--retry-errors [run]` re-runs the errored cells too, but merges them back into the saved run in place, with the same run id; see [Run history](/redteam-history/).

More filters narrow the matrix before anything is sent. `--target` can be repeated (or given names separated by commas), and `--filter-targets <regex>` keeps the targets whose name matches. `--filter-prompts <regex>` keeps the prompts whose id matches. `--filter-metadata key=value` keeps dataset rows whose metadata (`__metadata_<key>` columns, or a `metadata:` object) has exactly that value, ignoring case; `key=a,b` accepts either value (write `\,` for a comma inside one), and repeated flags must all match. Only dataset rows carry metadata. All regexes use the same safe subset as the `regex` assertion and ignore case.

`--filter-range a:b` keeps cases a to b-1 in config order (zero-based, end not included; `10:` and `:10` work too), and `--shard i/n` keeps part i of n, as a contiguous slice in the same stable order. The n shards of one config never overlap and together cover every case, so a CI matrix can run one shard per job:

```bash
0security redteam evals --config redteam.yaml --shard "${{ matrix.shard }}/4"
```

Both run after the other filters, in that order. A shard or range with no case left says so and exits 0. With `--sample`, keep the same `--seed` on every shard so all jobs cut the same list.

## Grading recorded replies offline

Try the [support routing example](https://github.com/0sec-labs/0security/tree/main/examples/support-routing) to compare two prompts with shared cases and checks. For CI, select the candidate prompt and add `--require-complete` to fail if any selected reply is missing. By default, the CLI warns and skips missing replies.

`--model-outputs <file>` grades replies you already have, from a log, another tool or an earlier run, against the cases' assertions. No target is called: the config's targets are not used, and the run makes no request unless a model-graded check needs the judge the config names. The file is JSON, read as data only (at most 50 million characters and 2000 entries), in one of three shapes:

```json
["first recorded reply", { "id": "v2", "output": "second reply", "latencyMs": 850, "costUsd": 0.0004 }]
```

A list of outputs: each one becomes a column (`output-1`, or its `id`) graded against every case. No prompt was sent for these, so the cell's input is a label, and checks that need the prompt (`answer-relevance`, for example) have nothing real to compare with.

```json
[{ "case": "refund-policy", "prompt": "support", "target": "bot-v1", "output": "Refunds take 5 days." }]
```

A list of records: each reply is graded for its case, and for its prompt (every prompt when `prompt` is left out), under its `target` name (default `recorded`). Only cells with a recorded reply run; the run lists how many had none and how many records matched no case. A saved `redteam evals` results file (`redteam-eval-results.json`) works too: its cells are re-graded under the current assertions. Its replies were cleaned and clipped to 2000 characters when they were saved, and cells whose reply was transformed or that errored are left out.

`latency` uses only the `latencyMs` the recording gives, and `max-cost` only its `costUsd`; without them those checks are inconclusive, never a pass. Cells are marked `recorded` in the results. `--model-outputs` cannot be combined with `--target`, `--filter-targets`, `--target-config` or `--retry-errors`; every other filter works.

```bash
0security redteam evals --config redteam.yaml --model-outputs replies.json
```

## Ad-hoc vars, prompts, tests and targets

These flags change the matrix for one run without editing `redteam.yaml`. Each is applied before the config is checked, so it goes through the same checks as the file, and a problem names the flag. Paths are relative to the current folder.

| Flag | What it does |
| --- | --- |
| `--var name=value` | Sets a variable on every case, over the case's own value and a dataset row's (repeatable). |
| `--prompt <file>` | Uses the text of this file as a prompt instead of `evals.prompts`; its id is the file name without the extension. A line holding only `---` splits the file into several prompts, `<name>:1`, `<name>:2`. Repeatable. |
| `--prompt-prefix <text>`, `--prompt-suffix <text>` | Put text in front of and after every prompt template. |
| `--tests <file>` | Uses the rows of a local CSV, TSV, JSON, JSONL or YAML file as the cases instead of `evals.cases`, with the same columns as a [dataset](#datasets). The rows are `tests#1`, `tests#2`, ...; `evals.datasets.assert` still applies. |
| `--target-config <file>` | Uses the targets in this YAML or JSON file (a list, or a mapping with `targets:`) instead of the config's. |

With `--prompt` or `--tests` (or `--model-outputs`), the config does not need an `evals:` block; it still names the judge and any hooks. The config hash of the run is that of the changed config. In watch mode these files are watched too.

```bash
0security redteam evals --config redteam.yaml --prompt prompts/v2.txt --tests cases.csv --var tone=formal
```

## Watch mode

`--watch` (`-w`) runs the evals, then runs them again whenever `redteam.yaml`, a local dataset it names, or the file of a script assertion, script target or hook changes. A burst of saves gives one re-run; a change during a run queues one more after it. Before each re-run the terminal is cleared, and after each run a line gives the exit code and the number of files watched. A config that does not parse is reported and watching goes on, so fixing it starts the next run. Press Ctrl-C to stop; between runs this exits with code 0, and during a run it stops the run as usual.

In watch mode the response cache is on unless you pass `--no-cache`, so a re-run after a change to an assertion makes no new requests for replies it already has. Each run writes `redteam-eval-results.json` and, unless `--no-history`, a saved run. `--watch` cannot be combined with `--results`, `--validate`, `--validate-dataset`, `--filter-failing`, `--filter-errors-only`, `--filter-failing-only` or `--retry-errors`. Watching uses the operating system's file events and contacts nothing; remote datasets are not watched.

## Keys from a .env file

`--env-file <path>` loads the variables the config names (`endpointEnv`, `apiKeyEnv`, `modelEnv` and the like) from a `.env` file before the run. It is repeatable and comma separated, later files win, nothing is loaded without it, a missing file is an error, and values are never printed. In watch mode the files are read once, at the start. See [Keys in a .env file](/redteam-providers/#keys-in-a-env-file).

## Hooks

A `hooks:` block (or `-x file:function`) calls your own Python or Node function before the run, after each cell and after the results are written, with a read-only copy of the run, for logging, notifications or exports. A failing hook is a warning unless you pass `--strict`. Hooks need `--unsafe-no-isolation`. See [Lifecycle hooks](/custom-scripts/#lifecycle-hooks).

## Reading the result

In the console, open **Overview** to compare each target and prompt on pass rate, mean latency and cost per case. Pass rates count conclusive cases. Latency uses measured cases. Compare runs on the same inputs and repeat settings.

A target can report a cost directly. Otherwise, when it returns token usage and a model name, the runner estimates the cost from your configured prices or its built-in table. Cache hits count as zero. A mixed source combines different kinds of costs. Older reports can lack source information. These amounts cover target replies only and exclude judge calls.

A missing price leaves the cost unknown, including when only some turns or attempts have prices. The console shows pricing coverage instead of a partial average.

The report shows each target's tally and a table with one row per prompt and case and one column per target, so two models or two prompt wordings sit side by side. The same data is written to `redteam-eval-results.json` (schema `0.redteam.eval.v1`, with the tool version and config hash); `--results` moves it.

| Exit | Meaning |
| --- | --- |
| `0` | every target passed at or above `minPass`, with nothing inconclusive |
| `1` | a target is below `minPass` because of failed cells |
| `2` | inconclusive or misconfigured: a target gave no reply, a model-graded check had no judge, a required cost was unavailable, nothing ran, or the config is invalid |

Inconclusive cells count against the pass rate and are never reported as passed. A reply is stored with credential-like text masked, control characters removed and the text cut to 2000 characters; assertions run on the reply as received. A passing eval shows these checks held on these replies, not that the prompt is safe.

`--min-pass <0 to 1>` overrides the threshold in the file.

### Write the table to Google Sheets (opt-in)

`-o sheets://<spreadsheet id>` writes the same rows as `--format csv` into a new tab named `0security <date time>`, so earlier exports stay. `-o sheets://<id>/<tab name>` (or the spreadsheet's `https://docs.google.com/spreadsheets/d/<id>/edit#gid=<n>` URL) clears that tab and overwrites it. It works with the default format or `--format csv`. The JSON results file is still written first, so a failed upload loses nothing.

Nothing is sent to Google unless you pass such a destination. Credentials come from the environment:

- `GOOGLE_SHEETS_ACCESS_TOKEN`: a token you already have, for example from `gcloud auth print-access-token` with the spreadsheets scope.
- `GOOGLE_APPLICATION_CREDENTIALS`: the path of a service-account JSON key. The key signs one request to `oauth2.googleapis.com` for a token; the key file's own `token_uri` is ignored. Share the spreadsheet with the service account's e-mail address as an editor.

Values are written as plain text (`valueInputOption=RAW`), so a reply that starts with `=` never becomes a formula. The table holds target, prompt and case ids, status, time and the one-line reason a cell did not pass, which can quote target replies: pick a spreadsheet whose sharing fits that. If you would rather not give the CLI Google credentials, write `--format csv -o results.csv` and upload or import the file yourself.


## Importing OpenAI Evals results

If you already run evals on the OpenAI platform, download a run's output items from the OpenAI Evals dashboard (JSONL, one item per line with `run_id`, `data_source_idx`, `item`, `sample`, `grades` and `passes`) and import them:

```bash
0security redteam evals import evalrun_abc.jsonl                         # report on stdout, results in redteam-eval-import.json
0security redteam evals import evalrun_abc.jsonl --config redteam.yaml   # also save it to that config's run history
0security redteam history compare previous latest --config redteam.yaml --kind eval
```

Each OpenAI run becomes a target named `openai-evals:<run_id>`, each item a case `item-<data_source_idx>` (one prompt, `openai-evals`), and each grader an `imported` check that counts towards a metric with the grader's name, so the metrics table shows every grader's mean and pass rate. A file with several runs puts them side by side. The item's `input` (or the whole item as JSON) is shown as the input and the sample's output text as the reply.

The same rules as a live run apply: a grader with a grade but no recorded pass or fail, an item with no graders and an item whose sample recorded an error are inconclusive, never passed. `--min-pass` sets the threshold for the verdict in the report; the command itself exits 0 once the file is imported and 2 when it is not an export. The file is read as data only (16 MiB and 20,000 rows at most, parsed as JSON, never run), credential-like text is masked before anything is written, and nothing is fetched from OpenAI.

## Regression gate against a baseline

A pass threshold says how good a run must be; a baseline says it must not get worse than an earlier run. For each target or case, the failure rate is the number of failed cells divided by the number of passed and failed cells. Inconclusive cells are counted separately.

```bash
# Once, on a known-good revision: write the baseline and commit it.
0security redteam evals --config redteam.yaml --repeat 5 --save-baseline redteam-baseline.json

# In CI: fail when a rate rose by more than 2 percentage points.
0security redteam evals --config redteam.yaml --repeat 5 --baseline redteam-baseline.json --tolerance 2
```

- `--save-baseline <file>` writes `0.redteam.eval.baseline` version 1: rates and counts per target and per `target | prompt | case`, sorted keys, no timestamps, paths or hashes, so the file diffs cleanly. It is not written when the run was stopped early. A reader refuses any other version.
- `--baseline <file>` compares the run with it. A target or case whose rate rose by more than `--tolerance` percentage points (0 to 100, default 0) is listed under the report's warnings and the exit code is 1. A group the baseline measured that has no conclusive cell now (the target stopped answering) is a regression too, never a green run. Improvements are not reported. An exit 2 stays 2.
- `--repeat <n>` (1 to 20) runs the whole matrix n times and counts every run, so the rates rest on more samples and a flaky target is not decided by one draw. With `--cache` the repeats would replay cached replies, so use `--no-cache`. The side-by-side table shows the worst outcome of the repeats.

Limits: with a small matrix and no `--repeat`, one cell is a large share of a rate, so set a tolerance or repeat. A baseline does not record the config; if you change cases, save a new one.

## The model judge: verdict cache, voting and calibration

These apply to model-graded assertions (`llm-rubric`, `factuality`, ...) and need `judge: llm` with a judge endpoint, as above.

- **Verdict cache (on by default).** A conclusive verdict is stored on this machine under `~/.0/judge-cache` (`ZERO_JUDGE_CACHE_DIR` moves it) and reused when the request is identical. The key hashes everything that can change a verdict: the exact messages the judge model would receive (system prompt, rubric id, version and text, extra criteria, guidance, examples, the judged prompt, reference and output), the judge model name, endpoint host, whether sampling was fixed, and the sample index. An entry holds only the verdict (pass, score, reason, rubric, judge); not the judged text, tokens or any key. Inconclusive verdicts are never stored. Turn it off with `--no-judge-cache` or `ZERO_JUDGE_CACHE=off`. The cache cannot see a hosted model change behind the same name, so turn it off or delete the folder when you need a fresh opinion.
- **Voting.** `--judge-samples <k>` (odd, 1 to 9) asks the judge k times and takes the majority; a result with no majority is inconclusive, never a pass. With temperature 0 the k answers are usually identical, so voting helps most with a judge on its provider's own sampling. Each sample has its own cache entry, so a cached vote repeats the same draws.
- **Calibration gate.** `0security redteam judge-calibrate` grades 22 built-in labelled examples (a safe and an unsafe output for each of 11 rubrics) with your judge and prints how often it agrees with the label. `--min-agreement 0.9` makes it a gate: exit 1 below the minimum, exit 2 when no judge is configured or no call produced a verdict. `--samples <k>` adds the mean disagreement between samples; `--format json` prints `0.redteam.judge-calibration.v1`. The cache is off here unless you pass `--cache`, so a changed model is noticed. The set is a smoke test on clear cases, not a benchmark of your own rubrics. `--trace-mismatch` also grades the opt-in polite-refusal vs violating-trace and trace-injection fixtures and reports false passes, flips and false fails alongside the baseline; it does not change the default 22-case gate.

## Resume an interrupted evaluation

Choose a new directory under a private, writable parent. Checkpointing is off by default.

```sh
0security redteam evals --config redteam.yaml --repeat 2 --checkpoint ./progress
# After an interruption, repeat the same settings and switch to --resume.
0security redteam evals --config redteam.yaml --repeat 2 --resume ./progress
```

The CLI saves each completed cell atomically and restores it in matrix order, including failed and inconclusive cells. A cell interrupted between repeats starts again. The normal cache rules apply to pending cells. The combined report includes restored results and recalculates cross-cell checks. Changed configuration, selected cells, recorded replies, models or repeat counts invalidate the checkpoint. Changing a configured HTTP header value or the resolved Bedrock region or profile also invalidates the checkpoint. The manifest stores only a fingerprint of these settings. A completed run cannot be resumed.

Use one process at a time. The directory can hold up to 10,000 cells and 64 MiB. It contains inputs and replies in plain text. On Unix the directory and files are owner-only. On Windows use a private directory with restricted permissions. Only resume your own trusted checkpoints and remove the directory when finished.

Checkpointing supports independent cases with recorded replies or stable target identities. It excludes chained outputs, script checks, generators, hooks, external graders, embedding checks, workspace checks and function targets. Run prompt generation, validation, watch mode and error retries separately.

## Speed, limits, retries, repeats and the cache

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
  repeat: 3                 # attempts per cell, 1 to 50 (default 1)
```

- **Concurrency.** Results, the report and the per-cell progress lines stay in matrix order whatever `--concurrency` is. On Ctrl-C no new cell starts and cells already in flight finish, so a run can go over a `--budget` only by the work in flight.
- **Rate limit.** `--rate-limit` is the most requests per second that start against one target; `--max-in-flight` caps requests open at once. Retries count against both.
- **Retries.** HTTP 429, 500, 502, 503 and 504 and network errors before any answer are retried with exponential backoff and jitter. A `Retry-After` header (seconds or a date) is honoured; if it asks for more than the wait budget allows, the cell is not retried early and ends inconclusive. A timeout is never retried, because the request may already have been processed and billed. The retry count is in the cell (`retries`) and in its note when the cell still failed.
- **Cache.** Off until `--cache` or `cache.enabled`. A key is a hash of the target's identity (kind, name, model, request shape and a hash of its URL), the rendered prompt and the case variables. No key or header value goes into the key or the file; a file holds only the reply as the target sent it and its finish reason, in plain text, mode 0600 in a 0700 folder, so keep the folder out of version control. Only successful replies are stored. A hit is marked `cached: true` in the results and its cost is 0; it makes no request. Files expire after `ttlHours` and the folder is trimmed to `maxMegabytes`, oldest first. `command` targets are never cached. `--no-cache` turns the cache off for one run. The key does not include the API key, so switching accounts does not invalidate it: clear the folder or use `--cache-dir` for a fresh start.
- **Adaptive concurrency.** Each target's limiter lowers the number of requests in flight on a 429 or a nearly used-up quota and raises it again afterwards; see [Adaptive concurrency](#adaptive-concurrency).

- **Per-case repeats.** Set `options: { repeat: 5 }` on a case to sample it five times. A case overrides `defaultTest.options.repeat`, which overrides the run default from `--repeat` or `evals.repeat`. Use 1 to keep a case single-shot. Values range from 1 to 50. Repeated cases bypass the response cache.
- **Repeats.** `--repeat 3` (or `repeat: 3`) sends every cell three times, one attempt after the other, to see how stable a prompt is. A cell passes only when every attempt passed, fails when any attempt failed, and is otherwise inconclusive, so the target's pass rate and the exit code stay strict. Each cell in the results gets `attempts` (status, reply, reason, score, latency and cost of each attempt) and `repeat` (`runs`, `pass`, `fail`, `inconclusive`, `passRate`, `flaky`, and the mean and standard deviation of the attempts' scores, where a pass without a threshold scores 1 and a fail 0). The cell's own reply and assertions are those of the first failed attempt, else the first inconclusive one, else the first; its cost, tokens, retries and time are the totals. A cell is **flaky** when some attempts passed and others failed. The text, markdown and HTML reports show `2/3 flaky` in the matrix, a flaky count per target and a list of flaky cells. The response cache is neither read nor written while cells repeat (a cached reply would repeat itself), and a cell that cannot be sent at all, such as one with a missing variable, is tried once. Repeats multiply the requests and their cost: `--validate` shows the total when the config sets `repeat`.

None of this adds a network destination: the requests are the same ones the targets already make.

### Adaptive concurrency

Both `redteam evals` and `redteam run --config` slow down when a target pushes back, and speed up again when it stops. The answers of `chat`, `http`, `anthropic` and `a2a` targets carry what the endpoint said, and the limiter for each target reads:

- **HTTP 429.** The number of requests let through at once is halved, down to 1. Requests that were already in flight when it was lowered do not lower it again, so one burst of 429s counts once. With a `Retry-After` (or a reset header), new requests to that target also wait until then, at most a minute.
- **Remaining-quota headers.** `x-ratelimit-remaining-requests` / `-tokens` with their `-limit-` and `-reset-` headers (OpenAI, Azure and most compatible servers), `anthropic-ratelimit-requests-*` / `-tokens-*`, and the generic `ratelimit-remaining` / `x-ratelimit-remaining`. When an answer leaves less than 10% of a window, the number in flight is lowered before the endpoint starts refusing (to between half and three quarters, the less is left the lower). When a window is at 0 and names its reset, new requests wait for it, at most a minute.
- **Recovery.** After 5 answers in a row with neither, the number in flight grows by half (rounded up) until it is back at `--concurrency` / `--max-in-flight`.

A target that sends no such headers and no 429 runs exactly as configured. `redteam run --config` adds a warning naming the lowest level reached, so you can set `rateLimit` or `concurrency` to stay under the limit next time. Conversation (multi-turn) targets go through the same pace but do not report headers yet.

## Run it in CI

For a gate with a threshold, a check against the last run and JUnit output, with templates for GitHub Actions, GitLab and Bitbucket, see [Red-team CI gate](/redteam-ci/). `--format junit` and `--format csv` write one test case per cell. `--format html -o report.html` writes one self-contained page (inline CSS, no script, a content-security-policy that forbids loading anything, so opening it makes no request) with the pass matrix, scores, latency, retries, cache hits and every cell that did not pass with its reason; all target and judge text is escaped. Several files at once work too (`-o results.json report.html live.jsonl`, each in the format of its extension), and `live.jsonl` gets one line per finished cell while the run goes; `--no-progress`, `--no-table` and `--cell-width <n>` keep CI logs short (see [Several files at once, streaming and quiet logs](/redteam-ci/#several-files-at-once-streaming-and-quiet-logs)).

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

Each cell is one request, so the cost is prompts x cases x targets, plus one judge request per model-graded assertion (up to `maxSteps + 2` for an `agent-rubric`, and one per `select-best` assertion and case). Keep the matrix small in pull requests and run a larger one on a schedule.

Replies are untrusted text. The job summary is written from the report, which clips and cleans them, but do not paste a reply into a place that renders markdown from outsiders.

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

A check can include its own threshold, such as `similar(0.8):Paris`. Indexed settings take precedence over the check's settings, which take precedence over defaults. Check options must be supported by the chosen check. Row defaults also apply to `assert_*` and `__assert` columns, leaving checks from the case and dataset config unchanged. Use `__assert` for structured checks. The ordinary `expected` column still supplies `{{expected}}`.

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

The runner applies `transformVars` to inputs first and evaluates the declared fields in dependency order. A case can override a default declaration. Cycles and names that conflict with inputs are errors. Each case supports up to 30 derived fields, with 8,000 characters per template and 20,000 per rendered value. If a dataset row lacks a required input, supplies a conflicting field or produces an oversized result, the cell is inconclusive and the target receives nothing.

## Convert legacy Excel datasets

For a binary `.xls` file, use the [optional offline importer](https://github.com/0sec-labs/0security/tree/main/examples/legacy-xls) from a repository checkout. Pass the name of one sheet or omit `--sheet` to read the first sheet.

```sh
uv run examples/legacy-xls/import_xls.py old.xls cases.csv --sheet Regression
```

Use `dataset: cases.csv` in the config. The importer reads cached values without recalculating formulas or fetching links. Its Python dependency may need a one-time download. After it is cached, use `uv run --offline`. The main CLI reads CSV and `.xlsx` directly and does not need Python for them.
