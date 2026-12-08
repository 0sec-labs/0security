# Core toolset

Principles: [tool-philosophy.md](tool-philosophy.md).

## Result

Five tools: `bash`, `finding`, `ask_operator`, `web_search` and `spawn_agent`. Files are read and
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
