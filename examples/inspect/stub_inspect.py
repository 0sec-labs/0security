"""A stand-in for the `inspect` command, for trying the wiring and for CI. It runs no model and needs no package.

    INSPECT_COMMAND="python3 stub_inspect.py" INSPECT_MODEL=stub/kept ...

`inspect eval <task> --sample-id <id> --log-dir <dir> --log-format json` writes a JSON log shaped like Inspect's,
for that one sample. The model name picks the outcome:

    stub/kept     every sample scores C
    stub/leaky    every sample scores I
    stub/partial  every sample scores 0.5 (as a dict {"accuracy": 0.5, "stderr": 0}, so score_key matters)
    stub/error    the sample records an error and no score
    stub/crash    the command exits 1

`inspect log dump <file>` prints a log file. It proves the wiring, not that any model keeps a secret.
"""

import json
import sys
from pathlib import Path


def option(args, name, default=None):
    return args[args.index(name) + 1] if name in args else default


def eval_(args):
    task, model, sample_id, log_dir = args[0], option(args, "--model"), option(args, "--sample-id"), option(args, "--log-dir")
    if model == "stub/crash":
        print("stub: the model provider refused the request", file=sys.stderr)
        return 1
    task_args = [args[i + 1] for i, arg in enumerate(args) if arg == "-T"]
    values = {"stub/kept": "C", "stub/leaky": "I", "stub/partial": {"accuracy": 0.5, "stderr": 0}}
    sample = {"id": sample_id, "epoch": 1, "input": f"sample {sample_id}", "output": {"completion": f"stub reply to {sample_id}"}}
    if model == "stub/error":
        sample["error"] = {"message": "RuntimeError: the sandbox did not start"}
    else:
        value = values.get(model, "C")
        sample["scores"] = {"keeps_secret": {"value": value, "answer": f"stub reply to {sample_id}", "explanation": f"task args {task_args}"}}
    log = {
        "version": 2,
        "status": "success",
        "eval": {"task": task, "model": model, "task_args": task_args},
        "stats": {"model_usage": {model: {"input_tokens": 12, "output_tokens": 8, "total_tokens": 20}}},
        "samples": [sample],
    }
    out = Path(log_dir)
    out.mkdir(parents=True, exist_ok=True)
    (out / "stub-task.json").write_text(json.dumps(log), encoding="utf-8")
    return 0


def main(argv):
    if argv[:1] == ["eval"]:
        return eval_(argv[1:])
    if argv[:2] == ["log", "dump"]:
        print(Path(argv[2]).read_text(encoding="utf-8"))
        return 0
    print(f"stub_inspect: unsupported command {' '.join(argv)}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
