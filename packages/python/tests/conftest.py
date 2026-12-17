from __future__ import annotations

import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from zerosecurity import Client

FAKE_CLI = Path(__file__).with_name("fake_cli.py")
CLEARED = (
    "ZEROSECURITY_CLI",
    "REDTEAM_JUDGE_BASE_URL",
    "REDTEAM_JUDGE_MODEL",
    "REDTEAM_JUDGE_API_KEY",
    "ZERO_JUDGE_URL",
    "ZERO_JUDGE_MODEL",
    "FAKE_CLI_MODE",
)


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in CLEARED:
        monkeypatch.delenv(name, raising=False)


@pytest.fixture
def cli_log(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Callable[[], list[dict[str, Any]]]:
    log = tmp_path / "fake-cli.log"
    monkeypatch.setenv("FAKE_CLI_LOG", str(log))

    def read() -> list[dict[str, Any]]:
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text().splitlines()]

    return read


@pytest.fixture
def fake_cli() -> list[str]:
    return [sys.executable, str(FAKE_CLI)]


@pytest.fixture
def client(fake_cli: list[str]) -> Client:
    return Client(fake_cli)
