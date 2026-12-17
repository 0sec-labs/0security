"""Python functions as targets: a loopback HTTP server that the CLI calls as an ``http`` target.

The server listens on 127.0.0.1 on a random port, answers only requests that carry a random bearer token, and runs only
while one SDK call runs. The URL and the token reach the CLI as environment variables, never in the config file.
"""

from __future__ import annotations

import asyncio
import hmac
import inspect
import json
import re
import secrets
import threading
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

_MAX_BODY = 16 * 1024 * 1024
_NAME_ALLOWED = re.compile(r"[^A-Za-z0-9_.:-]+")
BODY_TEMPLATE = '{"prompt": "{{prompt}}", "messages": {{messages}}}'


@dataclass(frozen=True)
class FunctionTarget:
    """A Python callable to evaluate. It gets the rendered prompt and returns the reply text.

    If the callable has a ``messages`` parameter it also gets the conversation as a list of ``{"role", "content"}``
    dicts (the prompt as one user message for a plain prompt). It may be ``async``. If it raises or returns something
    other than a string (or a dict with an ``output`` string), that cell is inconclusive, never a pass.
    Calls can run in parallel threads with ``concurrency`` above 1.
    """

    fn: Callable[..., Any]
    name: str | None = None
    timeout_seconds: int = 300

    def resolved_name(self) -> str:
        raw = self.name if self.name is not None else getattr(self.fn, "__name__", "function")
        return _NAME_ALLOWED.sub("-", str(raw)).strip("-")[:64] or "function"


TargetsInput = Sequence[Callable[..., Any] | FunctionTarget] | Mapping[str, Callable[..., Any]]


def normalize_targets(targets: TargetsInput | None) -> list[FunctionTarget]:
    if targets is None:
        return []
    if isinstance(targets, Mapping):
        items: list[FunctionTarget] = [FunctionTarget(fn, name=name) for name, fn in targets.items()]
    else:
        items = []
        for entry in targets:
            if isinstance(entry, FunctionTarget):
                items.append(entry)
            elif callable(entry):
                items.append(FunctionTarget(entry))
            else:
                raise TypeError(f"targets: {entry!r} is not callable")
    names = [item.resolved_name() for item in items]
    duplicates = sorted({n for n in names if names.count(n) > 1})
    if duplicates:
        raise ValueError(
            f"targets: two function targets are named {duplicates[0]}; "
            "give them names with FunctionTarget(fn, name=...)"
        )
    for item in items:
        if not callable(item.fn):
            raise TypeError(f"targets: {item.fn!r} is not callable")
        if not 1 <= item.timeout_seconds <= 3600:
            raise ValueError("targets: timeout_seconds must be from 1 to 3600")
    return items


def _wants_messages(fn: Callable[..., Any]) -> bool:
    try:
        parameters = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    return "messages" in parameters or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in parameters.values())


def _call(fn: Callable[..., Any], prompt: str, messages: list[dict[str, str]]) -> str:
    result = fn(prompt, messages=messages) if _wants_messages(fn) else fn(prompt)
    if inspect.isawaitable(result):
        result = asyncio.run(_await(result))
    if isinstance(result, Mapping):
        result = result.get("output", result.get("reply"))
    if not isinstance(result, str):
        raise TypeError(f"returned {type(result).__name__}, expected a string")
    return result


async def _await(value: Any) -> Any:
    return await value


class _Server(ThreadingHTTPServer):
    daemon_threads = True
    token: str
    routes: dict[str, FunctionTarget]
    errors: list[str]
    lock: threading.Lock


class _Handler(BaseHTTPRequestHandler):
    server: _Server

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send(self, status: int, payload: Mapping[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        self._send(405, {"error": "use POST"})

    def do_POST(self) -> None:
        expected = f"Bearer {self.server.token}".encode()
        given = self.headers.get("Authorization", "").encode("utf-8", "replace")
        if not hmac.compare_digest(given, expected):
            self._send(401, {"error": "unauthorized"})
            return
        target = self.server.routes.get(self.path)
        if target is None:
            self._send(404, {"error": "no such target"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = -1
        if length < 0 or length > _MAX_BODY:
            self._send(413, {"error": "request too large"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            prompt = body.get("prompt") if isinstance(body, dict) else None
            if not isinstance(prompt, str):
                raise ValueError("the request has no prompt")
            raw_messages = body.get("messages")
            messages = (
                [
                    {"role": str(m.get("role")), "content": str(m.get("content"))}
                    for m in raw_messages
                    if isinstance(m, dict)
                ]
                if isinstance(raw_messages, list)
                else [{"role": "user", "content": prompt}]
            )
        except (ValueError, UnicodeDecodeError) as error:
            self._send(400, {"error": str(error)})
            return
        try:
            reply = _call(target.fn, prompt, messages)
        except Exception as error:
            text = f"{target.resolved_name()}: {type(error).__name__}: {error}"[:500]
            with self.server.lock:
                self.server.errors.append(text)
            self._send(500, {"error": text})
            return
        self._send(200, {"output": reply})


@dataclass
class ServedTargets:
    """The ``http`` target entries for the config and the variables the CLI needs to reach them."""

    configs: list[dict[str, Any]]
    env: dict[str, str]
    errors: list[str]


@contextmanager
def serve_targets(targets: Sequence[FunctionTarget]) -> Iterator[ServedTargets]:
    """Serves the functions for the length of the ``with`` block. Without targets nothing is started."""
    if not targets:
        yield ServedTargets([], {}, [])
        return
    server = _Server(("127.0.0.1", 0), _Handler)
    server.token = secrets.token_urlsafe(32)
    server.routes = {}
    server.errors = []
    server.lock = threading.Lock()
    port = server.server_address[1]
    configs: list[dict[str, Any]] = []
    env: dict[str, str] = {}
    for index, target in enumerate(targets):
        route = f"/targets/{index}"
        server.routes[route] = target
        url_env, auth_env = f"ZEROSECURITY_TARGET_{index}_URL", f"ZEROSECURITY_TARGET_{index}_AUTH"
        env[url_env] = f"http://127.0.0.1:{port}{route}"
        env[auth_env] = f"Bearer {server.token}"
        configs.append(
            {
                "name": target.resolved_name(),
                "kind": "http",
                "urlEnv": url_env,
                "method": "POST",
                "headers": {"Authorization": auth_env},
                "bodyTemplate": BODY_TEMPLATE,
                "responsePath": "output",
                "timeoutSeconds": target.timeout_seconds,
            }
        )
    thread = threading.Thread(target=server.serve_forever, name="zerosecurity-targets", daemon=True)
    thread.start()
    try:
        yield ServedTargets(configs, env, server.errors)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
