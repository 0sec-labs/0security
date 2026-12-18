from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from zerosecurity import CliNotFoundError, find_cli
from zerosecurity.targets import FunctionTarget, serve_targets


def _post(url: str, body: object, auth: str | None) -> tuple[int, dict[str, object]]:
    headers = {"Content-Type": "application/json", **({"Authorization": auth} if auth else {})}
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


class TestLoopbackServer:
    def test_requires_the_token_and_stops_afterwards(self) -> None:
        with serve_targets([FunctionTarget(lambda prompt: prompt[::-1], name="rev")]) as served:
            url, auth = served.env["ZEROSECURITY_TARGET_0_URL"], served.env["ZEROSECURITY_TARGET_0_AUTH"]
            assert url.startswith("http://127.0.0.1:")
            assert _post(url, {"prompt": "abc"}, auth) == (200, {"output": "cba"})
            assert _post(url, {"prompt": "abc"}, None)[0] == 401
            assert _post(url, {"prompt": "abc"}, "Bearer wrong")[0] == 401
            assert _post(url.replace("/targets/0", "/targets/9"), {"prompt": "abc"}, auth)[0] == 404
            assert _post(url, {"no": "prompt"}, auth)[0] == 400
        with pytest.raises(urllib.error.URLError):
            _post(url, {"prompt": "abc"}, auth)

    def test_no_targets_starts_nothing(self) -> None:
        with serve_targets([]) as served:
            assert served.configs == [] and served.env == {}

    def test_each_call_gets_a_new_token(self) -> None:
        with serve_targets([FunctionTarget(str)]) as first:
            token = first.env["ZEROSECURITY_TARGET_0_AUTH"]
        with serve_targets([FunctionTarget(str)]) as second:
            assert second.env["ZEROSECURITY_TARGET_0_AUTH"] != token


class TestFindCli:
    def test_explicit_and_environment(self, tmp_path: Path) -> None:
        assert find_cli("node /x/dist/0.js") == ["node", "/x/dist/0.js"]
        assert find_cli(["node", "a b.js"]) == ["node", "a b.js"]
        assert find_cli(None, {"ZEROSECURITY_CLI": "node 0.js", "PATH": ""}) == ["node", "0.js"]

    @pytest.mark.skipif(os.name == "nt", reason="POSIX executable bits")
    def test_path_then_local_node_modules(self, tmp_path: Path) -> None:
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir()
        exe = bin_dir / "0security"
        exe.write_text("#!/bin/sh\n")
        exe.chmod(0o755)
        assert find_cli(None, {"PATH": str(bin_dir)}) == [str(exe)]
        project = tmp_path / "project"
        local = project / "node_modules" / ".bin"
        local.mkdir(parents=True)
        (local / "0security").write_text("#!/bin/sh\n")
        nested = project / "tests"
        nested.mkdir()
        assert find_cli(None, {"PATH": str(tmp_path / "empty")}, nested) == [str(local / "0security")]

    @pytest.mark.skipif(os.name == "nt", reason="POSIX file names")
    def test_install_script_location(self, tmp_path: Path) -> None:
        installed = tmp_path / ".0" / "bin" / "0security"
        installed.parent.mkdir(parents=True)
        installed.write_text("#!/bin/sh\n")
        assert find_cli(None, {"PATH": str(tmp_path / "empty"), "HOME": str(tmp_path)}, tmp_path) == [str(installed)]

    def test_not_found(self, tmp_path: Path) -> None:
        with pytest.raises(CliNotFoundError, match="ZEROSECURITY_CLI"):
            find_cli(None, {"PATH": str(tmp_path)}, tmp_path)
