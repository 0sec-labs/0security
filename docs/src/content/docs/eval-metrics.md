---
title: Transforms and metrics
description: Normalize outputs before scoring and combine scores into metrics.
tableOfContents:
  maxHeadingLevel: 2
---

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

## Per-assertion transforms

Apply `transform` to one check to inspect a different part of the reply.

```yaml
assert:
  - {type: equals, value: "approved", transform: [{json-path: decision}, lowercase]}
  - {type: is-json}                       # still sees the whole reply
```

Failures affect only that check. `select-best` and `max-score` require stored replies and reject `transform`.

## Variable transforms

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


<span id="the-model-judge-verdict-cache-voting-and-calibration"></span>

## Calibrate a model judge

- Disable cached verdicts with `--no-judge-cache` after model changes.
- Use `--judge-samples <k>` (odd, 1–9) for majority voting. Ties are inconclusive.
- Run `0security redteam judge-calibrate --min-agreement 0.9` to require 90% agreement on 22 built-in examples. Test your own rubrics separately.
