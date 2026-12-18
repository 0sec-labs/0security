# Command hook architecture (`beforeCommand`)

## Modules

```
hooks/before-command.ts      types + decision pipeline (core, no imports)
hooks/approvals-policy.ts    Ask-before-running as the weakest decider
hooks/protected-paths*.ts    protected-paths decider: agents may not touch approval, enablement, settings, db files
hooks/real-path.ts           symlink-resolving path helper shared by deciders
agent/before-command.ts      composition root: ordered built-ins, runBeforeCommand()
agent/command-hook.ts        which tools execute, and how a tool call becomes a hook input (pure)
console/turn-engine/before-command.ts   tool call -> hook input (pure)
```

```
console session ----+
                    +--> runBeforeCommand --> [protected-paths] [approvals] --> allow|ask|deny
ToolExecutor.execute +         (hooks)                 |        |
  (every executing tool)                               |        +- reads thread.approvals only
                                                       +- text analysis of the command, paths symlink-resolved
```

Dependencies: `agent` -> `hooks`; `hooks` -> nothing. `hooks/before-command.ts` has no runtime imports.

## Decision rules

- Input: `{kind, command, argv, cwd, hosts, paths, thread, effectful}`. `kind` is `bash | process | network | file-write | file-read`. Output per decider:
  `allow | deny(reason) | ask(reason)`. Combination: any deny wins, then any ask.
- A decider that throws, rejects, times out (5 s) or answers nonsense is a deny.
- Order is documentation, not priority: the combination rule is order independent.
  Approvals is last because it is the weakest policy: it can only ask.
- Only first-party built-ins are deciders. There is no registration API for plugins.
- The session turns an ask into an approve-tool prompt. The
  executor, which has no operator channel, acts only on deny.

## One entry for every executing tool

`ToolExecutor.execute()` runs `runBeforeCommand` before dispatching any tool listed as executing in
`agent/command-hook.ts`: bash (kind `bash`) and str_replace (`file-write`). Subagents use their own
executor, so their calls reach the hook too. Repository acquisition is a bash command and now runs after the hook,
not before it. The console session projects the same kinds, command text, cwd and paths.

Every tool in the registry is classified exactly once as executing, network, delegating or inert.
`agent/command-hook.test.ts` enumerates the registry and fails for an unclassified tool; `command-hook.reach.test.ts`
runs every executing tool through `ToolExecutor.execute` with a hook that denies and asserts each one reaches it.
A new tool therefore cannot silently bypass the hook.

## Protected paths (agents cannot approve themselves)

The `protected-paths` decider denies agent commands and file tools that touch `~/.0/extensions`, `plugins`,
`plugin-enablement`, `executable-plugins`, `harness-trust`, `evolution-authority`, the settings, backends and
credentials files and `0.db*`, and the approval-bearing CLI (`0security skills add|extensions enable|update|import|remove`,
`0security plugin enable|disable`, `0security skills ... --yes`). The reason tells the agent to ask the operator.
Reads are denied too: the approval state and the seal key are not for agents.

Covered by text analysis: absolute paths, `~`, `$HOME`, `${HOME}`, `cd`/`pushd` followed by relative paths, `..`,
redirects, tee, cp/mv/ln, `sed -i`, paths inside python/node one-liners, glob segments (`ext*`), and symlinks that exist
when the check runs (every path is resolved through `realpath` of its deepest existing ancestor).
Not covered: paths built at run time (string concatenation, `eval`, base64, a variable assembled over several
commands), a symlink created and followed inside one command, anything a script reads from a file it wrote. The
agent runs as the same OS user with bash. **This is a layer, not a boundary.** The sandbox is the hard boundary.

## Egress proxy (bash network scope)

Plain model bash has no network scope today, and the hook sees `hosts: []` for it. `policy/egress-proxy.ts` is an engine-owned
local forward proxy (`127.0.0.1`, random port) that bash is pointed at through `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their
lowercase forms, with `NO_PROXY` emptied. Plain HTTP is forwarded; HTTPS goes through CONNECT tunnelling with no TLS interception, so
only host and port are visible. The proxy resolves the destination itself, checks every resolved address and connects to an
address it checked, so DNS rebinding cannot swap in a private address.

- When it runs: **by default**, as a floor, for every model-run bash command. `ZERO_EGRESS_PROXY=off` disables it. It starts lazily
  on the first bash call (a run that never shells out opens no socket), and one proxy serves a whole audit tree
  (`agent/egress-lease.ts`): shared by every delegated child, stopped with the last executor, and it always allows the scan target's
  own host. A proxy that cannot start is a warning (`egress_proxy`), and bash then runs without it; the run never fails. Under
  vitest it is off unless `ZERO_EGRESS_PROXY` is set, so unit tests open no socket. Extension scripts keep their own declared
  environment and are not proxied.
- Floor (the default): cloud metadata (`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`, `100.100.100.200`,
  `192.0.0.192`) and every link-local or reserved address are refused, even when a scope or allowlist names them. Loopback and
  private ranges are **not** refused: a model legitimately starts an app and curls it, and scans of private-range targets and local
  fixtures must keep working. Classification is `classifyAddress` in `policy/scoped-target.ts`.
- Strict, when a network scope is declared (`host`, `host:port`, IP, CIDR, `*.suffix`, `.suffix`): everything outside it is refused,
  loopback and private ranges included, except `allowHosts`. A scope comes from `ToolContext.egressScope`, from
  `ZERO_EGRESS_SCOPE=a,b` or `ZERO_EGRESS_SCOPE_FILE=<file>` (one host per line, `parseScopeFile` syntax), or, with
  `ZERO_EGRESS_PROXY=strict`, from the scan target when it is a URL or host. A plain folder scan declares nothing and stays on the floor;
  `strict` without any scope falls back to the floor with a warning. No scan flag declares a network scope for model-run bash today
  (`--scope-file` belongs to the model-free Nuclei target scan), so strict is opt-in through the environment. A scope that does not
  parse degrades to the floor with a warning.
- Package registries and release hosts (npm, yarn, PyPI, Go proxy, crates.io, Maven, RubyGems, GitHub release and raw hosts;
  `PACKAGE_REGISTRY_HOSTS`) are allowed by default, which only matters in strict mode. `ZERO_EGRESS_ALLOW_REGISTRIES=0` drops them.
- Denials return HTTP 403 `egress denied by scope policy: <host>` (CONNECT gets a 403 too), so the model does not retry blindly.
  Every denial is recorded and printed once as an `egress_blocked` warning. Allowed decisions are sampled to keep the log quiet:
  per host and port, the 1st, 2nd, 4th, 8th and so on are stored with a running `count` (`agent/egress-audit.ts`);
  `ZERO_EGRESS_AUDIT=all` stores every one. Records are `tool_artifact` events with `tool: "egress_proxy"`: host, port, decision and
  reason, never paths, query strings or headers.
- Knobs (`policy/egress-config.ts`, `policy/egress-scope-source.ts`): `ZERO_EGRESS_PROXY=off|floor|strict`,
  `ZERO_EGRESS_ALLOW_HOSTS=a,b`, `ZERO_EGRESS_ALLOW_REGISTRIES=0`, `ZERO_EGRESS_SCOPE`, `ZERO_EGRESS_SCOPE_FILE`, `ZERO_EGRESS_AUDIT=all`.

What the default protects against: a model-run command that reaches the cloud metadata service or a link-local address through a
client that honours the proxy variables (curl, git, pip, npm, requests, Go net/http), for example to steal instance credentials after
a prompt injection. It does not restrict where a command may send data on the public internet or on loopback and private ranges
unless strict mode is on.

Honest limits. This covers clients that honour the proxy environment: curl, git, pip, npm, python requests, Go net/http and most
tools. It does **not** stop raw sockets, `nc`, programs that ignore the proxy variables, or a model that unsets them. It is
defence in depth, not a sandbox boundary; the sandbox (`sandbox/netns-egress.ts` for extension scripts) is the hard boundary.

## CLI bridge (`0 finding` and `0 agent`)

`agent/cli-bridge.ts` gives an agent's shell two commands without advertising two more tools. Each executor opens its own
`127.0.0.1` listener with a random 32-byte bearer token and puts `ZERO_ENGINE_URL` and `ZERO_AGENT_TOKEN` in its bash environment
(a delegated child gets its own pair). A request is dispatched to `executor.execute` with `bridge: true`, which only skips the
"advertised in the delegated list" check, so everything else still applies: the host worker policy, the workflow phase policy,
the delegation depth limit, field validation (unknown fields are rejected, status is `discovered|confirmed|false-positive`) and
the post-save finding hooks.

- No second approval prompt: the bridge is reachable only through `bash`, which already goes through the hook and approvals, and
  in ask mode the operator sees the whole `0 agent run ...` command. `bridgeRouteClass()` classifies `finding.*` as inert and
  `agent.*` as delegating, and a test fails when a route is unclassified.
- The listener is closed in `executor.cleanup()`; a stale endpoint answers nothing after the loop ends.
- Limits: the token is in the shell environment, so anything the shell runs can use it for that agent's own allowed calls and
  nothing more; a process under the same OS user can still read another process's environment. Long `agent run` calls return a job
  id after about 1.5 s and `agent wait` long-polls.

## Invariants

1. Deny on error: no failure inside a decider can turn into an allow.

## Known gaps

- The sandbox choice selects an executor; it is not a per-command decision and does not use the hook.
- Writes outside the workspace are classified `file-write` but only approvals decides them.
- Network tools (web_search, and any extension or MCP tool) are only put through the hook by the console, as kind `network`.
- The protected-paths analysis is textual (see above) and not a boundary.
