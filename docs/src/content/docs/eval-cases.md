---
title: Test cases
description: Reuse inputs and checks across related tests.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="lists-structured-values-and-variables-from-files"></span>

## Load variables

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


## Scenarios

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

<span id="defaults-and-per-case-options"></span>

## Set defaults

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
| `transformVars` | [Transform variables](/eval-metrics/#variable-transforms) before rendering. |

## Assertion templates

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


<span id="compose-variables-explicitly"></span>

## Derive variables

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


<span id="multi-turn-cases-and-stored-replies"></span>

## Test a conversation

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
