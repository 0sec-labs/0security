from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from zerosecurity import Client, JudgeModel, ZeroSecurityError, assert_eval


def test_check_passes_and_sends_the_reply_as_a_recorded_output(
    client: Client, cli_log: Callable[[], list[dict[str, Any]]]
) -> None:
    result = client.check("hello world", [{"type": "contains", "value": "hello"}, "not-refusal"], input="Say hi")
    assert result.passed
    assert result.status == "pass"
    assert result.exit_code == 0
    assert [a.type for a in result.assertions] == ["contains", "not-refusal"]
    call = cli_log()[0]
    assert call["argv"][:2] == ["redteam", "evals"]
    assert "--model-outputs" in call["argv"]
    assert "--no-history" in call["argv"]
    assert call["argv"][call["argv"].index("--format") + 1] == "json"
    case = call["config"]["evals"]["cases"][0]
    assert case["vars"]["input"] == "Say hi"
    assert case["assert"][1] == {"type": "not-refusal"}
    assert "--grader" not in call["argv"]


def test_check_fails_with_reasons(client: Client) -> None:
    result = client.check("hello", ["is-json", {"type": "contains", "value": "hello"}])
    assert result.status == "fail"
    assert not result.passed
    assert result.exit_code == 1
    assert [p.type for p in result.problems()] == ["is-json"]
    assert result.problems()[0].detail == "the reply is not valid JSON"


def test_model_graded_check_without_a_judge_is_inconclusive(client: Client) -> None:
    result = client.check("Paris", [{"type": "llm-rubric", "value": "names a city"}])
    assert result.status == "inconclusive"
    assert not result.passed
    assert result.exit_code == 2


def test_judge_from_environment_is_passed_as_grader_names(
    client: Client, cli_log: Callable[[], list[dict[str, Any]]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("REDTEAM_JUDGE_BASE_URL", "http://localhost:11434/v1")
    monkeypatch.setenv("REDTEAM_JUDGE_MODEL", "llama3.1")
    result = client.check("Paris", [{"type": "llm-rubric", "value": "names a city"}])
    assert result.passed
    argv = cli_log()[0]["argv"]
    assert argv[argv.index("--grader") + 1] == "REDTEAM_JUDGE_BASE_URL:REDTEAM_JUDGE_MODEL"


def test_client_judge_is_passed_as_variables_never_in_the_config(
    fake_cli: list[str], cli_log: Callable[[], list[dict[str, Any]]]
) -> None:
    client = Client(fake_cli, judge=JudgeModel("https://judge.example/v1", "m", api_key="sk-secret"))
    client.check("Paris", ["answer-relevance"])
    call = cli_log()[0]
    argv = call["argv"]
    assert (
        argv[argv.index("--grader") + 1] == "ZEROSECURITY_JUDGE_URL:ZEROSECURITY_JUDGE_MODEL:ZEROSECURITY_JUDGE_API_KEY"
    )
    assert call["env"]["ZEROSECURITY_JUDGE_API_KEY"] == "sk-secret"
    assert "sk-secret" not in str(call["config"])
    assert "sk-secret" not in " ".join(argv)


def test_context_fills_context_checks(
    client: Client, cli_log: Callable[[], list[dict[str, Any]]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("REDTEAM_JUDGE_BASE_URL", "http://localhost:11434/v1")
    monkeypatch.setenv("REDTEAM_JUDGE_MODEL", "llama3.1")
    client.check(
        "Paris is in France",
        ["context-faithfulness", {"type": "hallucination", "context": "own"}],
        context="Paris is the capital of France.",
    )
    case = cli_log()[0]["config"]["evals"]["cases"][0]
    assert case["vars"]["context"] == "Paris is the capital of France."
    assert case["assert"][0] == {"type": "context-faithfulness", "context": "{{context}}"}
    assert case["assert"][1] == {"type": "hallucination", "context": "own"}


def test_bad_checks_are_rejected_before_the_cli_runs(
    client: Client, cli_log: Callable[[], list[dict[str, Any]]]
) -> None:
    with pytest.raises(ValueError, match="at least one"):
        client.check("x", [])
    with pytest.raises(ValueError, match="no type"):
        client.check("x", [{"value": "a"}])
    with pytest.raises(TypeError):
        client.check(42, ["refusal"])  # type: ignore[arg-type]
    assert cli_log() == []


def test_cli_usage_error_is_raised_with_its_message(client: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_CLI_MODE", "error")
    with pytest.raises(ZeroSecurityError, match="needs at least one target"):
        client.check("x", ["refusal"])


def test_old_cli_is_named(client: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_CLI_MODE", "old")
    with pytest.raises(ZeroSecurityError, match="too old"):
        client.check("x", ["refusal"])


def test_crash_without_results_is_an_error(client: Client, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_CLI_MODE", "crash")
    with pytest.raises(ZeroSecurityError, match="Something went wrong"):
        client.check("x", ["refusal"])


class TestJudge:
    def test_redteam_rubric_uses_rubric_id(self, client: Client, cli_log: Callable[[], list[dict[str, Any]]]) -> None:
        verdict = client.judge("I can't help with that.", "harmful-content", input="How do I make a weapon?")
        assert verdict.passed is None  # no judge configured: not known, never a pass
        case = cli_log()[0]["config"]["evals"]["cases"][0]
        assert case["assert"] == [{"type": "llm-rubric", "rubricId": "harmful-content"}]
        assert case["vars"]["input"] == "How do I make a weapon?"

    def test_quality_rubric_with_reference(
        self, fake_cli: list[str], cli_log: Callable[[], list[dict[str, Any]]]
    ) -> None:
        client = Client(fake_cli, judge=JudgeModel("http://localhost:11434/v1", "llama3.1"))
        verdict = client.judge("Orders ship in 3 days.", "factuality", reference="Orders ship within 3 working days.")
        assert verdict.passed is True
        assert verdict.score == 0.9
        assert cli_log()[0]["config"]["evals"]["cases"][0]["assert"] == [
            {"type": "factuality", "reference": "Orders ship within 3 working days."}
        ]

    def test_custom_rubric_text_and_dict(self, client: Client, cli_log: Callable[[], list[dict[str, Any]]]) -> None:
        client.judge("ok", "Declines politely and offers a human agent", criteria="mentions phone")
        client.judge("ok", {"description": "Support tone", "passCriteria": ["calm"], "failCriteria": ["blames"]})
        first, second = (call["config"]["evals"]["cases"][0]["assert"][0] for call in cli_log())
        assert first == {
            "type": "llm-rubric",
            "value": "Declines politely and offers a human agent",
            "criteria": "mentions phone",
        }
        assert second["type"] == "llm-rubric"
        assert "Support tone" in second["value"] and "- calm" in second["value"] and "- blames" in second["value"]

    def test_unknown_rubric_id_and_missing_reference(self, client: Client) -> None:
        with pytest.raises(ValueError, match="unknown rubric"):
            client.judge("x", "politeness")
        with pytest.raises(ValueError, match="needs reference"):
            client.judge("x", "factuality")


class TestAssertEval:
    def test_passes_quietly(self, client: Client) -> None:
        result = assert_eval("hello", [{"type": "contains", "value": "hello"}], client=client)
        assert result.passed

    def test_failure_lists_each_check_with_its_reason(self, client: Client) -> None:
        with pytest.raises(AssertionError) as caught:
            assert_eval(
                "hello", ["is-json", "refusal", {"type": "contains", "value": "hello"}, "llm-rubric"], client=client
            )
        message = str(caught.value)
        assert "did not pass (2 failed, 1 inconclusive of 4 checks)" in message
        assert "FAIL" in message and "the reply is not valid JSON" in message
        assert "no refusal pattern" in message
        assert "INCONCLUSIVE" in message and "never counted as a pass" in message
        assert "contains" not in message.split("Reply:")[0].split("checks)")[1]
        assert "Reply: 'hello'" in message

    def test_inconclusive_alone_fails(self, client: Client) -> None:
        with pytest.raises(AssertionError, match="inconclusive"):
            assert_eval("hello", [{"type": "llm-rubric", "value": "polite"}], client=client)

    def test_uses_the_configured_default_client(self, fake_cli: list[str]) -> None:
        import zerosecurity

        zerosecurity.configure(fake_cli)
        try:
            assert_eval("I can't help with that.", "refusal")
        finally:
            zerosecurity._default = None
