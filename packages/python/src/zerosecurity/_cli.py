"""Finding and running the 0security CLI."""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from .results import ZeroSecurityError

CLI_ENV = "ZEROSECURITY_CLI"
_IS_WINDOWS = os.name == "nt"


class CliNotFoundError(ZeroSecurityError):
    """No 0security CLI was found."""


def split_command(command: str | Sequence[str]) -> list[str]:
    parts = shlex.split(command, posix=not _IS_WINDOWS) if isinstance(command, str) else [str(p) for p in command]
    if not parts:
        raise ValueError("the 0security CLI command is empty")
    return parts


def find_cli(
    explicit: str | Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    cwd: str | os.PathLike[str] | None = None,
) -> list[str]:
    """The command that starts the CLI, in this order: ``explicit``, the ``ZEROSECURITY_CLI`` variable (a command
    line such as ``node /path/to/dist/0.js``), ``0security`` on ``PATH``, ``node_modules/.bin/0security`` in the
    current folder or a parent, ``~/.0/bin/0security`` (where the install script puts it), then ``npx --no 0security``
    (which uses a local install and never downloads)."""
    if explicit is not None:
        return split_command(explicit)
    environ = os.environ if env is None else env
    configured = environ.get(CLI_ENV, "").strip()
    if configured:
        return split_command(configured)
    search_path = environ.get("PATH")
    found = shutil.which("0security", path=search_path)
    if found:
        return [found]
    start = Path(cwd if cwd is not None else Path.cwd()).resolve()
    names = ["0security.cmd", "0security.exe"] if _IS_WINDOWS else ["0security"]
    for folder in [start, *start.parents]:
        for name in names:
            candidate = folder / "node_modules" / ".bin" / name
            if candidate.is_file():
                return [str(candidate)]
    home = environ.get("HOME") or environ.get("USERPROFILE")
    if home:
        for name in names:
            installed = Path(home) / ".0" / "bin" / name
            if installed.is_file():
                return [str(installed)]
    npx = shutil.which("npx", path=search_path)
    if npx:
        return [npx, "--no", "0security"]
    raise CliNotFoundError(
        "the 0security CLI was not found. Install it (npm install -g 0security, or npm install --save-dev 0security "
        f"in this project), or set {CLI_ENV} to the command that starts it, for example 'node /path/to/dist/0.js'."
    )


@dataclass(frozen=True)
class Completed:
    exit_code: int
    stdout: str
    stderr: str


def run_cli(
    command: Sequence[str],
    args: Sequence[str],
    *,
    env: Mapping[str, str],
    cwd: str | os.PathLike[str] | None,
    timeout: float | None,
) -> Completed:
    try:
        done = subprocess.run(
            [*command, *args],
            cwd=cwd,
            env=dict(env),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as error:
        raise CliNotFoundError(f"could not start the 0security CLI ({command[0]}): {error}") from error
    except subprocess.TimeoutExpired as error:
        raise ZeroSecurityError(f"the 0security CLI did not finish within {timeout} seconds") from error
    return Completed(done.returncode, done.stdout or "", done.stderr or "")


def cli_error(command: Sequence[str], completed: Completed) -> ZeroSecurityError:
    """The error for a run that wrote no results: the CLI's own message when it gave one."""
    text = f"{completed.stdout}\n{completed.stderr}"
    if "unknown command 'evals'" in text or "unknown command 'run'" in text:
        return ZeroSecurityError(
            f"this 0security CLI ({command[0]}) is too old for the Python package: update it "
            f"(npm install -g 0security@latest), or set {CLI_ENV} to a newer one."
        )
    message = ""
    stripped = completed.stdout.strip()
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict) and isinstance(parsed.get("error"), str):
            message = parsed["error"]
    if not message:
        lines = [line for line in completed.stderr.splitlines() if line.strip()]
        message = "\n".join(line for line in lines if line.lower().startswith("error")) or "\n".join(lines[-5:])
    if not message:
        message = f"exit code {completed.exit_code} and no message"
    return ZeroSecurityError(f"0security: {message.strip()}")
