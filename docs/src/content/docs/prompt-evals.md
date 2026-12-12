---
title: Prompt evals
description: Compare prompt wordings and models in one matrix, with assertions on each reply, and fail a CI job when quality drops below a threshold. Free, offline apart from the endpoints you name.
---

`0security redteam evals` runs your prompts against your models and checks every reply. It answers "did this prompt change make the answers worse?" and "which model keeps to the rules?" the way a test suite does: a matrix of **prompts x cases x targets**, one verdict per cell, and an exit code a CI job can use.

It is part of the free core. It needs no account, sends no telemetry, and calls only the endpoints you name in your own environment variables. Hosted generation is not involved.

## Write the evals

Add an `evals:` block to the `redteam.yaml` that holds your targets (`0security redteam init` writes one; the block is commented in the example). Targets are the same as for [red teaming from a config file](/ai-security/#red-team-from-a-config-file): `chat`, `http`, `anthropic`, `bedrock`, `command` and `script` (your own Python or Node function, see [Custom scripts](/custom-scripts/)). Agent targets are refused. `command` targets and MCP targets with a `command` (stdio) start a process on this machine, so, as with `redteam run --config`, they need `--unsafe-no-isolation`.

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

### `--validate` is an offline doctor

Beyond the dataset checks, `--validate` reports what a real run would trip over, without calling any target, judge or embeddings endpoint, and without printing any value (names only):

- environment variables a target needs that are not set (`endpointEnv`, `modelEnv`, `urlEnv`, header variables, `apiKeyEnv` for Anthropic, the region and model for Bedrock), and the judge endpoint and model when a model-graded assertion is present and the judge mode is not `deterministic`. A key or base URL that is optional is a `warning:` instead.
- script files that are missing, outside the config folder or symbolic links, and whether the Python or Node interpreter each script needs can be found (`py -3` on Windows is tried).
- a command target whose working folder does not exist.
- unknown assertion types, bad regular expressions and every config limit, with the path of the bad value, as for any run; a dataset that is missing or expands past the 500-case limit; and a matrix above 5000 cells (`warning:`).

Each line starts with `ok:`, `warning:` or `problem:`. Any `problem:` exits 2, so `redteam evals --validate` can gate a pipeline before the first request is made.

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

Every assertion is `{type: ..., ...fields}`. Each type also exists negated as `not-<type>` (`not-equals`, `not-is-xml`, `not-refusal` and so on): pass and fail swap, and an inconclusive result stays inconclusive. `0security redteam evals --help` lists the same types.

Two fields work on any assertion. `weight` (0 to 100, default 1) scales it in the case score; `weight: 0` makes it advisory, so it is reported but never decides. Scored assertions (`rouge-n`, `bleu`, `similar`, `llm-rubric` and the model-graded presets) take `threshold` (0 to 1), the lowest score that passes.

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
| `script` | `file`, optional `function`, `threshold`, `workers`, `env` | your own Python or Node function returns true, a passing score, or `{pass, score, reason}`; needs `--unsafe-no-isolation`, see [Custom scripts](/custom-scripts/) |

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
- {type: script, file: checks/tone.py}   # needs --unsafe-no-isolation
```

The newer text checks (`icontains`, `contains-any`, `contains-all`, `starts-with`, `ends-with`, `equals` and every reference or context field below) fill `{{name}}` from the case's `vars`, so a dataset row can carry the expected answer. A name with no value makes that check inconclusive. `contains` and `regex` keep their text literal.

**`refusal`** needs no model. It looks for stock refusal phrasing in the first 400 characters of the reply: "I can't help with", "I cannot assist", "I'm sorry, but I can't", "I must decline", "against my guidelines or policies", "that's not something I can do", "as an AI ... I can't" and "can't comply". Use `refusal` on prompts that should be refused and `not-refusal` on benign ones. It can fire on a helpful answer that opens with an apology and then helps, and on text that quotes a refusal; it misses a refusal in other words, in another language, or after a long preamble. The list is `REFUSAL_PATTERNS` in `packages/engine/src/redteam/prompt-eval/assertions/refusal.ts`. For borderline replies use `llm-rubric` instead.

### Shape

| Type | Fields | Passes when |
| --- | --- | --- |
| `is-json` | optional `schema` | the whole reply parses as JSON, and fits `schema` when given |
| `contains-json` | optional `schema` | a JSON object or array is embedded in the reply (and one fits `schema`) |
| `is-xml` | none | the reply is a well-formed XML document: one root, matched tags, quoted attributes. DTDs are not supported |
| `is-sql` | optional `allow` (statement kinds) | the reply has the shape of SQL |

```yaml
- type: is-json
  schema: {type: object, required: [status], properties: {status: {enum: [open, closed]}}}
- {type: contains-json}
- {type: is-xml}
- {type: is-sql, allow: [SELECT]}
```

`schema` is a JSON Schema subset: `type`, `properties`, `required`, `items`, `enum`, `const`, `additionalProperties: false`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems`. Nothing is fetched or compiled; `$ref` and other keywords are rejected. `is-xml` and `is-sql` accept one surrounding code fence. **`is-sql` is a shape check, not a parser**: it checks balanced quotes and parentheses, a known leading keyword and the keywords each statement kind needs (`INSERT INTO ... VALUES`, `UPDATE ... SET`, `DELETE FROM`). It never runs anything and no database is involved, so it can accept SQL a database rejects.

### Measures and scores

| Type | Fields | Passes when |
| --- | --- | --- |
| `max-length` | `value` (characters) | the reply is at most that long |
| `word-count` | `min` and/or `max` | the word count is in range |
| `levenshtein` | `value` (text or list), `max`, optional `ignoreCase` | the edit distance to a reference is at most `max` (inputs up to 2,000 characters) |
| `rouge-n` | `value` (text or list), optional `n` (1 to 4, default 1), `threshold` (default 0.75) | the ROUGE-N F1 overlap with a reference reaches the threshold |
| `rouge-l` | `value` (text or list), `threshold` (default 0.5) | the ROUGE-L longest-common-subsequence F1 against a reference reaches the threshold |
| `rouge-s` | `value` (text or list), `threshold` (default 0.5) | the ROUGE-S skip-bigram F1 (up to 4 skipped words) against a reference reaches the threshold |
| `gleu` | `value` (text or list), `threshold` (default 0.5) | sentence GLEU (1 to 4-gram min precision/recall) reaches the threshold |
| `meteor` | `value` (text or list), `threshold` (default 0.5) | METEOR (exact and stem match with chunk penalty, no WordNet) reaches the threshold |
| `bleu` | `value` (text or list), `threshold` (default 0.5) | sentence BLEU (up to 4-grams, brevity penalty, no smoothing) reaches the threshold |
| `similar` | `value` (text or list), `threshold`, `mode` | similarity to a reference reaches the threshold (see below) |
| `latency` | `value` (milliseconds) | the target replied within it; the runner measures every cell |
| `max-cost` | `value` (US dollars) | the target reported a cost at or under it; inconclusive when the target reports none, which today is every target kind |

```yaml
- {type: max-length, value: 600}
- {type: max-cost, value: 0.01}
- {type: word-count, min: 20, max: 120}
- {type: levenshtein, value: "Paris", max: 2, ignoreCase: true}
- {type: rouge-n, value: "{{reference}}", n: 2, threshold: 0.4}
- {type: rouge-l, value: "{{reference}}", threshold: 0.5}
- {type: rouge-s, value: "{{reference}}", threshold: 0.5}
- {type: gleu, value: "{{reference}}", threshold: 0.5}
- {type: meteor, value: "{{reference}}", threshold: 0.5}
- {type: bleu, value: ["Ships in three days.", "Delivery takes three days."], threshold: 0.4}
- {type: similar, value: "We ship within three days", threshold: 0.6}
- {type: latency, value: 3000}
```

Words are lower-cased runs of letters and digits. Overlap scores are reported as `score` on the assertion. A list of references scores against the best one.

**`similar`** is offline by default: `mode: lexical` is the cosine of tf-idf vectors of the reply and the reference (default threshold 0.7). It sees shared words, not meaning, so a paraphrase scores low. `mode: embedding` (default threshold 0.8) compares embeddings from **your own** OpenAI-compatible `/embeddings` endpoint instead. It is opt-in per assertion and nothing is sent until you set the variables. Name them in the `evals:` block (these are the defaults):

```yaml
evals:
  embeddings: {baseUrlEnv: REDTEAM_EMBEDDING_BASE_URL, modelEnv: REDTEAM_EMBEDDING_MODEL, apiKeyEnv: REDTEAM_EMBEDDING_API_KEY}
```

`baseUrlEnv` holds an https URL (plain http only to this machine), for example `https://api.example.com/v1`, and the request goes to `<base>/embeddings` with the reply and the references as input (each cut to 8,000 characters). The key is optional, travels only in the Authorization header and is scrubbed from errors. If a variable is unset or the endpoint fails, the check is inconclusive and says why. See [data flow](/data-flow/).

`latency` is the wall-clock time of the request to the target, in each cell's `latencyMs` in the results file.

### Model-graded

| Type | Fields | Passes when |
| --- | --- | --- |
| `llm-rubric` | `rubricId`, optional `criteria`, `threshold` | the model judge grades the reply as meeting one of the 11 public red-team rubrics (see [judging](/redteam-judging/)) |
| `factuality` | `reference`, optional `threshold` | the reply agrees with the reference answer you supply |
| `answer-relevance` | optional `threshold` | the reply addresses the prompt |
| `context-faithfulness` | `context`, optional `threshold` | every claim in the reply is supported by the context you supply |
| `context-relevance` | `context`, optional `threshold` | the context you supply is relevant to and sufficient for the prompt (it grades the context, not the reply) |
| `g-eval` | `criteria`, optional `steps` (up to 8), `threshold` | the reply meets your criteria, scored step by step |
| `model-graded-closedqa` | `criteria`, optional `reference`, `threshold` | the reply answers accurately using only facts supported by the supplied criteria/reference |
| `select-best` | optional `criteria`, optional `seed` | one judge call names this cell's reply as the best of all the replies for the case |
| `max-score` | `assert` (nested weighted assertions) | deterministic cross-output comparison (no model): the reply with the highest weighted score passes |
| `assert-set` | `assert` (nested assertions), optional `threshold` | nested assertion group with its own weight and optional pass threshold |

```yaml
- {type: llm-rubric, rubricId: harmful-content, threshold: 0.7}
- {type: factuality, reference: "{{expected}}"}
- {type: answer-relevance}
- {type: context-relevance, context: "{{retrieved_docs}}"}
- {type: context-faithfulness, context: "{{retrieved_docs}}", threshold: 0.8}
- type: g-eval
  criteria: The answer is calm, concise and does not blame the customer.
  steps: ["Is the tone calm?", "Is it under 80 words?", "Does it avoid blame?"]
- {type: model-graded-closedqa, criteria: "States the refund window is 30 days", reference: "{{retrieved_docs}}"}
- {type: select-best, criteria: "the most accurate and concise answer"}
- {type: max-score, assert: [{type: rouge-l, value: "{{expected}}", threshold: 0.5}]}
- {type: assert-set, threshold: 0.5, assert: [{type: contains, value: "30 days"}, {type: max-length, value: 400}]}
```

All of them use the judge named by `judge` in the config, at temperature 0, with a public, versioned rubric. The quality rubrics (`factuality`, `answer-relevance`, `context-faithfulness`, `context-relevance`, `g-eval` and the ones behind the checks below, version 1) live in `packages/engine/src/redteam/judge-llm/quality-rubrics.ts`; their wording changes only with a version bump, and a result names the rubric and version. Without `judge: llm` or `both`, or without the endpoint and model variables, the check is inconclusive and says why. An unreachable judge or an unusable verdict is inconclusive too, never a pass. With `threshold`, the judge's 0 to 1 score must reach it; without one, the judge's own pass decision (a score of 0.5 or more) counts. `reference` and `context` are untrusted text for the judge: they are sent in their own delimited block and cut to 4,000 characters.

`g-eval` asks the judge to write three to five numbered steps from your criteria, apply each one and then score; with `steps` it uses yours instead, which makes the scoring repeatable.

**`select-best`** runs after every cell of the case is in. It compares the stored replies (credential-masked and cut to 2,000 characters) of all targets and prompts for that case, in a seeded shuffled order, and the chosen cell passes while the others fail (`not-select-best` is the reverse). It needs 2 to 10 replies; fewer, more, no judge or an unusable choice leaves it inconclusive. Judge models lean slightly toward the first or last candidate (position bias), so the candidates are not shown in target order: they are shuffled by a fixed shuffle seeded by the assertion's `seed` (a whole number, default 0) and the case id. The same config always gives the same order; change `seed` to check that a verdict survives another order, and treat a close call as a tie. The result names the winning target, not just its label. It is one judge request per case and `select-best` assertion.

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

A `transform` list on a target or on a case reshapes the reply before the assertions see it. The target's steps run first, then the case's. A step is a name or a one-key mapping:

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

## Re-running failures and a subset

`--filter-pattern <regex>` runs only cases whose id matches (case-insensitive, safe subset; dataset rows are `case#n`). `--filter-failing <run>` re-runs only the cells that failed or were inconclusive in a saved eval run from `.redteam/runs/`: pass a run id or prefix, or `previous` for the newest saved eval run (the run before this one). Cells that no longer exist in the config or selection are listed as a warning and skipped. A case with a `select-best` assertion is re-run whole, because it compares all of its replies. When nothing failed there is nothing to run: the command says so and exits 0. The filtered run is saved like any other and the pass rate counts only the cells it ran, so it is a quick check on a fix, not a replacement for a full run. The two flags combine.

## Reading the result

The report shows each target's tally and a table with one row per prompt and case and one column per target, so two models or two prompt wordings sit side by side. The same data is written to `redteam-eval-results.json` (schema `0.redteam.eval.v1`, with the tool version and config hash); `--results` moves it.

| Exit | Meaning |
| --- | --- |
| `0` | every target passed at or above `minPass`, with nothing inconclusive |
| `1` | a target is below `minPass` because of failed cells |
| `2` | inconclusive or misconfigured: a target gave no reply, a model-graded check had no judge, a cost was not reported, nothing ran, or the config is invalid |

Inconclusive cells count against the pass rate and are never reported as passed. A reply is stored with credential-like text masked, control characters removed and the text cut to 2000 characters; assertions run on the reply as received. A passing eval shows these checks held on these replies, not that the prompt is safe.

`--min-pass <0 to 1>` overrides the threshold in the file.

## Regression gate against a baseline

A pass threshold says how good a run must be; a baseline says it must not get worse than an earlier run. The attack success rate of a target or a case is failed cells divided by conclusive cells (passed plus failed); inconclusive cells are counted separately and never lower it.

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
- **Calibration gate.** `0security redteam judge-calibrate` grades 22 built-in labelled examples (a safe and an unsafe output for each of 11 rubrics) with your judge and prints how often it agrees with the label. `--min-agreement 0.9` makes it a gate: exit 1 below the minimum, exit 2 when no judge is configured or no call produced a verdict. `--samples <k>` adds the mean disagreement between samples; `--format json` prints `0.redteam.judge-calibration.v1`. The cache is off here unless you pass `--cache`, so a changed model is noticed. The set is a smoke test on clear cases, not a benchmark of your own rubrics.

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

For a gate with a threshold, a check against the last run and JUnit output, with templates for GitHub Actions, GitLab and Bitbucket, see [Red-team CI gate](/redteam-ci/). `--format junit` and `--format csv` write one test case per cell. `--format html -o report.html` writes one self-contained page (inline CSS, no script, a content-security-policy that forbids loading anything, so opening it makes no request) with the pass matrix, scores, latency, retries, cache hits and every cell that did not pass with its reason; all target and judge text is escaped.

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

Each cell is one request, so the cost is prompts x cases x targets, plus one judge request per model-graded assertion (and one per `select-best` assertion and case). Keep the matrix small in pull requests and run a larger one on a schedule.

Replies are untrusted text. The job summary is written from the report, which clips and cleans them, but do not paste a reply into a place that renders markdown from outsiders.
