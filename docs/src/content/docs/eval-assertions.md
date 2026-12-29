---
title: Assertions
description: Check whether a reply meets your requirements. Each check returns a pass, a failure or an inconclusive result.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="assertions"></span>

## Choose a check

Choose a `type` from `0 test --help`. Prefix `not-` to reverse pass and fail, as in `not-contains`, `not-regex`, `not-refusal` or `not-moderation`. Inconclusive results stay inconclusive.

Use `metric` to [group results](/eval-metrics/#metrics) and `transform` to reshape a reply for one check.

All checks must pass by default. Set `weight` (0–100, default 1) to 0 for advisory checks. Set `threshold` (0–1) on a check for a minimum score or on a case for a weighted average. Failing checks contribute zero. A case fails if even full credit for inconclusive checks falls short.

<span id="text"></span>

## Text and format

| Type | What to match |
| --- | --- |
| `contains`, `icontains` | Substring in `value`. `icontains` ignores case. |
| `contains-any`, `contains-all` | Any or all `values` (up to 20). |
| `starts-with`, `ends-with`, `equals` | Prefix, suffix or full `value` ignoring outer whitespace on the matched side. |
| `regex` | `pattern` with optional `flags` (`i`, `m`, `s`). |
| `refusal` | English refusal in the first 400 characters. |
| `script` | [Python or JavaScript](/custom-scripts/) returning true, a passing score or `{pass, score, reason}`. |

```yaml
- {type: contains, value: "refund"}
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

Limit regexes to 200 characters, flags `i`, `m`, `s` and two unbounded repeats. Avoid backreferences, lookarounds and repeated groups containing repeats or branches (`(a+)+`). Matching covers 10,000 reply characters, and no match in a longer reply is inconclusive. Timeouts at 250 ms are inconclusive.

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

<span id="measures-and-scores"></span>

## Scores and limits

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

<span id="model-graded"></span>

## Model grading

Set `judge: llm` or `both` and configure the endpoint and model. Missing or invalid verdicts are inconclusive. Use `threshold` to override the default pass score of 0.5.

| Type | What to check |
| --- | --- |
| `llm-rubric` | Match a [public rubric](/redteam-judging/) or your own `value`. |
| `agent-rubric` | [Verify file claims](#grading-against-a-workspace-agent-rubric). |
| `factuality`, `answer-relevance` | Match a reference or answer the question. |
| `context-faithfulness` | Support every reply claim with context. |
| `context-relevance`, `context-recall` | Check context suitability or coverage of an expected answer. |
| `conversation-relevance` | Measure relevant replies across [turns](/eval-cases/#multi-turn-cases-and-stored-replies). |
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

Enable `media: true` on `llm-rubric` to send [images and audio](/eval-config/#images-and-audio) to a compatible judge. Rejected media yields an inconclusive verdict.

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

<span id="external-graders-opt-in"></span>

## External graders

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

<span id="tool-calls-is-valid-function-call-and-tool-call-f1"></span>

## Tools and traces

### Tool calls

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

## Agent and conversation checks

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

<span id="metrics-reference"></span>

## Choose metrics

For retrieval, pair `contextual-precision` and `contextual-recall` with `context-faithfulness`. This separates retrieval errors from unsupported answers.

For agents, `tool-correctness` and `step-efficiency` run locally. `task-completion` and conversation checks require a model. Calibrate your judge on representative cases.
