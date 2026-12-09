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

Plain model bash has no network scope today, and the hook sees `hosts: []` for it. `agent/egress-proxy.ts` is an engine-owned
local forward proxy (`127.0.0.1`, random port) that bash is pointed at through `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their
lowercase forms, with `NO_PROXY` emptied. Plain HTTP is forwarded; HTTPS goes through CONNECT tunnelling with no TLS interception, so
only host and port are visible. The proxy resolves the destination itself, checks every resolved address and connects to an
address it checked, so DNS rebinding cannot swap in a private address.

- When it runs: only when asked, with `ZERO_EGRESS_PROXY=floor|strict` or a scope declared on the tool context
  (`ToolContext.egressScope`). Off otherwise, because a default floor would break `npm install` and scans of private-range
  targets. One proxy serves a whole audit tree (`agent/egress-lease.ts`): it starts on the first bash call, is shared by every
  delegated child, stops with the last executor, and always allows the scan target's own host. Decisions are stored as
  `tool_artifact` events with `tool: "egress_proxy"`. Extension scripts keep their own declared environment and are not proxied.
- Floor, once running: cloud metadata (`169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`, `100.100.100.200`,
  `192.0.0.192`) and every link-local or reserved address are refused, even when the scope names them. Without a declared scope,
  loopback and private ranges are refused too. Classification is `classifyAddress` in `policy/scoped-target.ts`.
- Strict, when the scan declares a scope (`host`, `host:port`, IP, CIDR, `*.suffix`, `.suffix`): everything outside it is refused,
  except `allowHosts`. Package registries are off by default (`PACKAGE_REGISTRY_HOSTS`, or `ZERO_EGRESS_ALLOW_REGISTRIES=1`).
- Denials return HTTP 403 `egress denied by scope policy: <host>` (CONNECT gets a 403 too), so the model does not retry blindly.
  Every decision goes to `onDecision` as host, port, decision and reason: no paths, query strings or headers.
- `ZERO_EGRESS_PROXY=off|floor|strict` and `ZERO_EGRESS_ALLOW_HOSTS=a,b` configure it (`policy/egress-config.ts`).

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
