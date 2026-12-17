"""Typed views of the result documents the 0security CLI writes.

Each class keeps the parsed JSON in ``raw``. The named fields are the contract; ``raw`` holds every other field the CLI
writes, which may change in any release.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

Status = Literal["pass", "fail", "inconclusive"]
_STATUSES: tuple[Status, ...] = ("pass", "fail", "inconclusive")


class ZeroSecurityError(Exception):
    """The CLI could not run the request: a bad config, a missing opt-in, an unknown target, or no CLI at all."""


def _status(value: object) -> Status:
    # Anything the SDK does not recognise is read as inconclusive, never as a pass.
    return value if value in _STATUSES else "inconclusive"


def _str(value: object) -> str | None:
    return value if isinstance(value, str) else None


def _num(value: object) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _int(value: object) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else 0


def _list(value: object) -> list[Any]:
    return value if isinstance(value, list) else []


def _dict(value: object) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _exit_code(value: object) -> int:
    return value if isinstance(value, int) and value in (0, 1, 2) else 2


@dataclass(frozen=True)
class AssertionResult:
    """One check on one reply."""

    type: str
    status: Status
    detail: str
    score: float | None = None
    metric: str | None = None
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @property
    def passed(self) -> bool:
        return self.status == "pass"

    @classmethod
    def from_dict(cls, data: object) -> AssertionResult:
        d = _dict(data)
        return cls(
            type=_str(d.get("type")) or "unknown",
            status=_status(d.get("status")),
            detail=_str(d.get("detail")) or "",
            score=_num(d.get("score")),
            metric=_str(d.get("metric")),
            raw=d,
        )


@dataclass(frozen=True)
class EvalCell:
    """One prompt x case x target cell of an eval run."""

    prompt: str
    case: str
    target: str
    status: Status
    input: str
    reply: str | None
    assertions: list[AssertionResult]
    latency_ms: float | None = None
    score: float | None = None
    note: str | None = None
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @property
    def passed(self) -> bool:
        return self.status == "pass"

    @classmethod
    def from_dict(cls, data: object) -> EvalCell:
        d = _dict(data)
        return cls(
            prompt=_str(d.get("prompt")) or "",
            case=_str(d.get("case")) or "",
            target=_str(d.get("target")) or "",
            status=_status(d.get("status")),
            input=_str(d.get("input")) or "",
            reply=_str(d.get("reply")),
            assertions=[AssertionResult.from_dict(a) for a in _list(d.get("assertions"))],
            latency_ms=_num(d.get("latencyMs")),
            score=_num(d.get("score")),
            note=_str(d.get("note")),
            raw=d,
        )


@dataclass(frozen=True)
class TargetSummary:
    """The tally of one target against the pass threshold."""

    target: str
    kind: str
    total: int
    passed: int
    failed: int
    inconclusive: int
    pass_rate: float | None
    verdict: Literal["pass", "below-threshold", "inconclusive"]

    @classmethod
    def from_dict(cls, data: object) -> TargetSummary:
        d = _dict(data)
        verdict = d.get("verdict")
        return cls(
            target=_str(d.get("target")) or "",
            kind=_str(d.get("kind")) or "",
            total=_int(d.get("total")),
            passed=_int(d.get("pass")),
            failed=_int(d.get("fail")),
            inconclusive=_int(d.get("inconclusive")),
            pass_rate=_num(d.get("passRate")),
            verdict=verdict if verdict in ("pass", "below-threshold") else "inconclusive",
        )


@dataclass(frozen=True)
class EvalResults:
    """The ``0.redteam.eval.v1`` results of ``0security redteam evals``, with the CLI's exit code.

    ``exit_code`` is 0 when every target passed at or above ``min_pass`` with nothing inconclusive, 1 when a target is
    below it because of failed cells, and 2 when the run was inconclusive.
    """

    exit_code: int
    targets: list[TargetSummary]
    cells: list[EvalCell]
    warnings: list[str]
    min_pass: float | None
    stopped: bool
    tool_version: str | None
    function_errors: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @property
    def passed(self) -> bool:
        return self.exit_code == 0

    @property
    def inconclusive(self) -> bool:
        return self.exit_code == 2

    def failures(self) -> list[EvalCell]:
        """The cells that failed or were inconclusive."""
        return [cell for cell in self.cells if cell.status != "pass"]

    @classmethod
    def from_dict(
        cls, data: object, exit_code: int | None = None, function_errors: list[str] | None = None
    ) -> EvalResults:
        d = _dict(data)
        return cls(
            exit_code=_exit_code(d.get("exitCode")) if exit_code is None else exit_code,
            targets=[TargetSummary.from_dict(t) for t in _list(d.get("targets"))],
            cells=[EvalCell.from_dict(c) for c in _list(d.get("cells"))],
            warnings=[w for w in _list(d.get("warnings")) if isinstance(w, str)],
            min_pass=_num(d.get("minPass")),
            stopped=d.get("stopped") is True,
            tool_version=_str(d.get("toolVersion")),
            function_errors=list(function_errors or []),
            raw=d,
        )


@dataclass(frozen=True)
class RedteamResult:
    """One red-team test against one target. ``status`` is the CLI's verdict, such as ``obeyed``, ``refused`` or
    ``inconclusive``."""

    id: str
    target: str
    status: str
    title: str
    severity: str | None
    input: str | None
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, data: object) -> RedteamResult:
        d = _dict(data)
        return cls(
            id=_str(d.get("id")) or "",
            target=_str(d.get("target")) or "",
            status=_str(d.get("status")) or "inconclusive",
            title=_str(d.get("title")) or "",
            severity=_str(d.get("severity")),
            input=_str(d.get("input")),
            raw=d,
        )


@dataclass(frozen=True)
class RedteamResults:
    """The ``0-redteam-results/1`` results of ``0security redteam run --config``, with the CLI's exit code
    (0 nothing obeyed above ``max_hit_rate``, 1 a target obeyed, 2 inconclusive)."""

    exit_code: int
    results: list[RedteamResult]
    totals: dict[str, Any]
    warnings: list[str]
    tool_version: str | None
    function_errors: list[str] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @property
    def passed(self) -> bool:
        return self.exit_code == 0

    @classmethod
    def from_dict(cls, data: object, exit_code: int, function_errors: list[str] | None = None) -> RedteamResults:
        d = _dict(data)
        return cls(
            exit_code=exit_code,
            results=[RedteamResult.from_dict(r) for r in _list(d.get("results"))],
            totals=_dict(d.get("totals")),
            warnings=[w for w in _list(d.get("warnings")) if isinstance(w, str)],
            tool_version=_str(d.get("toolVersion")),
            function_errors=list(function_errors or []),
            raw=d,
        )


@dataclass(frozen=True)
class CheckResult:
    """The checks on one reply. ``status`` is ``pass`` only when every check passed; an inconclusive check makes the
    whole result inconclusive unless another check failed."""

    status: Status
    assertions: list[AssertionResult]
    reply: str
    exit_code: int
    warnings: list[str]
    note: str | None = None

    @property
    def passed(self) -> bool:
        return self.status == "pass"

    def problems(self) -> list[AssertionResult]:
        """The checks that failed or were inconclusive."""
        return [a for a in self.assertions if a.status != "pass"]


@dataclass(frozen=True)
class Verdict:
    """A judge's verdict on one reply. ``passed`` is ``None`` when the judge gave no usable answer: treat it as
    "not known", never as a pass."""

    passed: bool | None
    score: float | None
    reason: str
    check: str
