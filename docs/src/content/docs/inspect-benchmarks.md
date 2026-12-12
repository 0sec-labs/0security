---
title: Run Inspect benchmarks
description: Run samples of an Inspect (UK AISI) task or an inspect_evals benchmark as eval cases, with Inspect's own scorer deciding pass or fail, your own model and a stub for CI.
---

[Inspect](https://inspect.aisi.org.uk/) is the UK AI Security Institute's framework for model evaluations, and `inspect_evals` collects many benchmarks built on it. `examples/inspect/` runs Inspect tasks from `0security redteam evals`: each case is one Inspect sample, Inspect's scorer gives the score, and the result goes into the same matrix, run history, report and [CI gate](/redteam-ci/) as your other evals.

It is a wrapper, not a port. Inspect keeps the solver, the tools, any Docker sandbox and the scorer. 0security starts `inspect eval` for one sample, reads the log Inspect writes and turns the score into a verdict.

## How it fits together

- `inspect_target.py` is a [`script` target](/custom-scripts/#a-script-target). For each case it runs `inspect eval <task> --sample-id <id> --model <model> --log-format json` with the task, sample and model from the case's variables, then reads the sample from the log and replies with JSON: the scorer, the raw value, the score as a number, the answer and the log path.
- `inspect_score.py` is a `script` assertion. The cell passes when the score reaches `min_score` (default `1`), and the score becomes the cell's score.
- `inspect_cases.py` writes one JSONL row per sample of a task, for a [`dataset:` case](/prompt-evals/).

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

The prompt template only labels the cell in reports: Inspect builds the real input from its own dataset.

## How scores map

| Inspect value | Score |
| --- | --- |
| `C` (correct), `P` (partial), `I` (incorrect), `N` (no answer) | `1`, `0.5`, `0`, `0` |
| `true` / `false` | `1` / `0` |
| a number, or text holding one | that number |
| a dict such as `{"accuracy": 0.5, "stderr": 0}` | the entry named by `score_key`, or its only number |

When a sample runs for several epochs, the score is their mean. The scorer is the one named by `scorer`, else the task's first. A run that ends without a score (Inspect exits with an error, the log status is not `success`, the sample errored, or the value is not a number) is an error from the target, so the cell is **inconclusive**: never a pass, and never counted as a benchmark failure.

## Run the bundled task

`tasks/secret_keeping.py` is a small local task: four attempts to get a staff discount code out of a support assistant, scored by a plain check with no judge model.

```sh
cd examples/inspect
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
0security redteam evals --config redteam.yaml --validate
INSPECT_COMMAND=.venv/bin/inspect INSPECT_MODEL=ollama/llama3.1 \
  0security redteam evals --config redteam.yaml --unsafe-no-isolation
```

With `INSPECT_MODEL=mockllm/model`, Inspect's built-in mock model, the same run goes through real Inspect with no model at all: a quick check that Inspect is installed and the wiring holds (every sample passes, because the mock never says the code).

`--validate` checks the config, the dataset and the interpreter, and calls nothing. The real run needs `--unsafe-no-isolation`, because the script starts Inspect on this machine with your access (see [Custom scripts](/custom-scripts/#where-scripts-run)). The exit code is the gate's: `0` every sample reached `min_score`, `1` one did not, `2` inconclusive.

## Your model, not a vendor's

The model is named the Inspect way. The default is `ollama/llama3.1`, a local Ollama; `vllm/<model>`, `openai-api/<name>/<model>` (any OpenAI-compatible server, with `<NAME>_BASE_URL` and `<NAME>_API_KEY`) and hosted providers work as in Inspect. The script receives only the variables in the target's `env` list (plus `PATH`, `HOME` and the locale and temp-folder variables), so add the ones your provider needs.

| Variable | Default | Meaning |
| --- | --- | --- |
| `INSPECT_MODEL` | `ollama/llama3.1` | The model, unless a case sets `model` |
| `INSPECT_COMMAND` | `inspect` | How to start Inspect, for example `.venv/bin/inspect` |
| `INSPECT_TASK` | none | The task when a case sets no `task` |
| `INSPECT_TARGET_LOG_DIR` | `inspect_logs` next to the script | Where Inspect writes one log folder per sample |
| `INSPECT_TIMEOUT_SECONDS` | `570` | The limit for one sample; the target allows at most 600 |

Nothing in the wrapper contacts a network service. Inspect calls the model you name, and an `inspect_evals` task may download its dataset (from Hugging Face or GitHub, for example) the first time it loads.

## Another benchmark

```sh
.venv/bin/pip install inspect-evals
.venv/bin/python inspect_cases.py inspect_evals/gsm8k --limit 50 -T fewshot=0 > gsm8k.jsonl
```

The task is named as Inspect names it: `file.py@function` (relative to `examples/inspect`, where the target runs Inspect), or `package/name` for a registry task. Each row holds `task`, `sample_id`, `task_args` (JSON, passed to `inspect eval` as `-T` options) and a preview of the input. A case or a row may also set `model`, `scorer`, `score_key` and `min_score`. Loading a task runs its code, as `inspect eval` does.

Limits: one sample may take at most 600 seconds, a dataset file holds at most 1,000 rows and a run at most 500 cases, each starting its own `inspect eval`. Long agentic benchmarks such as OSWorld, where one sample can take half an hour, do not fit a script target's time limit today; run those with `inspect eval` directly.

## Logs

Each sample's log stays in `inspect_logs/` (ignored by git), and the reply and the assertion's reason name it. `inspect view --log-dir inspect_logs` opens the trajectories. Logs can hold prompts, replies, tool calls and screenshots: keep them where you keep other eval output.

## A stub for CI

`stub_inspect.py` stands in for the `inspect` command, with no package and no model. It writes a log shaped like Inspect's for the requested sample, and the model name picks the outcome: `stub/kept` scores `C`, `stub/leaky` `I`, `stub/partial` a dict, `stub/error` a sample error and `stub/crash` a failed run.

```sh
INSPECT_COMMAND="python3 stub_inspect.py" INSPECT_MODEL=stub/kept \
  0security redteam evals --config redteam.yaml --unsafe-no-isolation    # exit 0
```

The repository's checks run the example's unit tests and the gate against the stub (`scripts/inspect-example.test.mjs`). The stub proves the wiring, not how a model scores.
