# Core toolset

Principles: [tool-philosophy.md](tool-philosophy.md).

## Result

Three tools: `bash`, `ask_operator` and `web_search`, plus CLIs run from the shell. `0 finding add|update` saves and
updates findings and `0 agent run|list|get|stop|wait` delegates work; both are thin clients of an engine-owned loopback bridge
(`agent/cli-bridge.ts`, see [command-hook-architecture.md](command-hook-architecture.md#cli-bridge-0-finding-and-0-agent)) and reach the same executor
code as the `finding` and `spawn_agent` tools, so the same validation, dedupe, hooks, depth limit and worker policy apply. The
bridge exists only inside an agent's own shell (`ZERO_ENGINE_URL` and `ZERO_AGENT_TOKEN` are set there); `ZERO_CLI_BRIDGE=0` turns it
off. The native scan loop still advertises `finding` and `spawn_agent` as before. Files are read and
edited through the shell (`cat`, `sed`, python, heredocs, `git apply`). Skills are plain files:
`0 skills list` shows them and `cat <skill dir>/SKILL.md` (or `0 skills show <id>`) reads one. A reply
with no tool call ends the turn.

`str_replace` and `load_skill` are no longer advertised, but their definitions and handlers stay
registered, so `ZERO_TOOLSET=full` and stored sessions that call them keep working.

Tool packs load only when a built-in skill declares them, and loading a skill with a pack happens
through `load_skill`. Because `load_skill` is not in the core list, packs are reachable only with
the full toolset. The `code-index` pack (`callers_of`,
`callees_of`, `routes`, `trace_to_sink`) is loaded by the source-review, verify-finding and `code-index` skills. It answers from an
offline, per-commit index of TypeScript, JavaScript and Python (`packages/engine/src/code-index/`), and reports an
unsupported language or an unknown symbol as a soft result that points back to `rg`.

Code: `packages/engine/src/agent/toolset.ts`, wiring in `console/turn-engine/session.ts`.

## Safety with the shell as the main action tool

Where each boundary is enforced (tested through the real console dispatch in
`packages/engine/src/console/core-toolset-safety.test.ts`):

| Boundary | Enforced in | Does it depend on parsing shell text? |
|---|---|---|
| Sandbox | The optional container executor (SmolVM or Docker) isolates commands from the host | No |
| Ask before running commands | `executionPolicy` plus the per-action approval gate: every effectful call, `bash` included, is put to the operator and does not run unless approved | No |

There is no read-only shell. A text allowlist cannot be made reliable (`find -exec`,
`awk system()`, `git -c`, `sed w`, `xargs`, `env` are all "read" commands that write), so the
limits are the sandbox and Ask before running commands.

The shell runs on the host unless an execution profile selects a sandbox. File writes by `bash`
are not confined to the granted folder by anything but the approval gate and the operator's trust;
the `str_replace` tool (full toolset only) is confined.
