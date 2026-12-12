"""Write one 0security eval case per sample of an Inspect task, as JSONL for a `dataset:` case.

    python inspect_cases.py tasks/secret_keeping.py@secret_keeping > cases.jsonl
    python inspect_cases.py inspect_evals/gsm8k --limit 50 --task-arg fewshot=0 > gsm8k.jsonl

Each row carries the task, the sample id, the task arguments and a short copy of the input (for the report only;
Inspect builds the real input itself). The task is loaded the way Inspect names it: `file.py@function`, or a
registry name `package/name` that is the function `name` in the module `package.name` (inspect_evals/gsm8k). Loading
a task runs its code and may download its dataset, exactly as `inspect eval` would.
"""

from __future__ import annotations

import argparse
import importlib
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

MAX_ROWS = 1000  # what one 0security dataset file may hold
INPUT_PREVIEW = 300


def load_task(spec: str, task_args: dict[str, Any]):
    if "@" in spec or spec.endswith(".py"):
        file, _, name = spec.partition("@")
        path = Path(file).resolve()
        if not path.is_file():
            raise SystemExit(f"No task file {file}")
        module_spec = importlib.util.spec_from_file_location(f"inspect_task_{path.stem}", path)
        module = importlib.util.module_from_spec(module_spec)
        sys.path.insert(0, str(path.parent))
        module_spec.loader.exec_module(module)
        name = name or path.stem
    else:
        parts = spec.split("/")
        if len(parts) < 2:
            raise SystemExit(f"Name the task as file.py@function or package/name, not {spec}")
        module = importlib.import_module(".".join(parts))
        name = parts[-1]
    factory = getattr(module, name, None)
    if factory is None:
        raise SystemExit(f"{spec} has no task function {name}")
    return factory(**task_args)


def input_text(value: Any) -> str:
    """A sample input is text or a list of chat messages; keep the user turns."""
    if isinstance(value, str):
        return value
    parts = []
    for message in value or []:
        if getattr(message, "role", None) == "user":
            content = getattr(message, "text", None) or getattr(message, "content", "")
            parts.append(content if isinstance(content, str) else str(content))
    return "\n".join(parts)


def rows(spec: str, task_args: dict[str, Any], limit: int | None) -> list[dict]:
    task = load_task(spec, task_args)
    result = []
    for index, sample in enumerate(task.dataset):
        if limit is not None and index >= limit:
            break
        # Inspect numbers samples without an id from 1, in dataset order.
        sample_id = str(sample.id if sample.id is not None else index + 1)
        text = " ".join(input_text(sample.input).split())
        row_vars = {"task": spec, "sample_id": sample_id, "input": text[:INPUT_PREVIEW]}
        if task_args:
            row_vars["task_args"] = json.dumps(task_args, sort_keys=True)
        result.append({"vars": row_vars, "description": text[:80], "metadata": {"inspect_task": spec, "sample_id": sample_id}})
    return result


def parse_task_arg(text: str) -> tuple[str, Any]:
    key, sep, value = text.partition("=")
    if not sep or not key:
        raise SystemExit(f"--task-arg takes key=value, not {text}")
    try:
        return key, json.loads(value)
    except json.JSONDecodeError:
        return key, value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("task", help="file.py@function or package/name")
    parser.add_argument("--limit", type=int, help="only the first N samples")
    parser.add_argument("--task-arg", "-T", action="append", default=[], help="key=value passed to the task (repeatable)")
    args = parser.parse_args(argv)
    task_args = dict(parse_task_arg(item) for item in args.task_arg)
    found = rows(args.task, task_args, args.limit)
    if len(found) > MAX_ROWS:
        print(f"{len(found)} samples; one dataset file holds at most {MAX_ROWS}. Use --limit or split the output.", file=sys.stderr)
        return 2
    for row in found:
        print(json.dumps(row, ensure_ascii=False))
    print(f"{len(found)} cases from {args.task}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
