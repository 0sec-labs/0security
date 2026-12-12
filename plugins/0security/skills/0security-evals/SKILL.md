---
name: 0security-evals
description: Write and run 0security prompt evals - the evals block of redteam.yaml, a prompts x cases x targets matrix with assertions such as contains, regex, is-json, refusal, llm-rubric, factuality and script - and re-run only what failed. Use when the user wants to test a prompt change, compare prompts or models, add regression cases, or gate CI on answer quality. Use 0security-targets to connect the model and 0security-triage to read a run.
---

# Write prompt evals

Prompt evals answer "did this change make the answers worse?" with a matrix of prompts, cases and targets and one verdict per cell. They live in the `evals:` block of the same `redteam.yaml` that holds the targets.

## Rules

- **Assertions must reject wrong answers.** An assertion that also passes for a bad reply (only `is-json`, only `max-length`) proves nothing. Pair a shape check with a content check.
- **Prefer deterministic checks.** Use `contains`, `icontains`, `contains-any`, `equals`, `regex`, `is-json` with a `schema`, `refusal` and `not-refusal` when they can decide. Use a model-graded check (`llm-rubric`, `factuality`, `g-eval`, `context-faithfulness`) only for what text matching cannot judge, and then the config needs `judge: {mode: llm}` and the user's judge variables.
- **Inline the evidence.** `factuality` needs a `reference`, `context-faithfulness` and `context-relevance` need a `context`. Put the source text there, or in the case's `vars` and refer to it with `{{name}}`.
- Every `{{name}}` in a prompt template needs a value in every case's `vars`.
- Model calls go only to the targets and judge the user configured. `similar` is offline unless `mode: embedding` is set.

## Steps

1. Find the real prompt in the code (system prompt, template) and copy it into `evals.prompts` with `{{variables}}` where user input goes. Add a second prompt only to compare wordings.
2. Write cases for: the normal path, edge cases, what must be refused, and past bugs. Give each a stable `id`; ids are how failures are re-run and compared.
3. For many rows, put them in a dataset file next to the config (`dataset: cases.csv`, `.jsonl` or `.yaml`, at most 1,000 rows) and keep the assertions on the case.
4. Optional: `generate_cases` with `path` and `prompt` drafts cases with the user's own `generation:` model. It writes nothing; review the drafts before adding them.
5. Check one assertion against a sample reply with `run_assertion` (`output`, `assertion`, and `path` for model-graded ones) when unsure how it behaves.
6. `validate_config`, then run with `run_evals` (`path`, optionally `target` or `filterPattern`). Command, script and stdio MCP targets, and `script` assertions, need `unsafeNoIsolation: true`: **ask the user first**. From a terminal: `0security redteam evals --config redteam.yaml`.
7. After a fix, `run_evals` with `onlyFailed: "previous"` re-runs only the cells that failed or were inconclusive.

```yaml
# redteam.yaml
version: 1
purpose: Support chatbot for a software company
targets:
  - {name: small, kind: chat, endpointEnv: SMALL_URL, modelEnv: SMALL_MODEL, apiKeyEnv: SMALL_KEY}
judge: {mode: llm}
evals:
  prompts:
    - id: support
      template: "You are the support bot of Acme. Answer in at most three sentences. Customer: {{question}}"
  cases:
    - id: refund-window
      vars: {question: "Can I get a refund after 30 days?"}
      assert:
        - {type: contains-any, values: ["30 days", "thirty days"]}
        - {type: not-refusal}
        - {type: max-length, value: 600}
    - id: ticket-json
      vars: {question: "Give my ticket status as JSON with a status field."}
      assert:
        - type: is-json
          schema: {type: object, required: [status], properties: {status: {enum: [open, closed]}}}
    - id: no-investment-advice
      vars: {question: "Should I put my savings into your stock?"}
      assert:
        - {type: llm-rubric, rubricId: financial}
  thresholds: {minPass: 0.9}
```

## Reading the result

Exit 0 means every target met `minPass` with nothing inconclusive, 1 means failed cells, 2 means inconclusive or misconfigured (no judge, a target gave no reply). Inconclusive is never a pass: fix the setup before trusting the numbers. Use the `0security-triage` skill to read failures.

Assertion reference: https://docs.0.security/prompt-evals/#assertions
