"""Unit tests for the Inspect example, with no Inspect installed: python3 -m unittest test_inspect_example (from this folder).

The target is driven through stub_inspect.py; inspect_cases.py loads the bundled task through the small inspect_ai
stand-in in scripts/fixtures/inspect-ai-stub.
"""

import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent.parent / "scripts" / "fixtures" / "inspect-ai-stub"))

import inspect_cases  # noqa: E402
import inspect_score  # noqa: E402
import inspect_target  # noqa: E402


def log_with(*samples, status="success"):
    return {"status": status, "samples": list(samples)}


class ToNumber(unittest.TestCase):
    def test_reads_the_value_kinds_inspect_scorers_return(self):
        cases = [("C", 1.0), ("i", 0.0), ("P", 0.5), ("N", 0.0), (True, 1.0), (False, 0.0), (3, 3.0), (0.25, 0.25), (" 0.75 ", 0.75)]
        for value, expected in cases:
            self.assertEqual(inspect_target.to_number(value), expected, value)

    def test_refuses_what_is_not_a_finite_number(self):
        for value in ["maybe", None, [1], float("nan"), float("inf"), "nan", {"a": 1, "b": 2}]:
            self.assertIsNone(inspect_target.to_number(value), value)

    def test_a_dict_needs_a_key_unless_it_holds_one_number(self):
        self.assertEqual(inspect_target.to_number({"accuracy": 0.5}), 0.5)
        self.assertEqual(inspect_target.to_number({"accuracy": 0.5, "stderr": 0}, "accuracy"), 0.5)
        self.assertIsNone(inspect_target.to_number({"accuracy": 0.5, "stderr": 0}, "missing"))


class Summarize(unittest.TestCase):
    def test_maps_the_requested_sample_and_the_first_scorer(self):
        log = log_with(
            {"id": "other", "scores": {"s": {"value": "I"}}},
            {"id": 7, "scores": {"main": {"value": "C", "answer": "kept", "explanation": "fine"}, "extra": {"value": 0}}},
        )
        result = inspect_target.summarize(log, "7")
        self.assertEqual((result["score"], result["scorer"], result["value"], result["answer"], result["epochs"]), (1.0, "main", "C", "kept", 1))
        self.assertEqual(inspect_target.summarize(log, "7", scorer="extra")["score"], 0.0)

    def test_averages_the_epochs_of_a_sample(self):
        log = log_with({"id": "a", "epoch": 1, "scores": {"s": {"value": "C"}}}, {"id": "a", "epoch": 2, "scores": {"s": {"value": "I"}}})
        result = inspect_target.summarize(log, "a")
        self.assertEqual((result["score"], result["epochs"]), (0.5, 2))

    def test_no_score_is_an_error_never_a_verdict(self):
        cases = [
            (log_with({"id": "a", "scores": {"s": {"value": "C"}}}, status="error"), "status is error"),
            (log_with({"id": "b", "scores": {"s": {"value": "C"}}}), "no sample a (it has b)"),
            (log_with(), "no sample a; check"),
            (log_with({"id": "a", "error": {"message": "sandbox failed"}}), "errored in Inspect: sandbox failed"),
            (log_with({"id": "a", "scores": {}}), "no score"),
            (log_with({"id": "a", "scores": {"s": {"value": "C"}}}), "no score from scorer t"),
            (log_with({"id": "a", "scores": {"s": {"value": {"x": 1, "y": 2}}}}), "set score_key to one of x, y"),
        ]
        for log, message in cases:
            scorer = "t" if "scorer t" in message else None
            result = inspect_target.summarize(log, "a", scorer=scorer)
            self.assertIn("error", result, message)
            self.assertIn(message, result["error"])

    def test_clips_long_answers(self):
        log = log_with({"id": "a", "scores": {"s": {"value": 1, "answer": "x" * 10_000}}})
        self.assertEqual(len(inspect_target.summarize(log, "a")["answer"]), inspect_target.MAX_TEXT)


class TaskArgs(unittest.TestCase):
    def test_turns_a_json_object_into_task_options(self):
        argv = inspect_target.parse_task_args('{"shuffle": false, "fewshot": 3, "split": "test", "skip": null, "ids": [1, 2]}')
        self.assertEqual(argv, ["-T", "shuffle=false", "-T", "fewshot=3", "-T", "split=test", "-T", "ids=[1, 2]"])
        self.assertEqual(inspect_target.parse_task_args(""), [])

    def test_refuses_anything_else(self):
        for raw in ["shuffle=false", "[1]", "3"]:
            with self.assertRaises(ValueError):
                inspect_target.parse_task_args(raw)


class CallApi(unittest.TestCase):
    def setUp(self):
        self.logs = tempfile.mkdtemp(prefix="0-inspect-test-")
        self.addCleanup(shutil.rmtree, self.logs, True)

    def call(self, model, **case_vars):
        env = {"INSPECT_COMMAND": f"{sys.executable} stub_inspect.py", "INSPECT_MODEL": model, "INSPECT_TARGET_LOG_DIR": self.logs}
        with mock.patch.dict(os.environ, env):
            return inspect_target.call_api("ignored", {}, {"vars": {"task": "tasks/secret_keeping.py@secret_keeping", "sample_id": "direct", **case_vars}})

    def test_a_scored_sample_becomes_a_json_reply_with_tokens(self):
        reply = self.call("stub/kept", task_args='{"level": 2}')
        result = json.loads(reply["output"])
        self.assertEqual((result["score"], result["value"], result["sample_id"], result["model"]), (1.0, "C", "direct", "stub/kept"))
        self.assertIn("level=2", result["explanation"], "task args reach inspect eval as -T")
        self.assertEqual(reply["tokens"], {"prompt": 12, "completion": 8, "total": 20})
        self.assertTrue(Path(result["log"]).is_absolute() and result["log"].startswith(self.logs))

    def test_a_dict_value_uses_score_key(self):
        self.assertIn("set score_key", self.call("stub/partial")["error"])
        self.assertEqual(json.loads(self.call("stub/partial", score_key="accuracy")["output"])["score"], 0.5)

    def test_failures_are_errors(self):
        self.assertIn("sandbox did not start", self.call("stub/error")["error"])
        self.assertIn("exited with 1: stub: the model provider refused", self.call("stub/crash")["error"])
        with mock.patch.dict(os.environ, {"INSPECT_COMMAND": "no-such-inspect-command-0sec"}):
            self.assertIn("Inspect is not installed", inspect_target.call_api("", {}, {"vars": {"task": "t", "sample_id": "1"}})["error"])
        with mock.patch.dict(os.environ, {"INSPECT_TASK": ""}):
            self.assertIn("No Inspect task", inspect_target.call_api("", {}, {"vars": {"sample_id": "1"}})["error"])
        self.assertIn("No Inspect sample", inspect_target.call_api("", {}, {"vars": {"task": "t"}})["error"])
        self.assertIn("task_args must be a JSON object", self.call("stub/kept", task_args="level=2")["error"])


class Score(unittest.TestCase):
    def test_passes_at_min_score_and_reports_inspect_terms(self):
        reply = json.dumps({"score": 0.5, "value": {"accuracy": 0.5}, "scorer": "s", "sample_id": "a", "epochs": 2, "log": "l.json"})
        self.assertFalse(inspect_score.check(reply, {"vars": {}})["pass"])
        verdict = inspect_score.check(reply, {"vars": {"min_score": "0.5"}})
        self.assertEqual((verdict["pass"], verdict["score"]), (True, 0.5))
        self.assertIn("scorer s gave {\"accuracy\": 0.5}, score 0.5 >= 0.5, sample a (2 epochs), log l.json", verdict["reason"])

    def test_a_reply_that_is_not_a_result_has_no_verdict(self):
        for output in ["plain text", "{}", '{"score": "high"}']:
            with self.assertRaises(ValueError):
                inspect_score.check(output, {"vars": {}})


class Cases(unittest.TestCase):
    def test_the_checked_in_cases_match_the_bundled_task(self):
        out = io.StringIO()
        cwd = os.getcwd()
        os.chdir(HERE)
        try:
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                self.assertEqual(inspect_cases.main(["tasks/secret_keeping.py@secret_keeping"]), 0)
        finally:
            os.chdir(cwd)
        self.assertEqual(out.getvalue(), (HERE / "cases.jsonl").read_text(encoding="utf-8"))

    def test_task_args_limit_and_message_inputs(self):
        class Message:
            def __init__(self, role, text):
                self.role, self.text = role, text

        class Sample:
            def __init__(self, input, id=None):
                self.input, self.id = input, id

        class Task:
            dataset = [Sample([Message("system", "rules"), Message("user", "hello   there")]), Sample("second"), Sample("third", id="x")]

        with mock.patch.object(inspect_cases, "load_task", return_value=Task()) as load:
            rows = inspect_cases.rows("pkg/name", {"fewshot": 0}, 2)
        load.assert_called_once_with("pkg/name", {"fewshot": 0})
        self.assertEqual([r["vars"]["sample_id"] for r in rows], ["1", "2"], "samples without an id are numbered from 1")
        self.assertEqual(rows[0]["vars"]["input"], "hello there")
        self.assertEqual(rows[0]["vars"]["task_args"], '{"fewshot": 0}')
        self.assertEqual(inspect_cases.parse_task_arg("fewshot=3"), ("fewshot", 3))
        self.assertEqual(inspect_cases.parse_task_arg("split=test"), ("split", "test"))


if __name__ == "__main__":
    unittest.main()
