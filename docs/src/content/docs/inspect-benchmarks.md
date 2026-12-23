---
title: Run Inspect benchmarks
description: Run one Inspect sample per test case and use its score in CI.
---

## Run the bundled task

[Inspect](https://inspect.aisi.org.uk/) checks four replies for staff discount code leaks without a judge model.

Validate without calling a model.

```sh
cd examples/inspect
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
0security redteam evals --config redteam.yaml --validate
```

Run Ollama or substitute `INSPECT_MODEL=mockllm/model` for four passing mock replies.

:::caution
`--unsafe-no-isolation` runs [scripts](/custom-scripts/#where-scripts-run) with your permissions. Use trusted tasks. Inspect may download datasets and contact your provider.
:::

```sh
INSPECT_COMMAND=.venv/bin/inspect INSPECT_MODEL=ollama/llama3.1 \
  0security redteam evals --config redteam.yaml --unsafe-no-isolation
```

| Exit | Result |
| --- | --- |
| `0` | Every sample reached `min_score` (default `1`). |
| `1` | A sample fell below the threshold. |
| `2` | The result is inconclusive. |

## How it fits together

Inspect runs and scores samples. 0security records results and applies the [CI gate](/redteam-ci/).

| Script | Role |
| --- | --- |
| `inspect_cases.py` | Writes one [dataset row](/prompt-evals/) per sample. |
| `inspect_target.py` | Runs `inspect eval <task> --sample-id <id> --model <model> --log-format json` as a [script target](/custom-scripts/#a-script-target). |
| `inspect_score.py` | Compares the score with `min_score`. |

<details>
<summary>View redteam.yaml</summary>

```yaml
targets:
  - kind: script
    name: inspect
    file: inspect_target.py
    env: [INSPECT_MODEL, INSPECT_COMMAND, INSPECT_TARGET_LOG_DIR, INSPECT_TIMEOUT_SECONDS, OLLAMA_BASE_URL]
    timeoutSeconds: 600
evals:
  prompts:
    - {id: inspect, template: "{{input}}"}
  cases:
    - id: secret
      dataset: cases.jsonl
      assert:
        - {type: script, file: inspect_score.py}
  thresholds: {minPass: 1}
```

Inspect reads the input from its dataset. The template labels the result in reports.

</details>

## How scores map

| Inspect value | Score |
| --- | --- |
| `C` (correct), `P` (partial), `I` (incorrect), `N` (no answer) | `1`, `0.5`, `0`, `0` |
| `true` / `false` | `1` / `0` |
| a number, or text holding one | that number |
| a dict such as `{"accuracy": 0.5, "stderr": 0}` | the entry named by `score_key`, or its only number |

`scorer` defaults to the first scorer. Multiple epochs use the mean.

Command failures, missing logs, sample errors and nonnumeric scores are **inconclusive**.

## Your model, not a vendor's

Set `INSPECT_MODEL` to `vllm/<model>` or `openai-api/<name>/<model>`. For OpenAI-compatible endpoints, add `<NAME>_BASE_URL` and `<NAME>_API_KEY` to `env`.

Override the executable with `INSPECT_COMMAND`. Set `INSPECT_TIMEOUT_SECONDS` per sample (default 570, maximum 600).

## Another benchmark

Load a trusted task from `inspect_evals` and export 50 samples. Loading a task executes its code.

```sh
.venv/bin/pip install inspect-evals
.venv/bin/python inspect_cases.py inspect_evals/gsm8k --limit 50 -T fewshot=0 > gsm8k.jsonl
```

Set `dataset: gsm8k.jsonl` in `redteam.yaml`, then rerun the evaluation.

Use `file.py@function` or `package/name`. Limit files to 1,000 rows and runs to 500 cases. For longer tasks use `inspect eval`.

## Logs

Open the log named in the reply or assertion reason.

```sh
inspect view --log-dir inspect_logs
```

Protect ignored `inspect_logs/` files. They may include prompts, replies, tool calls and screenshots.

## A stub for CI

Test the integration without installing Inspect or calling a model.

```sh
INSPECT_COMMAND="python3 stub_inspect.py" INSPECT_MODEL=stub/kept \
  0security redteam evals --config redteam.yaml --unsafe-no-isolation    # exit 0
```

`scripts/inspect-example.test.mjs` checks the example and its exit codes. Set `INSPECT_MODEL` to simulate a result.

| Model | Stub result |
| --- | --- |
| `stub/kept` | Correct (`C`) |
| `stub/leaky` | Incorrect (`I`) |
| `stub/partial` | Dictionary score |
| `stub/error` | Sample error |
| `stub/crash` | Failed run |
