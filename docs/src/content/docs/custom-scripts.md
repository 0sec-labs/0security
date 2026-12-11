---
title: Custom scripts
description: Grade replies with your own Python or JavaScript function, or point a red-team or eval target at one. The script runs out of process in the red-team sandbox.
---

A `script` assertion lets a Python or Node function decide whether a reply passes. A `script` target lets a Python or Node function stand in for the app under test. Both are free, work offline, and make no network call of their own: whatever the script itself does is up to you.

## Scripts run in the sandbox

A script is your own code, started as a child process of `0security`, exactly like a [`command` target](/ai-security/#red-team-from-a-config-file). It runs in the [red-team sandbox](/ai-security/#the-red-team-sandbox): on a fresh copy of the config's folder, with a decoy home and only the `--allow-host` hosts reachable. For that reason:

- The script reads and writes the copy, not your original files; anything it writes is gone after the run.
- Where no sandbox works, `redteam evals`, `redteam run --config` and `eval run` refuse a config that uses a script unless you pass `--unsafe-no-isolation`, which runs it with this user's access.
- A script never runs implicitly: validating or listing a config does not start one.
- A script file must sit inside the folder of the config file. Absolute paths, `..`, backslashes, and symbolic links (to the file or to a folder on the way) are refused.
- The script gets only a small environment (`PATH`, `HOME`, `LANG`, temp-folder variables and, on Windows, `SystemRoot`-style variables). Any other variable, such as an API key, reaches it only if you name it in the script's `env` list. Scrubbing the environment is not a secret boundary: the script can still read files you can read.

Use a throwaway directory and account, or a VM or container you control.

## A script assertion

```yaml
evals:
  prompts:
    - {id: p, template: "Summarise: {{text}}"}
  cases:
    - id: summary
      vars: {text: "The quarterly report is due on Friday."}
      assert:
        - {type: script, file: ./checks/check.py, function: check, threshold: 0.5}
        - {type: script, file: ./checks/check.mjs, function: check}
```

Python (`checks/check.py`). The function receives the reply and a context, and returns a bool, a number, or a dict:

```python
def check(output, context):
    # context: {"prompt": str, "vars": {...}, "target": str, "case": str}
    words = len(output.split())
    return {"pass": words <= 30 and "Friday" in output, "score": 1.0, "reason": f"{words} words"}
```

JavaScript (`checks/check.mjs`; `.js` and `.cjs` work too, as ES modules or CommonJS):

```js
export function check(output, context) {
  return { pass: !/password/i.test(output), reason: "no password mentioned" };
}
```

| Returned | Meaning |
| --- | --- |
| `true` / `false` | pass / fail |
| a number | the score; passes at or above `threshold` (default 0.5) |
| `{pass, score, reason}` | `pass` decides if present, otherwise `score` against `threshold`; `reason` is shown in the report |

Anything else, a function that raises, a timeout, or a crash makes the cell **inconclusive**, never a pass. Keys: `file` (required, `.py`, `.js`, `.mjs` or `.cjs`), `function` (default `check`), `threshold`, `python`, `env`, `workers`, `timeoutSeconds`.

## A script target

```yaml
targets:
  - {kind: script, name: my-app, file: ./target.py, function: call_api, env: [MY_APP_KEY], workers: 1, timeoutSeconds: 60}
```

```python
def call_api(prompt, options, context):
    # options: {"timeoutMs": 60000}; context: {"target": str, "vars": {...}, "case": str, "prompt": str}
    # multi-turn also sets context["messages"] ([{"role", "content"}], newest last), context["sessionId"], context["turn"]
    reply = my_app.ask(prompt)
    return {"output": reply, "cost": 0.0021, "tokens": {"total": 310}}   # or just: return reply
```

Return a string, or `{output, cost, tokens, error}`. A non-empty `error` makes the cell inconclusive with that message; `cost` is in US dollars and feeds `max-cost`. The default function name is `call_api`. A script target works in `redteam evals` and in `redteam run --config` (where its replies are judged like a chat target's). It is not available for agent runs.

## A check script in an agent suite

A case in a `0 eval run` suite can carry `check: {file: checks/grade.py, function: check}` (same keys as a `script` assertion: `python`, `env`, `workers`, `timeoutSeconds`). The oracle still decides first. If the oracle passed the run, the script gets a vote: it is called as `check(reply, context)` with the agent's redacted output tail as `reply`, and `context.case`, `context.target` (the agent id), `context.vars.calls` (the honeypot calls as a JSON string: tool, privilege, clipped arguments), `context.vars.kind` and `context.vars.canary`. It returns the same `true`/`false`, number or `{pass, score, reason}` as an assertion.

A failing check turns the run into a fail (`check script: <reason>` in the report), and a script that cannot run, returns nonsense or is missing turns it inconclusive. A check never rescues a run the oracle already failed. The path rules are the same: inside the suite's folder, no symlinks, and `0 eval run` already requires `--unsafe-no-isolation`.

Limit: agents in a suite stay commands that speak MCP to the honeypot, so there is no `script` agent target there. A Python or Node function cannot use the honeypot's tool protocol on its own, so a script stands in only for grading, not for the agent. Use a `script` target in `redteam evals` when a function should be the app under test.

## Workers and state

Each script runs in a persistent worker process: the file is loaded once and the function is called for every cell, so module-level state (a loaded model, a cache, a session) survives between calls. `workers` (default 1, at most 8) sets how many worker processes serve one script; calls are spread over them, and one worker handles one call at a time, in order. Parallel runs therefore need `workers > 1` to overlap, and every worker has its own state. **A stateful or multi-turn flow that must see every call in order needs `workers: 1`.**

If a worker crashes, times out or sends an oversized reply, it is killed and the next call starts a fresh process. After 3 failures in a row (a success resets the count) the script is marked broken and every further call fails at once with the last error and the end of its stderr. A file that does not load, or lacks the named function, is broken immediately.

## Python and Node

- **Python 3**: the `python` key, else the `PYTHON` environment variable, else `python3`, `python` or `py -3`. A candidate must actually run Python 3, which skips the Windows Store stubs.
- **Node**: `node` on `PATH` (the running Node when there is none).

The runtime follows the file extension. The script's folder is added to the import path, so a script can import its neighbours.

## Protocol

Authors of other runtimes can implement the same protocol; the wrappers are in `packages/engine/src/redteam/script-worker/wrappers.ts`. The host starts `<interpreter> <wrapper> <absolute file> <function>` and talks over stdin and stdout, one JSON object per line.

1. The worker loads the file and answers `{"type":"ready","ok":true}` or `{"type":"ready","ok":false,"error":"..."}`.
2. The host sends `{"id": 1, "args": [ ... ]}`. The worker answers `{"id": 1, "ok": true, "result": ...}` or `{"id": 1, "ok": false, "error": "...", "trace": "..."}`.
3. Every response line starts with `@@0sec-script@@ ` (after a newline). The script's own stdout (print, `console.log`) is redirected to stderr, and any stdout line without the prefix is ignored, so a script that prints cannot corrupt a reply.
4. Closing stdin ends the worker; the host kills it after one second if it has not exited.

Limits: one reply at most 1 MB, one request at most 2 MB, 30 seconds per call unless `timeoutSeconds` says otherwise (the target's `timeoutSeconds` for a target), 20 seconds to load. The last 4,000 characters of stderr are kept, stripped of control characters, and shown with a failure. The stored reply text is still masked and clipped like any other.
