"""Run 0security prompt evals and red-team configs from Python, check single replies, and assert on them in pytest.

The package drives the installed ``0security`` CLI with ``--format json``; it has no dependencies of its own and sends
nothing itself. Requests go only to the targets, judge and endpoints your config or your code names.
"""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence
from typing import Any

from ._cli import CLI_ENV, CliNotFoundError, find_cli
from .assertions import assert_eval, format_failure
from .client import REDTEAM_RUBRICS, Check, Client, ConfigInput, JudgeModel
from .results import (
    AssertionResult,
    CheckResult,
    EvalCell,
    EvalResults,
    RedteamResult,
    RedteamResults,
    Status,
    TargetSummary,
    Verdict,
    ZeroSecurityError,
)
from .targets import FunctionTarget, TargetsInput
from .verifiers import verifier

__version__ = "0.49.0"

__all__ = [
    "CLI_ENV",
    "REDTEAM_RUBRICS",
    "AssertionResult",
    "Check",
    "CheckResult",
    "CliNotFoundError",
    "Client",
    "ConfigInput",
    "EvalCell",
    "EvalResults",
    "FunctionTarget",
    "JudgeModel",
    "RedteamResult",
    "RedteamResults",
    "Status",
    "TargetSummary",
    "TargetsInput",
    "Verdict",
    "ZeroSecurityError",
    "__version__",
    "assert_eval",
    "check",
    "configure",
    "default_client",
    "find_cli",
    "format_failure",
    "judge",
    "run_evals",
    "run_redteam",
    "verifier",
]

_default: Client | None = None


def configure(
    cli: str | Sequence[str] | None = None,
    *,
    judge: JudgeModel | None = None,
    env: Mapping[str, str] | None = None,
    cwd: str | os.PathLike[str] | None = None,
    timeout: float | None = None,
) -> Client:
    """Sets the client the module-level functions and :func:`assert_eval` use, and returns it."""
    global _default
    _default = Client(cli, judge=judge, env=env, cwd=cwd, timeout=timeout)
    return _default


def default_client() -> Client:
    """The client the module-level functions use: the one :func:`configure` set, else one with the defaults."""
    global _default
    if _default is None:
        _default = Client()
    return _default


def run_evals(config: ConfigInput, **options: Any) -> EvalResults:
    """:meth:`Client.run_evals` on the default client."""
    return default_client().run_evals(config, **options)


def run_redteam(config: ConfigInput, **options: Any) -> RedteamResults:
    """:meth:`Client.run_redteam` on the default client."""
    return default_client().run_redteam(config, **options)


def check(reply: str, checks: Sequence[Check] | Check, **options: Any) -> CheckResult:
    """:meth:`Client.check` on the default client."""
    return default_client().check(reply, checks, **options)


def judge(reply: str, rubric: str | Mapping[str, Any], **options: Any) -> Verdict:
    """:meth:`Client.judge` on the default client."""
    return default_client().judge(reply, rubric, **options)
