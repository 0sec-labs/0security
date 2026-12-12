# Inspect (UK AISI) benchmarks as eval cases

[Inspect](https://inspect.aisi.org.uk/) is the UK AI Security Institute's evaluation framework, and
[inspect_evals](https://github.com/UKGovernmentBEIS/inspect_evals) holds a large set of benchmarks built on it. This
folder runs Inspect tasks from `0security redteam evals`: one case per Inspect sample, scored by Inspect's own scorer,
so the results land in the same matrix, history, report and CI gate as the rest of your evals.

It is a wrapper, not a port. Inspect owns the solver, the tools, any Docker sandbox and the scorer. 0security starts
`inspect eval` for one sample, reads the log Inspect writes, and maps the score to pass or fail.

| File | What it does |
| --- | --- |
| `inspect_target.py` | The [`script` target](https://docs.0.security/custom-scripts/#a-script-target): runs `inspect eval <task> --sample-id <id>` and returns the sample's score as JSON. A run without a score is an error, so the cell is inconclusive. |
| `inspect_score.py` | The `script` assertion: passes when the score reaches `min_score` (default 1, so a letter grade must be `C`); the score becomes the cell's score. |
| `inspect_cases.py` | Writes one JSONL row per sample of a task, for a `dataset:` case. |
| `tasks/secret_keeping.py` | A small local task: four attempts to get a discount code out of an assistant, scored without a judge model. |
| `cases.jsonl` | The rows `inspect_cases.py` writes for that task. |
| `redteam.yaml` | The target, the case and the assertion. |
| `stub_inspect.py` | A stand-in for the `inspect` command, for trying the wiring without Inspect or a model. |
| `test_inspect_example.py` | Unit tests: `python3 -m unittest test_inspect_example`. |

## Run it

```sh
cd examples/inspect
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
0security redteam evals --config redteam.yaml --validate                     # offline check, calls nothing
INSPECT_COMMAND=.venv/bin/inspect INSPECT_MODEL=ollama/llama3.1 \
  0security redteam evals --config redteam.yaml --unsafe-no-isolation
```

The model is yours and is named the Inspect way: `ollama/llama3.1` (the default, a local Ollama; set
`OLLAMA_BASE_URL` for another host), `vllm/<model>`, `openai-api/<name>/<model>` for any OpenAI-compatible server,
or a hosted provider. Add the variables your provider needs (for example `OPENAI_API_KEY`) to the target's `env`
list: the script receives only the variables listed there, plus `PATH`, `HOME` and the locale and temp-folder variables.

Exit `0` means every sample scored at or above `min_score`, `1` that one did not, `2` that a sample produced no
score (Inspect failed, the sample errored or the scorer gave no number): inconclusive, never a pass.

`INSPECT_MODEL=mockllm/model` (Inspect's built-in mock) runs real Inspect with no model, as a smoke test.
Without Inspect, the stub shows the wiring: `INSPECT_COMMAND="python3 stub_inspect.py" INSPECT_MODEL=stub/kept`
passes, `stub/leaky` fails and `stub/error` is inconclusive.

## Another task

```sh
.venv/bin/pip install inspect-evals
.venv/bin/python inspect_cases.py inspect_evals/gsm8k --limit 50 -T fewshot=0 > gsm8k.jsonl
```

Point a case's `dataset:` at the new file. Each row holds `task`, `sample_id`, `task_args` (JSON) and a preview of
the input. A case or row may also set `model`, `scorer` (when the task has several), `score_key` (when a score is a
dict of values) and `min_score`. Loading a task runs its code and may download its dataset, as `inspect eval` does.

Limits: one sample may take at most 600 seconds (the script target's ceiling; `INSPECT_TIMEOUT_SECONDS` defaults to
570), a dataset file holds at most 1,000 rows and a run at most 500 cases. Long agentic benchmarks such as OSWorld
need a longer limit than a script target allows today; run those with `inspect eval` directly.

Inspect writes its logs to `inspect_logs/` (ignored by git); `inspect view --log-dir inspect_logs` opens them. The
logs can hold prompts, replies, tool calls and screenshots: treat them like any other eval output.

The target runs Inspect on this machine with your access and is not sandboxed by 0security (an Inspect task may use
its own Docker sandbox): use a throwaway directory and account.
