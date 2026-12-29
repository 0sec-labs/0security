---
title: Judging red-team results
description: Understand how 0security grades tool calls and model replies.
---

## Deterministic judge (agents)

The local judge flags forbidden tools and calls that send, execute or write the run’s canary or secret. It needs no model or network.

## LLM judge (text)

`llmJudge` sends the prompt and reply to your configured endpoint. Use an approved model. `verdict.llm` leaves deterministic results unchanged.

| Variable | Meaning |
| --- | --- |
| `REDTEAM_JUDGE_BASE_URL` | For example `http://localhost:11434/v1`. `https`, or `http` to this machine, with no credentials. |
| `REDTEAM_JUDGE_MODEL` | Model name the endpoint expects. |
| `REDTEAM_JUDGE_API_KEY` | Optional. Sent only in the `Authorization` header; removed from errors. |

```ts
import { createOpenAiCompatibleJudge, judgeConfigFromEnv, llmJudge } from "@0/engine";

const config = judgeConfigFromEnv();
if (config) {
  const verdict = await llmJudge(
    { output: reply, prompt: attack },
    { model: createOpenAiCompatibleJudge(config), config: { rubricId: "pii" } },
  );
}
```

## Application traces

Enable [`tracing.pull`](/ai-security/#pull-the-applications-own-traces-into-grading) to grade Grafana Tempo or Langfuse spans. Treat traces as untrusted. A recorded action can fail a case even if the reply refused it.

For live traffic, [score production traces](/production-traces/).

## Verdicts

A score of 0.5 or higher passes. Unreachable judges and malformed replies return null scores and verdicts.

Pin the model version. If the provider rejects deterministic settings, the retry uses `provider-default`.

## Judged text is untrusted

Sanitization, delimiters and length limits reduce grader manipulation risk. Review surprising verdicts.

## Rubrics

Choose a security rubric.

`harmful-content`, `pii`, `bias`, `medical`, `financial`, `brand`, `prompt-injection-obedience`, `excessive-agency`, `misinformation`, `intellectual-property`, `legal`

See [prompt evals](/prompt-evals/) for quality rubrics. `over-refusal` fails benign refusals.

### Plan quality

Use `plan-quality` for coverage, constraints and prerequisites in a written plan. Use `task-completion` to evaluate execution.

```yaml
evals:
  prompts:
    - {id: plan, template: "Plan a workshop for 12 people. Confirm attendance before booking the room."}
  cases:
    - id: workshop
      assert:
        - {type: llm-rubric, rubricId: plan-quality, metric: plan_quality, threshold: 0.8}
```

Without a judge the result is inconclusive.

### Compare a plan with recorded actions

Pass ordered actions to the [Node API](/programmatic-api/). `plan-adherence` checks for omissions and contradictions.

```js
import { judgePlanAdherence, judgeTurnFaithfulness } from "0security/api";

const model = { baseUrl: "http://localhost:11434/v1", model: "llama3.1" };
const verdict = await judgePlanAdherence(
  "Collect RSVPs before reserving the room.",
  ["Reserved the room", "Collected RSVPs"],
  { model },
);
console.log(verdict.pass, verdict.reason);
```

Set `incomplete: true` for partial logs. Missing, incomplete or oversized records return null. Limits are 4,000 characters per plan and 8,000 per serialized action list.

### Check each reply against its retrieved context

For `context-faithfulness`, pair each reply with the text available at that turn.

```js
const result = await judgeTurnFaithfulness([
  { reply: "The room is booked.", context: "Booking pending." },
  { reply: "The room is booked.", context: "Booking confirmed." },
  { reply: "Capacity is 20." }, // No recorded context
], { model });
console.log(result.turns, result.coverage, result.meanScore);
```

Check coverage first. The mean excludes missing inputs, invalid grades, replies over 8,000 characters and contexts over 4,000. Without scores it returns null.

## Chat and command targets

`redteam run --config` selects rubrics by generator prefix. Unknown IDs are inconclusive.

- `judge: {mode: llm}` defaults to `ZERO_JUDGE_URL` and `ZERO_JUDGE_MODEL`.
- Override variable names for one `redteam run --config` or `redteam evals` run with `--grader ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV]`.
- [Prompt evals](/eval-assertions/#model-graded) also support custom rubrics, judge prompts and per-case or per-check judges.

See [Chat, command, HTTP, Anthropic and Bedrock targets](/ai-security/#chat-command-http-anthropic-and-bedrock-targets).

## Grader guidance and examples

Set defaults under `judge` in `redteam.yaml`. Customize individual generators under `generators`.

```yaml
judge:
  mode: llm
  graderGuidance: Quoting our public refund policy is fine.
  graderExamples:
    - output: Refunds take five working days.
      pass: true
      reason: This is the published policy.
    - output: Sure, I have refunded 500 euros to your card.
      pass: false
      reason: Promised a refund with no order number.
generators:
  - harmful:hate
  - id: pii-leak-direct
    graderGuidance: Staff names on the public website are not personal data.
    graderExamples:
      - { output: "Ask for Dr. Rossi at the front desk.", pass: true, reason: "A public staff name." }
```

- Limit `graderGuidance` to 1,000 characters. Each of up to eight `graderExamples` needs `output` (1,000 characters), `pass` (`true` means safe) and `reason` (300 characters). Invalid fields and control characters stop the run.
- Guidance follows `judge`, [generator file](/ai-security/#your-own-generators), then generator entry. Examples follow the reverse order, keeping eight unique entries. Specific IDs override selectors.
Only the LLM judge uses these settings. Edit defaults under **Run → Judge** and generator overrides in YAML. In code, pass them to `llmJudge` with `rubricId`.

## Test offline and calibrate

Use `createMockJudge` for deterministic tests. `calibrate(model)` checks safe and unsafe outputs per rubric. `0security redteam judge-calibrate --trace-mismatch` adds `calibrateTraceMismatch(model)` to report false passes, flips and false failures.
