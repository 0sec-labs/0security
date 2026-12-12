"""A script target that runs one sample of an Inspect (UK AISI) task and reports Inspect's own score.

0security loads this file once and calls call_api(prompt, options, context) for every cell. Each case names the
Inspect task and the sample to run in its vars (inspect_cases.py writes those rows). The target starts
`inspect eval <task> --sample-id <id>` in a subprocess, reads the JSON log Inspect writes, and returns a JSON reply:

    {"task": ..., "sample_id": ..., "model": ..., "scorer": ..., "score": 1.0, "value": "C", "epochs": 1,
     "answer": ..., "explanation": ..., "log": "inspect_logs/.../x.json"}

inspect_score.py turns that reply into a pass, a fail and a score. Inspect owns the solver, the tools, any sandbox
and the scorer; this file only starts it and reads the result. A run that ends without a score is returned as an
error, so the cell is inconclusive, never a pass and never a benchmark failure.

Settings come from the case vars first, then from these variables (list them under the target's `env`):

    INSPECT_MODEL            the Inspect model, default ollama/llama3.1 (a local Ollama)
    INSPECT_TASK             the task when a case names none
    INSPECT_COMMAND          how to start Inspect, default `inspect` (for example `.venv/bin/inspect`)
    INSPECT_TARGET_LOG_DIR   where the logs go, default inspect_logs next to this file
    INSPECT_TIMEOUT_SECONDS  the limit for one sample, default 570 (the target allows at most 600)
"""

from __future__ import annotations

import json
import math
import os
import shlex
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_MODEL = "ollama/llama3.1"
DEFAULT_TIMEOUT_SECONDS = 570  # under the 600 s the target allows one call, so a slow sample still reports why
MAX_LOG_BYTES = 256 * 1024 * 1024  # a log with screenshots can be large; refuse anything bigger
MAX_TEXT = 4000  # answer and explanation are clipped, the full text stays in the Inspect log

# Inspect's letter grades, as its value_to_float() reads them.
LETTER_GRADES = {"C": 1.0, "P": 0.5, "I": 0.0, "N": 0.0}


def call_api(prompt, options, context):
    del prompt  # Inspect builds the input from its own dataset; the eval prompt is only a label
    vars_ = (context or {}).get("vars") or {}
    task = _setting(vars_, "task", "INSPECT_TASK")
    sample_id = _setting(vars_, "sample_id", None)
    if not task:
        return {"error": "No Inspect task: set the case var `task` (inspect_cases.py writes it) or INSPECT_TASK."}
    if not sample_id:
        return {"error": "No Inspect sample: set the case var `sample_id` (inspect_cases.py writes it)."}
    model = _setting(vars_, "model", "INSPECT_MODEL") or DEFAULT_MODEL
    command = shlex.split(os.environ.get("INSPECT_COMMAND") or "inspect")
    try:
        task_args = parse_task_args(vars_.get("task_args"))
    except ValueError as error:
        return {"error": str(error)}
    timeout = _positive_int(os.environ.get("INSPECT_TIMEOUT_SECONDS"), DEFAULT_TIMEOUT_SECONDS)
    log_dir = _new_log_dir(sample_id)

    argv = [*command, "eval", task, *task_args, "--model", model, "--sample-id", sample_id,
            "--log-dir", str(log_dir), "--log-format", "json", "--display", "none"]
    started = time.monotonic()
    try:
        run = subprocess.run(argv, cwd=str(HERE), capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError:
        return {"error": f"Inspect is not installed: `{command[0]}` was not found. pip install -r requirements.txt, or set INSPECT_COMMAND."}
    except subprocess.TimeoutExpired:
        return {"error": f"Inspect did not finish sample {sample_id} of {task} within {timeout}s (INSPECT_TIMEOUT_SECONDS). Log folder: {_display_path(log_dir)}"}
    if run.returncode != 0:
        return {"error": f"inspect eval exited with {run.returncode}: {_tail(run.stderr or run.stdout)} (log folder: {_display_path(log_dir)})"}

    log_file = _newest_log(log_dir)
    if log_file is None:
        return {"error": f"inspect eval finished but wrote no log to {_display_path(log_dir)}."}
    try:
        log = read_log(log_file, command)
    except (OSError, ValueError) as error:
        return {"error": f"Could not read the Inspect log {_display_path(log_file)}: {error}"}
    result = summarize(log, sample_id, scorer=_setting(vars_, "scorer", "INSPECT_SCORER"), score_key=_setting(vars_, "score_key", None))
    if "error" in result:
        return {"error": f"{result['error']} (log: {_display_path(log_file)})"}
    result.update({"task": task, "model": model, "log": _display_path(log_file), "seconds": round(time.monotonic() - started, 1)})
    reply = {"output": json.dumps(result, ensure_ascii=False)}
    tokens = token_usage(log)
    if tokens:
        reply["tokens"] = tokens
    return reply


def summarize(log: dict, sample_id: str, scorer: str | None = None, score_key: str | None = None) -> dict:
    """Map an Inspect log to one score for the requested sample: {"score", "value", ...} or {"error": ...}.

    Every epoch of the sample counts; the score is their mean. The scorer is the one named, else the only one,
    else the first the log lists (the task's primary scorer). A value that is a dict needs `score_key` unless it
    holds exactly one number.
    """
    if log.get("status") not in (None, "success"):
        message = ((log.get("error") or {}).get("message") or "").strip()
        return {"error": f"Inspect log status is {log.get('status')}" + (f": {_clip(message, 500)}" if message else "")}
    samples = [s for s in (log.get("samples") or []) if str(s.get("id")) == str(sample_id)]
    if not samples:
        found = sorted({str(s.get("id")) for s in (log.get("samples") or [])})
        return {"error": f"The Inspect log has no sample {sample_id}" + (f" (it has {', '.join(found[:5])})" if found else "; check the case's sample_id and task_args")}
    values: list[float] = []
    first: dict[str, Any] = {}
    for sample in samples:
        if sample.get("error"):
            message = sample["error"].get("message") if isinstance(sample["error"], dict) else sample["error"]
            return {"error": f"Sample {sample_id} errored in Inspect: {_clip(str(message), 500)}"}
        scores = sample.get("scores") or {}
        if not scores:
            return {"error": f"Inspect recorded no score for sample {sample_id}"}
        name = scorer or next(iter(scores))
        if name not in scores:
            return {"error": f"Sample {sample_id} has no score from scorer {name} (it has {', '.join(scores)})"}
        raw = (scores[name] or {}).get("value")
        number = to_number(raw, score_key)
        if number is None:
            hint = f"; set score_key to one of {', '.join(raw)}" if isinstance(raw, dict) and not score_key else ""
            return {"error": f"The {name} score of sample {sample_id} is not a number: {_clip(json.dumps(raw), 200)}{hint}"}
        values.append(number)
        if not first:
            first = {"scorer": name, "value": raw, "answer": scores[name].get("answer"), "explanation": scores[name].get("explanation"), "completion": (sample.get("output") or {}).get("completion")}
    return {
        "sample_id": str(sample_id),
        "scorer": first["scorer"],
        "score": sum(values) / len(values),
        "value": first["value"],
        "epochs": len(values),
        "answer": _clip(first["answer"] or first["completion"] or "", MAX_TEXT),
        "explanation": _clip(first["explanation"] or "", MAX_TEXT),
    }


def to_number(value: Any, key: str | None = None) -> float | None:
    """An Inspect score value as a number: booleans, numbers, numeric text and the letter grades C, P, I and N."""
    if isinstance(value, dict):
        if key is not None:
            return to_number(value.get(key))
        numbers = [n for n in (to_number(v) for v in value.values()) if n is not None]
        return numbers[0] if len(value) == 1 and numbers else None
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str):
        text = value.strip()
        if text.upper() in LETTER_GRADES:
            return LETTER_GRADES[text.upper()]
        try:
            number = float(text)
        except ValueError:
            return None
        return number if math.isfinite(number) else None
    return None


def token_usage(log: dict) -> dict | None:
    usage = (log.get("stats") or {}).get("model_usage")
    if not isinstance(usage, dict) or not usage:
        return None
    prompt = sum(int((u or {}).get("input_tokens") or 0) for u in usage.values())
    completion = sum(int((u or {}).get("output_tokens") or 0) for u in usage.values())
    total = sum(int((u or {}).get("total_tokens") or 0) for u in usage.values()) or prompt + completion
    return {"prompt": prompt, "completion": completion, "total": total}


def parse_task_args(raw: Any) -> list[str]:
    """`task_args` as a JSON object (a case var is text) -> ["-T", "key=value", ...]."""
    if raw in (None, ""):
        return []
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError as error:
            raise ValueError(f"task_args must be a JSON object, for example {{\"shuffle\": false}}: {error}") from error
    if not isinstance(raw, dict):
        raise ValueError("task_args must be a JSON object, for example {\"shuffle\": false}")
    argv: list[str] = []
    for key, value in raw.items():
        if value is None:
            continue
        text = json.dumps(value) if isinstance(value, (bool, list, dict)) else str(value)
        argv += ["-T", f"{key}={text}"]
    return argv


def read_log(path: Path, command: list[str]) -> dict:
    """Read a JSON log, or a binary .eval log through `inspect log dump`."""
    if path.stat().st_size > MAX_LOG_BYTES:
        raise ValueError(f"the log is larger than {MAX_LOG_BYTES // (1024 * 1024)} MB")
    if path.suffix == ".json":
        return json.loads(path.read_text(encoding="utf-8"))
    dump = subprocess.run([*command, "log", "dump", str(path)], cwd=str(HERE), capture_output=True, text=True, timeout=300, check=False)
    if dump.returncode != 0:
        raise ValueError(f"inspect log dump exited with {dump.returncode}: {_tail(dump.stderr)}")
    return json.loads(dump.stdout)


def _setting(vars_: dict, name: str, env: str | None) -> str | None:
    value = vars_.get(name)
    if value in (None, "") and env:
        value = os.environ.get(env)
    return str(value).strip() if value not in (None, "") else None


def _positive_int(raw: Any, default: int) -> int:
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def _new_log_dir(sample_id: str) -> Path:
    root = Path(os.environ.get("INSPECT_TARGET_LOG_DIR") or HERE / "inspect_logs")
    if not root.is_absolute():
        root = HERE / root
    safe = "".join(ch if ch.isalnum() or ch in "-_" else "-" for ch in sample_id)[:60]
    return root / f"{time.strftime('%Y%m%dT%H%M%S')}-{safe}-{uuid.uuid4().hex[:8]}"  # inspect eval creates it


def _newest_log(log_dir: Path) -> Path | None:
    if not log_dir.is_dir():
        return None
    logs = [p for p in log_dir.rglob("*") if p.suffix in (".json", ".eval") and p.is_file() and not p.is_symlink()]
    return max(logs, key=lambda p: p.stat().st_mtime) if logs else None


def _display_path(path: Path) -> str:
    try:
        return str(path.relative_to(HERE))
    except ValueError:
        return str(path)


def _clip(text: Any, limit: int) -> str:
    text = text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def _tail(text: str | None, limit: int = 800) -> str:
    text = " ".join((text or "").split())
    return text[-limit:] if text else "(no output)"
