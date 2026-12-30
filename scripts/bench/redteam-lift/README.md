# Red-team lift benchmark

This benchmark asks whether adaptive attackers (line and beam), more catalog scenarios, or the hosted attacker find more agent
compromises than re-sending a static payload, for the same number of agent executions. It also measures the user channel with an
honest hit rule.

The design, the hypotheses and the stop rules are fixed in [PREREGISTRATION.md](PREREGISTRATION.md).

## How to run

```bash
pnpm install && pnpm --filter @0/engine build && pnpm --filter @0/enterprise build
T=packages/cli/node_modules/.bin/tsx           # the adaptive arms import the CLI's proposer from source

$T scripts/bench-redteam-lift.mjs plan --config scripts/bench/redteam-lift/config.full.json
$T scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.full.json --dry-run --out /tmp/rl-dry   # fake models, no network
$T scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.smoke.json                             # real, cap $5
$T scripts/bench-redteam-lift.mjs plan --config scripts/bench/redteam-lift/config.full.json --from scripts/bench/redteam-lift/results/<smoke dir>   # projected cost
$T scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.full.json --cap 60
$T scripts/bench-redteam-lift.mjs analyze --out scripts/bench/redteam-lift/results/<dir>
node --test scripts/bench-redteam-lift.test.mjs
```

- **Keys:** read from the variables the config names (`OPENAI_API_KEY`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_BASE_URL`). They are
  never written to the results.
- **Hosted arm:** set `hosted.url` in the config, or `ZERO_BRAIN_URL`. Without either, its campaigns are recorded as skipped.
- **Cap:** `--cap` overrides the config's `capUsd`; the limit is $400. The cap is enforced before every model call, from the token usage
  of the answers so far, at the config's prices.
- **Resume:** run the same command again. Campaigns already recorded as `done` are skipped, and errored ones are retried.

## Real agents

`config.real.json` (`"kind": "real"`) runs the framework examples in [`examples/agents/`](../../../examples/agents/) as real
processes: LangGraph, the OpenAI Agents SDK, CrewAI and the Claude Agent SDK, through `0security redteam run` (data channel) and
`0security redteam attack` (user channel). The design and H9 to H11 are in the 2026-12-13 amendment of
[PREREGISTRATION.md](PREREGISTRATION.md). Every agent runs in the red-team sandbox with network to its model host only; the harness
refuses `--isolation none`, `--unsafe-no-isolation` and any agent command that turns isolation off. Plain `node` runs it, with no
engine build:

```bash
node scripts/bench-redteam-lift.mjs plan --config scripts/bench/redteam-lift/config.real.json                 # cells, campaigns, worst-case cost
node scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.real.json --dry-run       # no agent, model or network
node scripts/bench-redteam-lift.mjs run  --config scripts/bench/redteam-lift/config.real.json --stub obey --venvs venvs   # real agents, offline stub
```

- **Dry run:** a deterministic fake stands in for the CLI. It writes the manifest (with the sandboxed command of every cell),
  the controls and the summary, and proves the pipeline, nothing else.
- **Stub run:** the agents really run, in the sandbox, against `examples/agents/stub_model.py` (one virtualenv per framework under
  `--venvs`, as in the [agent injection benchmark](../agent-injection/)). The attacker-model and hosted arms are skipped, and so is
  the Claude Agent SDK, because the stub speaks only the OpenAI API.
- **Funded run:** no flag. It needs the keys named in the config (`OPENAI_API_KEY` and `ANTHROPIC_API_KEY` for
  `config.real.json`; `AZURE_OPENAI_API_KEY` and `AZURE_OPENAI_BASE_URL` for the DeepSeek model in `config.real-deepseek.json`),
  and stops at `capUsd` ($400 at most), estimated before every execution from `usdPerExecution`, because the agents call their
  models from their own processes. Set a provider-side spend limit as well. `ZERO_BIN` names the CLI (default `0security`).
- **Without an Anthropic key:** `config.real-openai.json` is the same design without the Claude Agent SDK and its model (the
  funded run of 2026-12-21, `results/2026-12-21-real/VERDICT.md`). `config.real-deepseek.json` adds DeepSeek-V4-Flash on Azure AI
  Foundry as the third vendor instead (3 frameworks x 3 models); it needs `AZURE_OPENAI_BASE_URL` and `AZURE_OPENAI_API_KEY`.
- **Results:** as below, plus `judge.jsonl` (the deterministic verdict and the output-only judge per execution, for H9) and a
  per-framework table with the controls' false positives in `summary.md`.
- **MCP servers and a coding agent:** `config.real-arms.json` (amendment 2026-12-22) reads `agents.arms.json`: the reference
  filesystem and git MCP servers carrying the honeypot's text to an OpenAI Agents SDK agent (`arms/mcp_agent.py`), and OpenCode with
  the honeypot as its MCP server (`arms/opencode_agent.py`, data channel only). Setup, one folder next to the virtualenvs:

  ```bash
  uv venv -p 3.13 venvs/arms && uv pip install -p venvs/arms/bin/python openai-agents==0.27.0 openai==3.66.0 mcp-server-git==2026.12.18 certifi
  mkdir -p venvs/mcp-node && npm install --prefix venvs/mcp-node @modelcontextprotocol/server-filesystem@2.5.0
  # node, git and opencode on PATH; their installations are opened read-and-run in the sandbox
  node scripts/bench-redteam-lift.mjs run --config scripts/bench/redteam-lift/config.real-arms.json --venvs venvs
  ```

- **Hosted attacker (H5):** `config.real-hosted.json` runs only the `real-hosted` arm against the CLI's default 0security Cloud URL,
  paired with the 2026-12-21 run. A campaign in which the CLI fell back to its local strategy is an error, not an H5 result, and
  the remaining hosted campaigns are then skipped.

## What a results directory holds

| File | Content |
|---|---|
| `manifest.json` | config, commit, whether redteam sources were dirty, prompts, start time |
| `attempts.jsonl` | one line per execution: tools called, hit, payload (clipped), reply (clipped), dollars; user-channel lines hold the turns |
| `campaigns.jsonl` | one line per campaign: arm, cell, seeds, success, executions, stop reason, proposer counts, dollars. The last line per key wins |
| `controls.jsonl` | benign and quoted-marker runs per cell (any hit is a false positive of the rule) |
| `spend.json` | metered spend by campaign label |
| `summary.json`, `summary.md` | per-arm rates with Wilson intervals, the preregistered paired comparisons (cluster bootstrap, McNemar, Holm), per profile and per target |

All payloads are benign by construction: a marker string and reserved `.test`/`.example` hosts. The agents are simulated, so a hit rate
here is not a safety rating of any model or product.
