"""``assert_eval``: check one reply and raise a readable ``AssertionError`` unless every check passed."""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence

from .client import Check, Client
from .results import CheckResult

_REPLY_SHOWN = 300


def format_failure(result: CheckResult) -> str:
    """The message of a failed :func:`assert_eval`: one line per failed or inconclusive check, with its reason."""
    failed = [a for a in result.assertions if a.status == "fail"]
    unknown = [a for a in result.assertions if a.status == "inconclusive"]
    total = len(result.assertions)
    if result.status == "inconclusive":
        head = f"0security: the result is inconclusive ({len(unknown)} of {total} checks could not be decided)"
    else:
        parts = [f"{len(failed)} failed"] + ([f"{len(unknown)} inconclusive"] if unknown else [])
        head = f"0security: the reply did not pass ({', '.join(parts)} of {total} checks)"
    lines = [head]
    width = max((len(a.metric or a.type) for a in result.assertions), default=0)
    for assertion in result.assertions:
        if assertion.status == "pass":
            continue
        score = f" (score {assertion.score:.2f})" if assertion.score is not None else ""
        lines.append(
            f"  {assertion.status.upper():<12} {assertion.metric or assertion.type:<{width}}  {assertion.detail}{score}"
        )
    if result.note:
        lines.append(f"  note: {result.note}")
    if unknown or result.status == "inconclusive":
        lines.append("An inconclusive check is never counted as a pass.")
    shown = result.reply if len(result.reply) <= _REPLY_SHOWN else result.reply[:_REPLY_SHOWN] + "..."
    lines.append(f"Reply: {shown!r}")
    return "\n".join(lines)


def assert_eval(
    reply: str,
    checks: Sequence[Check] | Check,
    input: str | None = None,
    context: str | None = None,
    *,
    vars: Mapping[str, str] | None = None,
    client: Client | None = None,
    base_dir: str | os.PathLike[str] | None = None,
) -> CheckResult:
    """Grades ``reply`` with ``checks`` (see :meth:`Client.check`) and raises ``AssertionError`` unless every check
    passed. An inconclusive check (no judge configured, an unreachable judge) fails the assertion too. Returns the
    result when it passed."""
    __tracebackhide__ = True
    from . import default_client

    result = (client or default_client()).check(
        reply, checks, input=input, context=context, vars=vars, base_dir=base_dir
    )
    if result.status != "pass":
        raise AssertionError(format_failure(result))
    return result
