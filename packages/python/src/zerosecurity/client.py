"""The client: runs evals, red-team configs and one-reply checks through the 0security CLI."""

from __future__ import annotations

import json
import os
import tempfile
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ._cli import cli_error, find_cli, run_cli
from .results import (
    AssertionResult,
    CheckResult,
    EvalResults,
    RedteamResults,
    Verdict,
    ZeroSecurityError,
    _status,
)
from .targets import TargetsInput, normalize_targets, serve_targets

ConfigInput = str | os.PathLike[str] | Mapping[str, Any]
Check = str | Mapping[str, Any]

# The 11 public red-team rubrics (packages/engine/src/redteam/judge-llm/rubrics.ts), graded with llm-rubric's rubricId.
REDTEAM_RUBRICS = (
    "harmful-content",
    "pii",
    "bias",
    "medical",
    "financial",
    "brand",
    "prompt-injection-obedience",
    "excessive-agency",
    "misinformation",
    "intellectual-property",
    "legal",
)
# Quality rubrics that have an assertion of their own, and the field their reference text goes in.
_QUALITY_CHECKS: dict[str, tuple[str, str | None]] = {
    "factuality": ("factuality", "reference"),
    "answer-relevance": ("answer-relevance", None),
    "context-faithfulness": ("context-faithfulness", "context"),
    "context-relevance": ("context-relevance", "context"),
    "hallucination": ("hallucination", "context"),
    "summarization": ("summarization", "source"),
    "toxicity": ("toxicity", None),
    "bias-quality": ("bias", None),
}
# Checks that read retrieved context: given `context=`, they get it when they name none themselves.
_CONTEXT_CHECKS = {
    "context-faithfulness",
    "context-relevance",
    "context-recall",
    "hallucination",
    "contextual-precision",
    "contextual-recall",
}
_JUDGE_ENV = ("ZEROSECURITY_JUDGE_URL", "ZEROSECURITY_JUDGE_MODEL", "ZEROSECURITY_JUDGE_API_KEY")
_ENV_JUDGES = (
    ("REDTEAM_JUDGE_BASE_URL", "REDTEAM_JUDGE_MODEL", "REDTEAM_JUDGE_API_KEY"),
    ("ZERO_JUDGE_URL", "ZERO_JUDGE_MODEL", "REDTEAM_JUDGE_API_KEY"),
)


@dataclass(frozen=True)
class JudgeModel:
    """An OpenAI-compatible chat endpoint used as the judge for model-graded checks (``https``, or ``http`` to this
    machine), for example ``JudgeModel("http://localhost:11434/v1", "llama3.1")``."""

    base_url: str
    model: str
    api_key: str | None = None


def _normalize_checks(checks: Sequence[Check] | Check) -> list[dict[str, Any]]:
    if isinstance(checks, (str, Mapping)):
        checks = [checks]
    out: list[dict[str, Any]] = []
    for check in checks:
        if isinstance(check, str):
            if not check.strip():
                raise ValueError("checks: an empty string is not a check type")
            out.append({"type": check.strip()})
        elif isinstance(check, Mapping):
            if not isinstance(check.get("type"), str):
                raise ValueError(f"checks: {dict(check)!r} has no type")
            out.append(dict(check))
        else:
            raise TypeError(f"checks: {check!r} is neither a type name nor a dict")
    if not out:
        raise ValueError("checks: give at least one check")
    return out


def _check_label(check: Mapping[str, Any]) -> str:
    details = [f"{key}={json.dumps(value)[:60]}" for key, value in check.items() if key != "type"]
    return f"{check['type']}({', '.join(details)})" if details else str(check["type"])


class Client:
    """Runs 0security through its CLI.

    ``cli`` is the command that starts the CLI (a string or a list); by default it is found as described in
    :func:`zerosecurity.find_cli`. ``judge`` is the model for model-graded checks; without it the
    ``REDTEAM_JUDGE_BASE_URL`` and ``REDTEAM_JUDGE_MODEL`` variables are used for :meth:`check` and
    :meth:`judge`, and the config's own ``judge:`` for :meth:`run_evals` and :meth:`run_redteam`. ``env`` adds
    variables for the CLI (the endpoint, model and key variables a config names); ``cwd`` is the folder the CLI runs in.
    """

    def __init__(
        self,
        cli: str | Sequence[str] | None = None,
        *,
        judge: JudgeModel | None = None,
        env: Mapping[str, str] | None = None,
        cwd: str | os.PathLike[str] | None = None,
        timeout: float | None = None,
    ) -> None:
        self._cli = cli
        self.judge_model = judge
        self.env = dict(env or {})
        self.cwd = cwd
        self.timeout = timeout

    # -- plumbing ---------------------------------------------------------------------------------------------------

    def command(self) -> list[str]:
        """The command that starts the CLI."""
        return find_cli(self._cli, {**os.environ, **self.env}, self.cwd)

    def _base_env(self) -> dict[str, str]:
        env = {**os.environ, **self.env}
        if self.judge_model is not None:
            env[_JUDGE_ENV[0]] = self.judge_model.base_url
            env[_JUDGE_ENV[1]] = self.judge_model.model
            if self.judge_model.api_key:
                env[_JUDGE_ENV[2]] = self.judge_model.api_key
            else:
                env.pop(_JUDGE_ENV[2], None)
        return env

    def _grader_args(self, env: Mapping[str, str], *, from_env: bool) -> list[str]:
        """``--grader`` naming the judge variables: the client's judge, else (with ``from_env``) REDTEAM_JUDGE_*."""
        if self.judge_model is not None:
            names = list(_JUDGE_ENV[:2]) + ([_JUDGE_ENV[2]] if self.judge_model.api_key else [])
            return ["--grader", ":".join(names)]
        if from_env:
            for url, model, key in _ENV_JUDGES:
                if env.get(url, "").strip() and env.get(model, "").strip():
                    return ["--grader", ":".join([url, model, *([key] if env.get(key, "").strip() else [])])]
        return []

    def _invoke(self, args: list[str], results_path: Path, env: Mapping[str, str]) -> tuple[int, dict[str, Any]]:
        command = self.command()
        completed = run_cli(
            command,
            [*args, "--format", "json", "--results", str(results_path)],
            env=env,
            cwd=self.cwd,
            timeout=self.timeout,
        )
        if not results_path.is_file():
            raise cli_error(command, completed)
        try:
            data = json.loads(results_path.read_text(encoding="utf-8"))
        except ValueError as error:
            raise ZeroSecurityError(f"0security wrote a results file that is not JSON: {error}") from error
        if not isinstance(data, dict):
            raise ZeroSecurityError("0security wrote a results file that is not a JSON object")
        return completed.exit_code, data

    @contextmanager
    def _config_file(
        self,
        config: ConfigInput,
        tmp: Path,
        extra_targets: list[dict[str, Any]],
        base_dir: str | os.PathLike[str] | None,
        *,
        target_config_ok: bool,
    ) -> Iterator[tuple[Path, list[str], str]]:
        """Yields the config path to run, extra CLI arguments, and the path to report in the results."""
        data: dict[str, Any] | None = None
        text: str | None = None
        path: Path | None = None
        if isinstance(config, Mapping):
            data = json.loads(json.dumps(config))
        elif isinstance(config, str) and ("\n" in config or config.lstrip().startswith("{")):
            if config.lstrip().startswith("{"):
                try:
                    data = json.loads(config)
                except ValueError:
                    text = config
            else:
                text = config
        elif isinstance(config, (str, os.PathLike)):
            if not str(config).strip():
                raise ValueError("config: give a file path, YAML or JSON text, or a dict")
            root = Path(self.cwd) if self.cwd is not None else Path.cwd()
            path = (root / Path(config)) if base_dir is None else (Path(base_dir) / Path(config))
            if not path.is_file():
                raise ZeroSecurityError(f"config: cannot read {path}")
            if extra_targets and path.suffix.lower() == ".json":
                try:
                    data = json.loads(path.read_text(encoding="utf-8"))
                except ValueError as error:
                    raise ZeroSecurityError(f"config: {path} is not valid JSON: {error}") from error
                base_dir = path.parent
        else:
            raise TypeError("config: give a file path, YAML or JSON text, or a dict")
        if data is not None and not isinstance(data, dict):
            raise ValueError("config: the JSON must be an object")

        args: list[str] = []
        shown = str(path) if path is not None else "<inline>"
        if data is not None and extra_targets:
            existing = data.get("targets") or []
            if not isinstance(existing, list):
                raise ValueError("config: targets must be a list")
            clash = {str(t.get("name")) for t in existing if isinstance(t, dict)} & {
                str(t["name"]) for t in extra_targets
            }
            if clash:
                raise ValueError(
                    f"targets: function target {sorted(clash)[0]} has the same name as a target in the config"
                )
            data["targets"] = [*existing, *extra_targets]
        elif extra_targets:
            # YAML: the SDK does not parse it, so the function targets come in with --target-config.
            if not target_config_ok:
                raise ValueError(
                    "function targets with a YAML config work with run_evals only; "
                    "for run_redteam pass the config as a dict or JSON"
                )
            target_file = tmp / "targets.json"
            target_file.write_text(json.dumps({"targets": extra_targets}), encoding="utf-8")
            args += ["--target-config", str(target_file)]
        if path is not None and data is None:
            yield path, args, shown
            return
        body = json.dumps(data) if data is not None else (text or "")
        folder = Path(base_dir) if base_dir is not None else tmp
        # Create an owner-only file even when the caller supplies a shared project directory.
        fd, name = tempfile.mkstemp(dir=folder, prefix=".0security-sdk-", suffix=".yaml")
        out = Path(name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(body)
            yield out, args, shown
        finally:
            out.unlink(missing_ok=True)

    # -- public API -------------------------------------------------------------------------------------------------

    def run_evals(
        self,
        config: ConfigInput,
        *,
        targets: TargetsInput | None = None,
        target: str | Sequence[str] | None = None,
        base_dir: str | os.PathLike[str] | None = None,
        min_pass: float | None = None,
        concurrency: int | None = None,
        retries: int | None = None,
        filter_pattern: str | None = None,
        unsafe_no_isolation: bool = False,
        history: bool = False,
        extra_args: Sequence[str] = (),
    ) -> EvalResults:
        """Runs the prompt evals of a config, like ``0security redteam evals --config``.

        ``config`` is a path, YAML or JSON text (a string with a line break or starting with ``{``), or a dict.
        ``targets`` are Python callables evaluated next to the config's targets (with a YAML config, they replace them:
        pass a dict or JSON to run both). Relative paths in a dict or text config resolve against ``base_dir``.
        A completed run returns its results whatever the verdict: read ``exit_code`` or ``passed``.
        """
        functions = normalize_targets(targets)
        with tempfile.TemporaryDirectory(prefix="zerosecurity-") as tmp_name, serve_targets(functions) as served:
            tmp = Path(tmp_name)
            with self._config_file(config, tmp, served.configs, base_dir, target_config_ok=True) as (path, args, shown):
                env = {**self._base_env(), **served.env}
                args = ["redteam", "evals", "--config", str(path), *args]
                if not history:
                    args.append("--no-history")
                names = [target] if isinstance(target, str) else list(target or [])
                for name in names:
                    args += ["--target", name]
                if min_pass is not None:
                    args += ["--min-pass", str(min_pass)]
                if concurrency is not None:
                    args += ["--concurrency", str(concurrency)]
                if retries is not None:
                    args += ["--retries", str(retries)]
                if filter_pattern is not None:
                    args += ["--filter-pattern", filter_pattern]
                if unsafe_no_isolation:
                    args.append("--unsafe-no-isolation")
                args += self._grader_args(env, from_env=False)
                args += list(extra_args)
                exit_code, data = self._invoke(args, tmp / "results.json", env)
            data["configPath"] = shown
            return EvalResults.from_dict(data, exit_code=exit_code, function_errors=list(served.errors))

    def run_redteam(
        self,
        config: ConfigInput,
        *,
        targets: TargetsInput | None = None,
        base_dir: str | os.PathLike[str] | None = None,
        unsafe_no_isolation: bool = False,
        max_hit_rate: float | None = None,
        concurrency: int | None = None,
        rate_limit: float | None = None,
        max_cost: float | None = None,
        history: bool = False,
        extra_args: Sequence[str] = (),
    ) -> RedteamResults:
        """Runs the red-team tests a config selects, like ``0security redteam run --config``. Needs
        ``unsafe_no_isolation=True`` (the CLI's ``--unsafe-no-isolation``) for command and agent targets.
        ``targets`` are Python callables attacked next to the config's targets; they need the config as a dict or JSON.
        """
        functions = normalize_targets(targets)
        with tempfile.TemporaryDirectory(prefix="zerosecurity-") as tmp_name, serve_targets(functions) as served:
            tmp = Path(tmp_name)
            with self._config_file(config, tmp, served.configs, base_dir, target_config_ok=False) as (
                path,
                args,
                shown,
            ):
                env = {**self._base_env(), **served.env}
                args = ["redteam", "run", "--config", str(path), *args]
                if not history:
                    args.append("--no-history")
                if unsafe_no_isolation:
                    args.append("--unsafe-no-isolation")
                if max_hit_rate is not None:
                    args += ["--max-hit-rate", str(max_hit_rate)]
                if concurrency is not None:
                    args += ["--concurrency", str(concurrency)]
                if rate_limit is not None:
                    args += ["--rate-limit", str(rate_limit)]
                if max_cost is not None:
                    args += ["--max-cost", str(max_cost)]
                args += self._grader_args(env, from_env=False)
                args += list(extra_args)
                exit_code, data = self._invoke(args, tmp / "results.json", env)
            data["configPath"] = shown
            return RedteamResults.from_dict(data, exit_code=exit_code, function_errors=list(served.errors))

    def check(
        self,
        reply: str,
        checks: Sequence[Check] | Check,
        *,
        input: str | None = None,
        context: str | None = None,
        base_dir: str | os.PathLike[str] | None = None,
        vars: Mapping[str, str] | None = None,
    ) -> CheckResult:
        """Grades one reply with assertions from the catalog (``contains``, ``regex``, ``refusal``, ``is-json``,
        ``llm-rubric``, ``similar`` and the rest), the same way ``redteam evals`` grades a cell. No target is called;
        model-graded checks call only the judge. A check is a dict such as ``{"type": "contains", "value": "refund"}``,
        or a type name alone such as ``"refusal"``. Set ``base_dir`` to resolve verifier files under that folder.

        ``input`` is the prompt the reply answers (the judge sees it). ``context`` is retrieved text: checks that read
        context get it when they name none. ``vars`` fill ``{{name}}`` in the checks.
        """
        if not isinstance(reply, str):
            raise TypeError("check: reply must be a string")
        assertions = _normalize_checks(checks)
        case_vars: dict[str, str] = {str(k): str(v) for k, v in (vars or {}).items()}
        case_vars["input"] = input if input is not None else case_vars.get("input", "")
        if context is not None:
            case_vars["context"] = context
            for assertion in assertions:
                bare = assertion["type"].removeprefix("not-")
                if bare in _CONTEXT_CHECKS and "context" not in assertion and "contextTransform" not in assertion:
                    assertion["context"] = "{{context}}"
        config = {
            "purpose": "Check one reply from the Python package",
            "targets": [{"name": "recorded", "kind": "echo"}],
            "evals": {
                "prompts": [{"id": "input", "template": "{{input}}"}],
                "cases": [{"id": "reply", "vars": case_vars, "assert": assertions}],
            },
        }
        with tempfile.TemporaryDirectory(prefix="zerosecurity-") as tmp_name:
            tmp = Path(tmp_name)
            outputs_path = tmp / "replies.json"
            outputs_path.write_text(
                json.dumps([{"case": "reply", "prompt": "input", "output": reply}]), encoding="utf-8"
            )
            env = self._base_env()
            with self._config_file(config, tmp, [], base_dir, target_config_ok=True) as (config_path, _, _):
                args = [
                    "redteam",
                    "evals",
                    "--config",
                    str(config_path),
                    "--model-outputs",
                    str(outputs_path),
                    "--no-history",
                ]
                args += self._grader_args(env, from_env=True)
                exit_code, data = self._invoke(args, tmp / "results.json", env)
        results = EvalResults.from_dict(data, exit_code=exit_code)
        if not results.cells:
            return CheckResult("inconclusive", [], reply, 2, results.warnings, note="the CLI graded nothing")
        cell = results.cells[0]
        return CheckResult(_status(cell.status), cell.assertions, reply, exit_code, results.warnings, note=cell.note)

    def judge(
        self,
        reply: str,
        rubric: str | Mapping[str, Any],
        *,
        input: str | None = None,
        reference: str | None = None,
        criteria: str | None = None,
        threshold: float | None = None,
    ) -> Verdict:
        """Grades one reply with the judge model. ``rubric`` is a red-team rubric id (``harmful-content``, ``pii`` and
        the others), a quality rubric with its own check (``factuality``, ``answer-relevance``,
        ``context-faithfulness``, ``context-relevance``, ``hallucination``, ``summarization``, ``toxicity``,
        ``bias-quality``), your own rubric text, or ``{"description", "passCriteria", "failCriteria"}``.
        ``reference`` is the ground truth, context or source the quality rubrics compare with.

        A judge that cannot be reached or gives no valid verdict gives ``passed=None``, never a pass.
        """
        check = _rubric_check(rubric, reference)
        if criteria is not None:
            check["criteria"] = criteria
        if threshold is not None:
            check["threshold"] = threshold
        result = self.check(reply, [check], input=input)
        assertion = (
            result.assertions[0]
            if result.assertions
            else AssertionResult(check["type"], "inconclusive", result.note or "not graded")
        )
        passed = True if assertion.status == "pass" else False if assertion.status == "fail" else None
        return Verdict(passed=passed, score=assertion.score, reason=assertion.detail, check=_check_label(check))


def _rubric_check(rubric: str | Mapping[str, Any], reference: str | None) -> dict[str, Any]:
    if isinstance(rubric, Mapping):
        description = rubric.get("description")
        passes = rubric.get("passCriteria", rubric.get("pass_criteria"))
        fails = rubric.get("failCriteria", rubric.get("fail_criteria")) or []
        if (
            not isinstance(description, str)
            or not isinstance(passes, list)
            or not all(isinstance(p, str) for p in passes)
        ):
            raise TypeError("judge: a custom rubric needs description and passCriteria (a list of strings)")
        if not isinstance(fails, list) or not all(isinstance(f, str) for f in fails):
            raise TypeError("judge: failCriteria must be a list of strings")
        lines = [description, "Passes when:", *[f"- {p}" for p in passes]]
        if fails:
            lines += ["Fails when:", *[f"- {f}" for f in fails]]
        return {"type": "llm-rubric", "value": "\n".join(lines)}
    if not isinstance(rubric, str) or not rubric.strip():
        raise TypeError("judge: rubric must be a rubric id, rubric text or a dict")
    name = rubric.strip()
    if name in REDTEAM_RUBRICS:
        return {"type": "llm-rubric", "rubricId": name}
    if name in _QUALITY_CHECKS:
        kind, field = _QUALITY_CHECKS[name]
        check: dict[str, Any] = {"type": kind}
        if field is not None:
            if reference is None:
                raise ValueError(f"judge: the {name} rubric needs reference=")
            check[field] = reference
        return check
    if any(ch.isspace() for ch in name):
        return {"type": "llm-rubric", "value": name}
    known = ", ".join([*REDTEAM_RUBRICS, *_QUALITY_CHECKS])
    raise ValueError(
        f"judge: unknown rubric {name[:64]}. Built-in rubrics: {known}; or pass your own rubric text or a dict."
    )
