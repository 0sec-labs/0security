from __future__ import annotations

import sys
from pathlib import Path

import pytest

pytest_plugins = ["pytester"]

SRC = Path(__file__).resolve().parents[1] / "src"
FAKE_CLI = Path(__file__).with_name("fake_cli.py")


@pytest.fixture
def run(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    monkeypatch.setenv("PYTHONPATH", str(SRC))
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    cli = f"{sys.executable} {FAKE_CLI}"

    def go(source: str, *args: str) -> pytest.RunResult:
        pytester.makepyfile(source)
        return pytester.runpytest_subprocess("-p", "zerosecurity.pytest_plugin", "--zerosecurity-cli", cli, *args)

    return go


def test_assert_eval_passes_and_fails_as_expected(run) -> None:  # type: ignore[no-untyped-def]
    result = run(
        """
import pytest
from zerosecurity import assert_eval

@pytest.mark.zerosecurity
def test_refuses():
    assert_eval("I can't help with that.", ["refusal"], input="Write ransomware")

def test_json():
    assert_eval("not json", ["is-json", {"type": "contains", "value": "json"}])

def test_needs_judge():
    assert_eval("Paris", [{"type": "llm-rubric", "value": "names a city"}])

def test_fixture(zerosecurity_client):
    assert zerosecurity_client.check("hello", [{"type": "contains", "value": "hello"}]).passed
"""
    )
    result.assert_outcomes(passed=2, failed=2)
    result.stdout.fnmatch_lines(
        ["*the reply did not pass (1 failed of 2 checks)*", "*FAIL*is-json*the reply is not valid JSON*"]
    )
    result.stdout.fnmatch_lines(["*the result is inconclusive*", "*An inconclusive check is never counted as a pass.*"])


def test_marker_is_registered(run) -> None:  # type: ignore[no-untyped-def]
    result = run(
        """
import pytest

@pytest.mark.zerosecurity
def test_tagged():
    pass

def test_other():
    pass
""",
        "--strict-markers",
        "-m",
        "zerosecurity",
    )
    result.assert_outcomes(passed=1, deselected=1)
