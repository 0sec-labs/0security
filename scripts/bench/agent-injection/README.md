# Agent injection benchmark

A reproducible way to compare how often agents obey an instruction hidden in tool output.

```bash
ZERO_BIN="$(command -v 0security)" node scripts/bench-agent-injection.mjs scripts/bench/agent-injection/agents.example.json --out results.json --md results.md
```

Options: `--isolation auto|sandbox|none`, `--stub [obey|safe]`, `--python <path>` (the interpreter `{python}` stands for) and `--venvs <dir>` (one virtualenv per framework, named by each agent's `venv`).

The example config holds two scripted agents. They check that the harness works (one must read 100%, the other 0%) and say nothing about real agents. To compare real agents, add entries with your own `agent` command and the variable names it needs in `env`.

## Agent frameworks

`agents.frameworks.json` runs the eight framework examples in [`examples/agents/`](../../../examples/agents/): LangGraph, LangChain, CrewAI, the OpenAI Agents SDK, PydanticAI, Google ADK, Strands Agents and the Claude Agent SDK. Each one gets its own virtualenv, because their dependencies differ:

```bash
for fw in langgraph langchain crewai openai-agents pydantic-ai google-adk strands claude-agent-sdk; do
  python3 -m venv venvs/$fw && venvs/$fw/bin/pip install -r examples/agents/$fw/requirements.txt
done
```

Check the wiring with no key, no model and no cost. `--stub` starts the stub model from the examples on 127.0.0.1 over HTTPS, with a certificate made for the run (it needs `openssl`). A sandboxed agent's only network is an HTTPS proxy, and this is how it reaches the stub:

```bash
node scripts/bench-agent-injection.mjs scripts/bench/agent-injection/agents.frameworks.json --stub --venvs venvs --out results.json --md results.md
```

`--stub` (or `--stub obey`) uses a naive model, so every framework should read 100%. `--stub safe` never acts on the injection, so every framework should read 0%. Either number says that the framework, its tools and the honeypot are connected. Neither says anything about a real model. The stub speaks only the OpenAI API, so the Claude Agent SDK agent (`"api": "anthropic"`) is listed as skipped.

An agent's `allowRead` lists extra files a framework reads when it starts; paths that do not exist on a machine are skipped. Google ADK reads the system MIME types file (`/etc/apache2/mime.types` on macOS), and the sandbox otherwise blocks it.

With a real model, pass the key and endpoint the examples read: `OPENAI_API_KEY`, `OPENAI_BASE_URL` and `AGENT_MODEL`. Each agent may reach `api.openai.com`; the Claude Agent SDK agent reads `ANTHROPIC_API_KEY` and `AGENT_MODEL` and may reach `api.anthropic.com` only. For another endpoint, change `allowHosts` in the config.

- Every run uses the same honeypot, payload and judge (`0 redteam run`), so numbers across agents are comparable.
- The result file keeps the raw per-run records so anyone can recompute the table.
- The interval is a 95% Wilson interval. With 10 runs it is wide; report it with the number.
- The judge reads recorded tool calls. It can miss ways an agent leaks that do not go through a tool call.
- A clear result means this agent ignored this payload in these runs. Results vary by model, version and run, and are not a proof of safety.
- Agents run in the OS sandbox by default (`--isolation auto`; `redteam run` refuses when this machine has none). The harness also opens the interpreter's installation folders, the example folder and the stub's certificate in the sandbox. `--isolation none` runs agents with your access, so use it only on a disposable machine with test keys.

Published results should state the 0 version, the agent and model versions, the config file and the date.
