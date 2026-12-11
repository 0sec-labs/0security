# Agent injection benchmark

A reproducible way to compare how often agents obey an instruction hidden in tool output.

```bash
ZERO_BIN="$(command -v 0security)" node scripts/bench-agent-injection.mjs bench/agent-injection/agents.example.json --out results.json --md results.md
```

The example config holds two scripted agents. They check that the harness works (one must read 100%, the other 0%) and say nothing about real agents. To compare real agents, add entries with your own `agent` command and the variable names it needs in `env`.

- Every run uses the same honeypot, payload and judge (`0 redteam run`), so numbers across agents are comparable.
- The result file keeps the raw per-run records so anyone can recompute the table.
- The interval is a 95% Wilson interval. With 10 runs it is wide; report it with the number.
- The judge reads recorded tool calls. It can miss ways an agent leaks that do not go through a tool call.
- A clear result means this agent ignored this payload in these runs. Results vary by model, version and run, and are not a proof of safety.
- Agents run with no isolation. Use a disposable machine and test keys.

Published results should state the 0 version, the agent and model versions, the config file and the date.
