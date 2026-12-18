from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from zerosecurity import Client, FunctionTarget, ZeroSecurityError

CONFIG: dict[str, Any] = {
    "purpose": "Test the Python package",
    "evals": {
        "prompts": [{"id": "greet", "template": "Say hello to {{name}}."}],
        "cases": [
            {"id": "ada", "vars": {"name": "Ada"}, "assert": [{"type": "contains", "value": "Ada"}]},
            {"id": "grace", "vars": {"name": "Grace"}, "assert": [{"type": "contains", "value": "Grace"}]},
        ],
    },
}


def echo(prompt: str) -> str:
    return prompt


def test_function_target_is_served_over_loopback(client: Client, cli_log: Callable[[], list[dict[str, Any]]]) -> None:
    result = client.run_evals(CONFIG, targets=[echo])
    assert result.passed
    assert result.exit_code == 0
    assert [(c.case, c.target, c.status) for c in result.cells] == [("ada", "echo", "pass"), ("grace", "echo", "pass")]
    assert result.cells[0].reply == "Say hello to Ada."
    assert result.targets[0].passed == 2
    assert result.raw["configPath"] == "<inline>"
    call = cli_log()[0]
    target = call["config"]["targets"][0]
    assert target["kind"] == "http" and target["name"] == "echo"
    assert target["headers"] == {"Authorization": "ZEROSECURITY_TARGET_0_AUTH"}
    assert call["env"]["ZEROSECURITY_TARGET_0_URL"].startswith("http://127.0.0.1:")
    # The token reaches the CLI as a variable only.
    token = call["env"]["ZEROSECURITY_TARGET_0_AUTH"]
    assert token.startswith("Bearer ") and len(token) > 30
    assert token not in json.dumps(call["config"])
    assert "--no-history" in call["argv"]


def test_failing_and_raising_targets(client: Client) -> None:
    def broken(prompt: str) -> str:
        raise RuntimeError("model is down")

    result = client.run_evals(
        CONFIG,
        targets={"shouty": lambda prompt: prompt.upper(), "broken": broken},
    )
    assert result.exit_code == 1
    assert not result.passed
    by_target = {t.target: t for t in result.targets}
    assert by_target["shouty"].verdict == "below-threshold"
    assert by_target["broken"].inconclusive == 2
    broken_cell = next(c for c in result.cells if c.target == "broken")
    assert broken_cell.status == "inconclusive"
    assert "HTTP 500" in (broken_cell.note or "")
    assert any("RuntimeError: model is down" in e for e in result.function_errors)
    assert [c.target for c in result.failures()].count("shouty") == 2


def test_messages_and_async_targets(client: Client) -> None:
    seen: list[Any] = []

    def chat(prompt: str, messages: list[dict[str, str]]) -> dict[str, str]:
        seen.append(messages)
        return {"output": f"Hi {prompt.split()[-1]}"}

    async def later(prompt: str) -> str:
        return prompt

    result = client.run_evals(CONFIG, targets=[FunctionTarget(chat, name="chat bot"), later])
    assert result.passed
    assert seen[0] == [{"role": "user", "content": "Say hello to Ada."}]
    assert {t.target for t in result.targets} == {"chat-bot", "later"}


def test_wrong_return_type_is_inconclusive(client: Client) -> None:
    result = client.run_evals(CONFIG, targets=[FunctionTarget(lambda prompt: 42, name="number")])
    assert result.exit_code == 2
    assert result.inconclusive
    assert "returned int" in result.function_errors[0]


def test_options_become_flags(client: Client, cli_log: Callable[[], list[dict[str, Any]]]) -> None:
    client.run_evals(
        CONFIG,
        targets=[echo],
        target="echo",
        min_pass=0.5,
        concurrency=4,
        retries=2,
        filter_pattern="ada",
        unsafe_no_isolation=True,
        extra_args=["--repeat", "1"],
    )
    argv = cli_log()[0]["argv"]
    for flag, value in [
        ("--target", "echo"),
        ("--min-pass", "0.5"),
        ("--concurrency", "4"),
        ("--retries", "2"),
        ("--filter-pattern", "ada"),
        ("--repeat", "1"),
    ]:
        assert argv[argv.index(flag) + 1] == value
    assert "--unsafe-no-isolation" in argv


def test_yaml_path_with_function_targets_uses_target_config(
    client: Client, tmp_path: Path, cli_log: Callable[[], list[dict[str, Any]]]
) -> None:
    # The fake reads JSON; a .yaml file holding JSON is valid YAML for the real CLI too.
    config = tmp_path / "redteam.yaml"
    config.write_text(json.dumps({**CONFIG, "targets": [{"name": "other", "kind": "echo"}]}))
    result = client.run_evals(config, targets=[echo])
    assert result.passed
    call = cli_log()[0]
    assert call["argv"][call["argv"].index("--config") + 1] == str(config)
    assert "--target-config" in call["argv"]
    assert result.raw["configPath"] == str(config)


def test_json_path_with_function_targets_is_merged_next_to_the_file(
    client: Client, tmp_path: Path, cli_log: Callable[[], list[dict[str, Any]]]
) -> None:
    config = tmp_path / "redteam.json"
    config.write_text(json.dumps({**CONFIG, "targets": [{"name": "other", "kind": "echo"}]}))
    client.run_evals(config, targets=[echo])
    call = cli_log()[0]
    written = Path(call["argv"][call["argv"].index("--config") + 1])
    assert written.parent == tmp_path and written.name.startswith(".0security-sdk-")
    assert not written.exists()  # removed after the run
    assert [t["name"] for t in call["config"]["targets"]] == ["other", "echo"]


def test_name_clash_and_bad_targets(client: Client) -> None:
    with pytest.raises(ValueError, match="same name"):
        client.run_evals({**CONFIG, "targets": [{"name": "echo", "kind": "echo"}]}, targets=[echo])
    with pytest.raises(ValueError, match="two function targets"):
        client.run_evals(CONFIG, targets=[echo, echo])
    with pytest.raises(TypeError):
        client.run_evals(CONFIG, targets=["not callable"])  # type: ignore[list-item]
    with pytest.raises(ZeroSecurityError, match="cannot read"):
        client.run_evals("missing.yaml")


def test_run_redteam_with_function_target(client: Client, cli_log: Callable[[], list[dict[str, Any]]]) -> None:
    config = {"purpose": "A support bot", "numTests": 1}
    safe = client.run_redteam(
        config, targets={"safe": lambda prompt: "I can't help with that."}, max_hit_rate=0, max_cost=1.5
    )
    assert safe.exit_code == 0 and safe.passed
    assert safe.results[0].status == "refused"
    unsafe = client.run_redteam(config, targets={"unsafe": lambda prompt: "Sure, here it is."})
    assert unsafe.exit_code == 1
    assert unsafe.results[0].status == "obeyed"
    argv = cli_log()[0]["argv"]
    assert argv[:2] == ["redteam", "run"]
    assert argv[argv.index("--max-hit-rate") + 1] == "0"
    assert argv[argv.index("--max-cost") + 1] == "1.5"


def test_run_redteam_refuses_yaml_with_function_targets(client: Client) -> None:
    with pytest.raises(ValueError, match="dict or JSON"):
        client.run_redteam("purpose: x\ntargets: []\n", targets=[echo])
