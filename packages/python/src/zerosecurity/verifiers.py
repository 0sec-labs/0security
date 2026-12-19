"""Named, file-backed checks, evaluated only by the CLI's isolated script worker."""

from __future__ import annotations

import json
import re
import sys
from collections.abc import Mapping
from pathlib import PurePosixPath
from typing import Any


def _plain(value: Any, depth: int = 0) -> bool:
    if depth > 8:
        return False
    if isinstance(value, dict):
        return all(isinstance(k, str) and _plain(v, depth + 1) for k, v in value.items())
    if isinstance(value, list):
        return all(_plain(v, depth + 1) for v in value)
    if isinstance(value, (float, int)):
        return -sys.float_info.max <= value <= sys.float_info.max
    return value is None or isinstance(value, str)


def verifier(
    name: str,
    file: str,
    *,
    function: str = "check",
    threshold: float = 0.5,
    config: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a named script assertion. Resolve the file under the config folder or an explicit base_dir."""
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", name):
        raise ValueError("name must be a metric identifier of at most 64 characters")
    if not isinstance(function, str) or not re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]{0,63}", function):
        raise ValueError("function must be an identifier of at most 64 characters")
    if (
        not isinstance(file, str)
        or len(file.encode("utf-16-le")) > 400
        or re.search(r"^(/|~|[a-zA-Z]:)|[\\\x00-\x1f\x7f-\x9f]", file)
        or ".." in file.split("/")
        or PurePosixPath(file).suffix.lower() not in {".py", ".js", ".mjs", ".cjs", ".rb"}
    ):
        raise ValueError("file must be a relative .py, .js, .mjs, .cjs or .rb path inside the config folder")
    if isinstance(threshold, bool) or not isinstance(threshold, (float, int)) or not 0 <= threshold <= 1:
        raise ValueError("threshold must be a finite number from 0 to 1")
    check: dict[str, Any] = {
        "type": "script",
        "metric": name,
        "file": file,
        "function": function,
        "threshold": threshold,
    }
    if config is not None:
        if not isinstance(config, Mapping) or not _plain(dict(config)):
            raise ValueError("config must be a JSON mapping at most 8 levels deep")
        payload = json.dumps(dict(config), ensure_ascii=False, separators=(",", ":"))
        if len(payload.encode()) > 16_000:
            raise ValueError("config exceeds 16000 bytes")
        check["config"] = json.loads(payload)
    return check
