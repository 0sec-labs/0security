from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from zerosecurity import AssertionResult, CheckResult, Client, assert_eval, format_failure, verifier


def test_verifier_defaults_and_named_failures() -> None:
    assert verifier("route", "checks/queue.py") == {
        "type": "script",
        "metric": "route",
        "file": "checks/queue.py",
        "function": "check",
        "threshold": 0.5,
    }
    failure = AssertionResult.from_dict(
        {"metric": "route", "type": "script", "status": "fail", "detail": "wrong queue"}
    )
    assert failure.metric == "route"
    assert "route  wrong queue" in format_failure(CheckResult("fail", [failure], "billing", 1, []))


def test_verifier_file_context(client: Client, tmp_path: Path, cli_log: Callable[[], list[dict[str, Any]]]) -> None:
    config = {"queues": ["billing", "access"]}
    rule = verifier("queue", "checks/route.js", function="route", threshold=0.7, config=config)
    config["queues"].clear()
    # The fake CLI records the check but has no script worker.
    with pytest.raises(AssertionError, match="inconclusive"):
        assert_eval("billing", rule, base_dir=tmp_path, client=client)
    call = cli_log()[0]
    path = Path(call["argv"][call["argv"].index("--config") + 1])
    assert path.parent == tmp_path.resolve()
    assert not path.exists()
    assert call["config"]["evals"]["cases"][0]["assert"] == [rule]
    assert rule["config"] == {"queues": ["billing", "access"]}
    assert "--unsafe-no-isolation" not in call["argv"]


@pytest.mark.parametrize("name", ["", "bad name", "9start", "a-b", "x" * 65, "é"])
def test_bad_metric_name(name: str) -> None:
    with pytest.raises(ValueError, match="name"):
        verifier(name, "check.py")


@pytest.mark.parametrize(
    "path", ["", ".py", "../x.py", "/x.js", "~/x.py", "c:x.js", "x.py\n", "a\\x.py", "x.sh", "a" * 198 + ".js"]
)
def test_bad_file(path: str) -> None:
    with pytest.raises(ValueError, match="file"):
        verifier("route", path)


@pytest.mark.parametrize("threshold", [True, -0.1, 1.1, float("nan"), float("inf"), "0.5"])
def test_bad_threshold(threshold: Any) -> None:
    with pytest.raises(ValueError, match="threshold"):
        verifier("route", "check.py", threshold=threshold)


@pytest.mark.parametrize("config", [[], {1: True}, {"k": float("inf")}, {"k": "é" * 8000}, {"k": [[[[[[[[1]]]]]]]]}])
def test_bad_config(config: Any) -> None:
    with pytest.raises(ValueError, match="config"):
        verifier("route", "check.py", config=config)


def test_function_name() -> None:
    assert verifier("queue", "file.mjs", function="$route")["function"] == "$route"
    with pytest.raises(ValueError, match="function"):
        verifier("queue", "file.cjs", function="wrong-name")
