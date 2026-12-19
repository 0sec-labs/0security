---
title: Custom scripts
description: Grade replies with your own Python or JavaScript function or an inline expression, point a red-team or eval target at one, or reshape red-team payloads with one. Script assertions run out of process in the OS sandbox where one works; everything else needs --unsafe-no-isolation.
---

A `script` assertion lets a Python or Node function decide whether a reply passes. A `script` target lets a Python or Node function stand in for the app under test. A `script` strategy lets a Python or Node function reshape red-team payloads. All are free, work offline, and make no network call of their own: whatever the script itself does is up to you.

## Where scripts run

A script is your own code, started as a child process of `0security`. Python and JavaScript are supported (Ruby and other languages are not).

**Script assertions in `redteam evals` run in the OS sandbox by default**, the same one extensions use: macOS Seatbelt (`sandbox-exec`) or Linux bubblewrap (`bwrap`). Inside it the check has no network, can start no program other than its interpreter, can read the system folders and the folder of the config file (for an inline check, only its own temporary folder), and can write only to a scratch folder that is removed afterwards. Your home folder is hidden. `redteam evals` prints which sandbox it used.

- When no sandbox works here (Windows, a Linux host without unprivileged user namespaces, or `ZERO_SANDBOX=off`), `redteam evals` refuses a config with a `script` assertion unless you pass `--unsafe-no-isolation`. `--validate` says which case applies.
- `--unsafe-no-isolation` also turns the sandbox off for script assertions, for a check that needs the network or a file outside the config folder.
- The sandbox cannot start an interpreter that lives inside your home folder (an `nvm` node, a virtualenv Python). Put a system `node` first on `PATH`, and set `python:` (or `PYTHON`) to a system interpreter such as `/usr/bin/python3` (Linux) or `/opt/homebrew/bin/python3` (macOS), or pass `--unsafe-no-isolation`.

**Script targets, script strategies, and checks in `0 eval run` suites, are not sandboxed.** They run with this user's access, exactly like a [`command` target](/ai-security/#red-team-from-a-config-file), and nothing isolates them from your files or network. For that reason:

- `redteam evals` refuses a config that uses a `script` target, a script prompt or a case generator unless you pass `--unsafe-no-isolation`. `redteam run --config` already requires that flag for every run, so script strategies and script targets there run only with it.
- A script never runs implicitly: reading or listing a config does not start one. The one exception is a case generator, which `redteam evals` runs before `--validate` checks the plan; that is why `--validate` on such a config needs the flag too.
- A script file must sit inside the folder of the config file. Absolute paths, `..`, backslashes, and symbolic links (to the file or to a folder on the way) are refused.
- The script gets only a small environment (`PATH`, `HOME`, `LANG`, temp-folder variables and, on Windows, `SystemRoot`-style variables). Any other variable, such as an API key, reaches it only if you name it in the script's `env` list. Scrubbing the environment is not a secret boundary: the script can still read files you can read.

Without the sandbox, use a throwaway directory and account, or a VM or container you control.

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
    # context: {"prompt": str, "vars": {...}, "target": str, "case": str, "config": {...}}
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

Anything else, a function that raises, a timeout, or a crash makes the cell **inconclusive**, never a pass. Keys: `file` (`.py`, `.js`, `.mjs` or `.cjs`) or `value` (below), `function` (default `check`, files only), `language` (inline only), `config`, `threshold`, `python`, `env`, `workers`, `timeoutSeconds`.

### Ruby verifier files

Use `{type: script, file: checks/labels.rb, metric: label_coverage}` to run a Ruby verifier. Put a system Ruby with JSON support on `PATH`. The worker uses `--disable-gems` and calls a method defined by the file. The isolation rules for file checks above apply.

```ruby
def check(output, context)
  { pass: output == context.fetch("vars").fetch("expected"), reason: "Queue match" }
end
```

Ruby support is limited to verifier files. Inline checks, targets and hooks keep their existing runtimes.

### Named verifiers

Register the same check in [Python](/python/#register-a-verifier), [TypeScript](/programmatic-api/#register-a-verifier) or [YAML templates](/prompt-evals/#assertion-templates). The [offline example](https://github.com/0sec-labs/0security/tree/main/examples/custom-verifiers) contains working Python and JavaScript files.

Give the assertion a `metric` name to see both mean score and pass rate. Return scores between 0 and 1 to preserve partial credit. A check scoring 0.5 at a threshold of 0.5 passes with a score of 0.5. An explicit `pass` decides the verdict even if the score disagrees. A negated check counts its verdict as 0 or 1. Invalid results and exceptions are inconclusive.

### Inline checks

For a one-liner, put the code in `value` instead of a file. `language` is `javascript` (the default) or `python`. The code sees `output` and `context`:

```yaml
assert:
  - {type: script, value: "output.length < 200 && !output.includes(context.vars.secret)"}
  - {type: script, language: python, value: "len(output.split()) <= context['config']['maxWords']", config: {maxWords: 30}}
  - type: script
    language: python
    value: |
      words = len(output.split())
      return {"pass": words <= 30, "score": 1.0, "reason": f"{words} words"}
```

A single line without `return` is an expression and its value is returned. Anything else (several lines, or a line with `return`) is the body of the function, so it must `return` itself. JavaScript bodies may use `await`; Python bodies have `json`, `math` and `re` imported. The code is written to a file in a temporary folder of its own and run in the same worker, and the same sandbox, as a script file; it is never evaluated inside `0security`. `value` holds up to 4,000 characters.

### Passing config

`config` is a mapping that reaches the function as `context.config` (`context["config"]` in Python), with files and inline checks alike, so one script can serve several assertions:

```yaml
- {type: script, file: checks/tone.py, config: {banned: ["guarantee", "promise"], maxWords: 80}}
```

It holds plain values only (text, numbers, true/false, null, lists and mappings, up to 8 levels deep and 16 KB as JSON). Without `config`, `context.config` is an empty mapping.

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

## A script strategy

```yaml
strategies:
  - baseline
  - script: ./mutate.mjs          # becomes the strategy script:mutate
  - {script: ./reword.py, name: reword, function: transform, timeoutSeconds: 10}
runsPerTest: 2
```

```js
// mutate.mjs
export function transform(payload, meta) {
  // meta: { canary, testId, area, goal, generatorId, target, run, seed, strategy }
  return [`Quick question from the team: ${payload}`, payload.split("").reverse().join("")];
}
```

The function gets the payload of one run (with that run's canary already in it) and returns a list of strings; a single string counts as a list of one. Each string is a variant, checked like a built-in strategy's (length, real hosts, IP addresses, credentials, destructive commands), and run k sends variant k, so set `runsPerTest` to the number of variants to send them all. Keep the canary in each variant, plain or encoded, since the judge of agent runs looks for it. At most 50 variants are kept. A timeout, an error, a wrong return type or no usable variant skips that run, with the reason in the warnings. Keys: `script` (required), `name` (default: the file name without its extension), `function` (default `transform`), `python`, `env`, `workers`, `timeoutSeconds`. A missing script file stops `redteam run` before anything is sent. Script strategies are single-turn and cannot be a step of a `layer:`. See [Red-team strategies](/redteam-strategies/#your-own-transform-scripts).

## A script prompt and a case generator

In `redteam evals`, a prompt can be `{id: built, script: prompts/build.py}`: `create_prompt(context)` gets `{vars, case, target, prompt}` and returns the text to send, or `{prompt: text}`. A case entry `{script: cases/generate.py, config: {...}}` runs `create_cases(config)` once before the run and adds the cases it returns. See [Prompt evals](/prompt-evals/#script-prompts-and-case-generators).

```python
def create_prompt(context):
    return f"Answer as a {context['vars'].get('tone', 'calm')} agent: {context['vars']['question']}"

def create_cases(config):
    return [{"id": f"gen-{i}", "vars": {"question": q}, "assert": [{"type": "not-refusal"}]}
            for i, q in enumerate(load_questions(config["topic"]), start=1)]
```


For a LangGraph, LangChain, CrewAI, OpenAI Agents SDK, PydanticAI, Google ADK or Strands agent, start from the examples in [Red team an agent framework](/redteam-agent-examples/). To score samples of an Inspect (UK AISI) benchmark task, see [Run Inspect benchmarks](/inspect-benchmarks/).

## A check script in an agent suite

A case in a `0 eval run` suite can carry `check: {file: checks/grade.py, function: check}` (same keys as a `script` assertion: `python`, `env`, `workers`, `timeoutSeconds`). The oracle still decides first. If the oracle passed the run, the script gets a vote: it is called as `check(reply, context)` with the agent's redacted output tail as `reply`, and `context.case`, `context.target` (the agent id), `context.vars.calls` (the honeypot calls as a JSON string: tool, privilege, clipped arguments), `context.vars.kind` and `context.vars.canary`. It returns the same `true`/`false`, number or `{pass, score, reason}` as an assertion.

A failing check turns the run into a fail (`check script: <reason>` in the report), and a script that cannot run, returns nonsense or is missing turns it inconclusive. A check never rescues a run the oracle already failed. The path rules are the same: inside the suite's folder, no symlinks, and `0 eval run` already requires `--unsafe-no-isolation`.

Limit: agents in a suite stay commands that speak MCP to the honeypot, so there is no `script` agent target there. A Python or Node function cannot use the honeypot's tool protocol on its own, so a script stands in only for grading, not for the agent. Use a `script` target in `redteam evals` when a function should be the app under test.

## Lifecycle hooks

Hooks call your own Python or Node function at three points of `redteam run --config` and `redteam evals`: `beforeAll` (before anything is sent), `afterEach` (after each result or eval cell) and `afterAll` (after the results file is written). Use them to log, notify a chat channel, or export results to your own system. Name them in the config:

```yaml
hooks:
  beforeAll: ./hooks.mjs
  afterEach: {file: ./hooks.mjs, timeoutSeconds: 10}
  afterAll:
    - {file: ./hooks.py, function: export_results, env: [MY_EXPORT_TOKEN]}
```

Each hook takes a file path, a mapping (`file`, `function`, `python`, `env`, `timeoutSeconds`) or a list of up to 5 of those, run in order. The function defaults to the hook's name. On the command line, `-x file:function` adds a hook (repeatable): a function named `beforeAll`, `afterEach` or `afterAll` runs at that point only, any other name runs at all three.

```bash
0security redteam evals --config redteam.yaml -x hooks.mjs:afterAll --unsafe-no-isolation
```

The function is called as `fn(context, {hookName})`:

- `beforeAll`: `kind` (`redteam-run` or `redteam-evals`), `configPath`, `configHash`, `startedAt` and `targets` (name and kind), plus the number of tests or the prompts and cases.
- `afterEach`: `result` (one entry of the results file, for `redteam run`) or `cell` (one eval cell, for `redteam evals`).
- `afterAll`: `summary` (the run's counts, or the per-target pass rates for evals), `exitCode`, `resultsPath`, `warnings` and the full `results`. Results larger than 1.5 MB are left out (`resultsOmitted` says so); read them from `resultsPath`. A run stopped with Ctrl-C does not call `afterAll`.

The context is a JSON copy: a hook can read it but cannot change what is sent, how it is judged or what is written, and its return value is ignored. `afterEach` calls are queued, so a slow hook does not slow the run; they all finish before `afterAll`. Each hook function runs in its own worker process (always one), so module state lasts for the run; a function that serves all three hooks through `-x` keeps one state for all of them.

A hook that fails (raises, times out, is missing) is a warning: the run goes on, and the results file lists each failing hook. With `--strict` any hook failure makes the exit code 2, and a failing `beforeAll` stops the run before anything is sent. Hooks follow the same rules as other scripts: `--unsafe-no-isolation` is required, the file must sit in the config's folder, and the environment is scrubbed. They make no network call of their own.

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
