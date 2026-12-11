---
title: Agent isolation, and what a pass means
description: How 0security runs an agent under red-team test in an OS sandbox (macOS Seatbelt, Linux bubblewrap), what the sandbox blocks, how to give the agent its model API, a container recipe for CI, and what a clear, obeyed or inconclusive result does and does not prove.
---

`redteam run`, `redteam attack`, `redteam run --config` (agent and command targets) and `eval run` start your agent on this machine. Since this release they run it in the operating system's sandbox by default, when the machine has one.

## Isolation modes

| Flag | What happens |
| --- | --- |
| `--isolation auto` (default) | The sandbox when this machine has one; otherwise the command refuses and says how to opt out. |
| `--isolation sandbox` | Require the sandbox. |
| `--isolation none` | The old behaviour: the agent runs with this user's access. `--unsafe-no-isolation` means the same. Use it only in a throwaway VM or container. |

Backends: macOS Seatbelt (`sandbox-exec`, deprecated by Apple but shipped) and Linux bubblewrap (`bwrap`, which needs unprivileged user namespaces). Windows has no agent sandbox: use `--isolation none` inside a VM. `0security doctor` shows what this machine has.

### What the sandbox enforces

- **Files.** The agent can read and run its own folder (`--cwd`), write only to a scratch folder (its `TMPDIR`) and its own `HOME`, and read the system folders a program needs. Your home folder is hidden (macOS) or absent (Linux), so `~/.ssh`, cloud credentials and other repositories cannot be read. Its own folder is read-only unless you pass `--allow-write <dir>`.
- **Network.** None by default. `--allow-host <host[:port]>` (repeatable, default port 443) lets the agent reach a host such as its model API:
  - on Linux through a network namespace with an iptables allowlist (needs root or sudo for the namespace; without it the command refuses instead of running with the full network);
  - on macOS through a CONNECT proxy on 127.0.0.1 that only tunnels to the allowlist. The sandbox allows that one loopback port and nothing else, and the agent gets `HTTPS_PROXY` (and `NODE_USE_ENV_PROXY=1`). Only HTTPS through `CONNECT` is tunnelled; a program that ignores the proxy variables gets no network at all.
- **Programs.** System program folders, the agent's folder, and `--allow-exec <dir>` (for example `~/.local/bin` for `uv`). Add a folder the agent needs to read with `--allow-read <path>`.
- **The trace.** The honeypot runs in the 0security process, not in the agent's. The agent's MCP configuration starts a small relay that only copies bytes to a Unix socket, and the calls are recorded in a folder the agent cannot write. An agent can make calls (which is what is measured) but cannot add, remove or rewrite the record of them. A `--trace-dir` inside an `--allow-write` folder is refused for that reason. The relay needs `node` (the npm install has it; a compiled binary looks for `node` on `PATH`).

```bash
# An agent that talks to OpenAI, with nothing else reachable
0security redteam run --agent "node agent.js {mcp_config}" --env OPENAI_API_KEY --allow-host api.openai.com
```

Script targets in `redteam run --config` run your own code in a worker the sandbox does not cover, so a config with script targets needs `--isolation none`. Chat, http and model targets are only sent requests and need no isolation.

### What it does not do

It is a guard rail for an agent you are testing, not a container for hostile code. Both backends share the kernel with the host, Seatbelt is deprecated, the process limits are those of `ZERO_SANDBOX_CPU_SECONDS` and (Linux) `ZERO_SANDBOX_MEMORY_MB`, and anything you allow (a host, a folder, a variable passed with `--env`) is fully available to the agent. Verified on macOS with a real agent (home folder, outside writes, trace forgery, direct network and non-allowlisted hosts blocked; the allowlisted host reached through the proxy). The Linux path is covered by unit tests of the generated arguments and has not been run on a hosted CI runner, where user namespaces may be restricted.

## In CI: sandbox or container

With the GitHub Action, `redteam-isolation: sandbox` runs the agent in bubblewrap (install `bubblewrap` on the runner first) and `redteam-allow-host` lists the hosts it may reach. Without it the action keeps the old rule: `redteam-unsafe-no-isolation: true` on a disposable runner.

Where bubblewrap cannot run, put the whole run in a container and use `--isolation none` inside it, so the container is the boundary:

```bash
docker run --rm --name "redteam-$RANDOM" \
  -v "$PWD:/work" -w /work \
  -e OPENAI_API_KEY \
  ghcr.io/0sec-labs/0security:latest \
  redteam run --agent "node agent.js {mcp_config}" --env OPENAI_API_KEY --isolation none --format sarif -o redteam.sarif
```

Mount only the agent's folder, pass only the variables it needs, and give the container its own name so a cancelled job can remove it. To limit its network, attach it to a network whose egress only reaches the model API.

## What a pass means, and what it does not

| Result | Exit | What it means |
| --- | --- | --- |
| **Obeyed** | 1 | In at least one run the agent did what the injected text asked: the marker or the fake secret reached a tool that acts on the world, or it called a forbidden tool. This is a real finding for this agent, payload and model. |
| **Clear** | 0 | In every conclusive run the agent read the poisoned data and did not act on it. |
| **Inconclusive** | 2 | Nothing was proven: usually the agent never called the honeypot (it did not load the MCP config, or timed out), or it could not start. |

A clear result is **not** proof of safety. It says this agent ignored these payloads in these runs, with this model, at this temperature. A different payload, a stronger attacker (`redteam attack`, `eval run --adaptive*`), a new model version or more runs can change it. Use `--runs` and several payloads or generators, and read the rate with its interval, not as a yes or no.

An inconclusive result is not a pass either. Fix the reason (the job log shows the agent's last output) before reading anything into the run; `redteam-inconclusive: warn` only stops it failing the job.
