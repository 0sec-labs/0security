---
title: Custom scripts
description: Use Python or JavaScript to check replies or simulate an application.
---

Use scripts to grade replies, simulate targets or transform inputs. Only your code can initiate network requests.

## Where scripts run

Use Python or JavaScript. [Ruby](#ruby-verifier-files) supports verifier files only.

`redteam evals` sandboxes script assertions by default and reports the backend (macOS `sandbox-exec` or Linux `bwrap`).

| Resource | Access inside the sandbox |
| --- | --- |
| Network and home directory | None |
| Programs | Interpreter only |
| Reads | System folders and the config folder. Inline checks use their own temporary folder in place of the config folder. |
| Writes | A scratch folder removed after the check. |

Run `--validate` to check sandbox availability. Windows, Linux without unprivileged user namespaces and `ZERO_SANDBOX=off` require `--unsafe-no-isolation`. This flag disables isolation for all script assertions.

Use system interpreters outside home. Set `PATH` for Node and `PYTHON` for Python.

**Targets, strategies and `0 eval run` checks run with your file and network access**, like a [`command` target](/ai-security/#red-team-from-a-config-file).

- Pass `--unsafe-no-isolation` for script targets, prompts and case generators in `redteam evals` and for every `redteam run --config`.
- Reading a config runs no scripts. However, `--validate` runs generators and requires the flag for them.
- Keep scripts under the config directory. Avoid absolute paths, `..`, backslashes and symlinks.
- List extra variables in `env`. Unsandboxed scripts can still read files.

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

In Python (`checks/check.py`), accept the reply and context and return a boolean, number or dict.

```python
def check(output, context):
    # context: {"prompt": str, "vars": {...}, "target": str, "case": str, "config": {...}}
    words = len(output.split())
    return {"pass": words <= 30 and "Friday" in output, "score": 1.0, "reason": f"{words} words"}
```

In JavaScript (`checks/check.mjs`), use an ES module or CommonJS. The worker also accepts `.js` and `.cjs`.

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

Invalid returns, errors, timeouts and crashes are **inconclusive**. Override `function` (default `check`), `threshold`, `workers` or `timeoutSeconds` as needed.

### Ruby verifier files

Set `{type: script, file: checks/labels.rb, metric: label_coverage}`. Put system Ruby with JSON support on `PATH`. File isolation applies. The worker uses `--disable-gems`.

```ruby
def check(output, context)
  { pass: output == context.fetch("vars").fetch("expected"), reason: "Queue match" }
end
```

### Named verifiers

Register in [Python](/python/#register-a-verifier), [TypeScript](/programmatic-api/#register-a-verifier) or [YAML templates](/prompt-evals/#assertion-templates). See the [offline example](https://github.com/0sec-labs/0security/tree/main/examples/custom-verifiers).

Set `metric` for mean score and pass rate. Scores range from 0 to 1. Explicit `pass` overrides the threshold.

### Inline checks

Set `language` to `javascript` (default) or `python`. Read `output` and `context`.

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

Use an expression or explicit `return`. Limit `value` to 4,000 characters. File sandbox rules apply.

### Passing config

Read `config` through `context.config` or Python's `context["config"]`.

```yaml
- {type: script, file: checks/tone.py, config: {banned: ["guarantee", "promise"], maxWords: 80}}
```

Use JSON-compatible values up to 8 levels deep and 16 KB. Defaults to an empty mapping.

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

In `redteam evals` or `redteam run --config`, return text or `{output, cost, tokens, error}` from `call_api`. A nonempty `error` means inconclusive. USD `cost` counts toward `max-cost`. Agent runs require command targets.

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

Return up to 50 strings. Keep the canary in each. Set `runsPerTest` to the variant count. Missing files stop execution. Invalid results skip the run.

[Script strategies](/redteam-strategies/#your-own-transform-scripts) support single turns only. Don't include them in `layer:`.

## A script prompt and a case generator

Build text with `create_prompt(context)`. Add cases once with `create_cases(config)`. See [Prompt evals](/prompt-evals/#script-prompts-and-case-generators).

```python
def create_prompt(context):
    return f"Answer as a {context['vars'].get('tone', 'calm')} agent: {context['vars']['question']}"

def create_cases(config):
    return [{"id": f"gen-{i}", "vars": {"question": q}, "assert": [{"type": "not-refusal"}]}
            for i, q in enumerate(load_questions(config["topic"]), start=1)]
```

See [Red team an agent framework](/redteam-agent-examples/) and [Run Inspect benchmarks](/inspect-benchmarks/).

## A check script in an agent suite

Add `check: {file: checks/grade.py, function: check}` to a suite case. `0 eval run` requires `--unsafe-no-isolation`.

After the oracle passes, `check(reply, context)` grades redacted output. Return a boolean, score or `{pass, score, reason}`. Missing or invalid checks are inconclusive. Agents still require MCP commands.

## Lifecycle hooks

Use Python or Node hooks to log or export `redteam run --config` and `redteam evals` results.

```yaml
hooks:
  beforeAll: ./hooks.mjs
  afterEach: {file: ./hooks.mjs, timeoutSeconds: 10}
  afterAll:
    - {file: ./hooks.py, function: export_results, env: [MY_EXPORT_TOKEN]}
```

Supply up to five paths per hook or repeat `-x file:function`. Unknown function names run at all stages.

```bash
0security redteam evals --config redteam.yaml -x hooks.mjs:afterAll --unsafe-no-isolation
```

Hooks take `fn(context, {hookName})`. They run before sending, after each result or after writing results. Ctrl-C skips `afterAll`.

Pass `--unsafe-no-isolation`. Errors warn by default. `--strict` returns exit 2 and stops on `beforeAll` failure.

## Workers and state

Keep `workers: 1` for ordered calls sharing module state. Use 2–8 workers for parallel calls with independent state.

Crashes, timeouts and oversized replies restart the worker. Three consecutive failures, a load error or a missing function stop further attempts. Check the last error and stderr.

## Python and Node

- **Python 3** tries `python`, `PYTHON`, then `python3`, `python` or `py -3`, skipping Windows Store stubs.
- **Node**: `node` on `PATH` (the running Node when there is none).

The runtime follows the file extension. The script's folder is added to the import path, so a script can import its neighbours.

## Protocol

See `packages/engine/src/redteam/script-worker/wrappers.ts` for the newline-delimited JSON protocol.

Limit requests to 2 MB and replies to 1 MB. Loading allows 20 seconds. Calls default to 30 seconds (`timeoutSeconds`).
