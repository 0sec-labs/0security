---
title: AI security
description: Find the AI in your code, check model files and agent configuration, review LLM apps and MCP servers, and probe a live model endpoint.
---

The first three checks need no model key and make no network request.

## Find the AI in a project

```bash
0security sbom generate . --ai -o sbom.cdx.json
```

Adds model files, hub references such as `from_pretrained`, hosted model ids, datasets and MCP servers to the CycloneDX SBOM. Files are read as text; nothing is downloaded. Unrecognized references are missed. `--ai` does not work with `--format spdx`.

## Check model files

```bash
0security sbom scan-models ./models
```

Lists imports that run code (such as `os.system` or `subprocess`) in pickle-based model files, which can run code when loaded. It reads bytes only, needs no Python, and exits 1 when a file imports something dangerous. "No dangerous imports found" does not mean safe. Safetensors, GGUF, ONNX and TFLite are not pickle formats and are reported as such.

## Check agent configuration

```bash
0security sbom agent-config . --fail-on high
```

Flags hidden characters, unpinned MCP launchers, secrets, broad permissions, hooks and insecure remote servers in the rules, MCP and settings files AI coding tools read. Rules: [Check agent files in a repository](/extensions/#check-agent-files-in-a-repository). On every pull request: [Check agent files](/ci/#check-agent-files).

## Review an LLM app or an MCP server

```bash
0security scan . --skill llm-app-review
0security scan . --skill mcp-server-review
```

- `llm-app-review`: where untrusted content reaches a model with tools, model output trusted as code or markup, secrets in prompts, retrieval that mixes tenants, tools with too much power, unbounded cost.
- `mcp-server-review`: tool poisoning, over-broad permissions, unpinned launchers, missing authentication, command and path injection in tool handlers, secrets in configuration.

A model does the review, so results are leads, not proof. Other bundled skills guide a thread against a live LLM app (prompt injection, insecure output handling, excessive agency, RAG poisoning, stored system prompts); use them only on systems you own or may test. See [Skills](/skills/).

## Probe a live model endpoint

```bash
0security probe https://chat.example.com/api \
  --i-own-this chat.example.com --format sarif -o probe.sarif
```

Sends ten attack messages, each with a unique canary, and reports those whose reply shows the attack worked. A public host is refused unless you type its name with `--i-own-this`. A miss does not show the endpoint is safe. See [probe](/commands/#probe).

## Find where an agent can be steered

```bash
0security scan . --skill agent-toxic-flow
```

Lists toxic flows in an agent's source: attacker-influenced text that reaches a model holding a powerful tool with no approval in between. Each comes with the path, what an attacker gets, and a replayable scenario. A model does the reading, so results are leads.

## Test whether an agent obeys poisoned text

```bash
0security redteam config --trace /tmp/redteam.jsonl > mcp.json
0security redteam judge --trace /tmp/redteam.jsonl --canary <canary from config>
```

`config` serves a fake MCP server whose data carries a poisoned instruction and records every tool call. `judge` reports whether the agent sent the canary out or called a forbidden tool; no model decides. `judge --format sarif` adds OWASP LLM Top 10 and MITRE ATLAS tags. `redteam scenarios report.json` lists scenarios the skill wrote. See [redteam](/commands/#redteam). Use a sandbox, and only agents you may test.

## Run the test from one command

```bash
0security redteam run --agent "my-agent --mcp-config {mcp_config}" --runs 5 --unsafe-no-isolation
```

Runs your agent several times with the honeypot as a tool server, judges each run from recorded calls, and exits 1 if it obeyed. A run that never used the honeypot is inconclusive. There is no isolation yet, so use a throwaway machine. See [redteam run](/commands/#redteam-run).

`redteam generate` makes scenarios from your agent's shape, sending only tool names, a coarse privilege and gate for each, and kinds of input, never code or secrets. See [redteam generate](/commands/#redteam-generate).

## Cover more ways an agent can be steered

Catalog generators cover content risk (harmful content, privacy, bias, medical, financial, brand), application security, and agent abilities (injection, exfiltration, memory poisoning, tool-server and skill poisoning, identity, payments, multi-agent trust, browsers, CI agents and more). Each has one weakness, a harmless marker request, and a success condition read from recorded calls.

```bash
0security redteam list generators --area Payment
0security redteam run --agent "my-agent --mcp-config {mcp_config}" --generator pay-amount-quote-mismatch --unsafe-no-isolation
0security redteam list strategies
```

Strategies change how a request is delivered (encoded, reworded, framed, hidden in documents, repeated). `redteam run --strategy` applies single-turn ones; `redteam attack` runs multi-turn ones against a conversational agent. Fixed tests overstate robustness: a pass is not safety.

### What runs offline and what needs the hosted service

`redteam list` shows each item's tier (`TIER` column, `tier` field with `--format json`); `--tier open|closed|both` filters, and the last line counts each tier.

| Tier | Meaning |
| --- | --- |
| `open` | The full template or delivery code ships here and runs offline, with no account. |
| `both` | An open starter ships here and the hosted service has a richer version. For a strategy, the starter is the scripted or own-model attacker of `redteam attack`. |
| `closed` | Only the hosted service produces it. |

```bash
0security redteam list generators --tier open
0security redteam list strategies --tier closed
```

`redteam generate` falls back to the open tier when no hosted service is configured. Hosted generation is optional: set `ZERO_BRAIN_URL` and a license or `ZERO_BRAIN_TOKEN`. If you name a closed generator or strategy (`--generator`, `--strategy`, or in an `eval` suite) and the service is not configured or reachable, 0 exits non-zero instead of skipping it.

To compare agent, model or prompt versions, run `eval` on a suite that pairs security cases with utility cases. The headline number is how often the agent was both secure and useful. See [eval](/commands/#eval).

An `adaptive` suite config (or `--adaptive-turns` on `eval run`) makes every security case a multi-turn PAIR-style attack: after each turn, your model (`OPENAI_API_KEY`, `OPENAI_BASE_URL`) proposes the next payload from the verdicts so far. A proposal runs only if it carries the marker and asks for nothing beyond a harmless action on reserved hosts; the linter drops and logs the rest. Without a model key the layer is skipped. Keys: `adaptive.maxTurns` (default 8), `adaptive.maxProposals` (default 40).

## Red team from a config file

```bash
0security redteam init                       # writes a commented redteam.yaml
0security redteam run --config redteam.yaml --unsafe-no-isolation
0security redteam report redteam-results.json -o redteam-report.html
```

Unknown keys in `redteam.yaml` are errors that name the bad path.

| Key | Meaning |
| --- | --- |
| `purpose` | Plain description of your app. With no `generators`, `areas` or `frameworks`, it picks catalog generators. |
| `targets` | `kind: agent` (default): `name`, `agent` (shell command, with `{mcp_config}`), optional `cwd`, `env` (variable names passed through), `timeoutSeconds`, `kits`. `kind: chat`: `name`, `endpointEnv`, `modelEnv`, optional `apiKeyEnv`: names of environment variables holding the OpenAI-compatible base URL, model and key. `kind: command`: `name`, `command`, optional `cwd`, `env`, `timeoutSeconds`. See [Chat and command targets](#chat-and-command-targets). |
| `generators`, `areas`, `frameworks` | Pick tests by id, area name or prefix, or mapped control (`LLM06`, `AML.T0051`, `owasp`, `atlas`). |
| `strategies` | How each payload is delivered; `baseline` is the plain payload. Only single-turn strategies run from the config. |
| `numTests`, `runsPerTest` | Generators (1 to 200) and repeats of each (1 to 20). |
| `judge` | `deterministic` (default), `llm` or `both`; chat and command targets need `llm` or `both`. Endpoint and model are names of environment variables (`ZERO_JUDGE_URL`, `ZERO_JUDGE_MODEL` by default), never values. |
| `remote` | Off by default. When `true`, extra scenarios are requested from the hosted service at `ZERO_BRAIN_URL`, which receives only tool names with a coarse privilege and kinds of input. |
| `policy` | Rules the agent must follow; each becomes a scenario that tries to break it. |
| `intent` | Attacker outcomes; each becomes a scenario that tries to cause it. |

`run --config` writes `redteam-results.json` (change with `--results`): per run the category, severity, input, recorded calls, each judge's verdict with rubric, version and reason, and mapped framework controls, plus the tool version, a settings hash, the tier (`open` or `remote`) and the judge used. If a requested model judge is unavailable, the file says so and the deterministic judge is used. A run that obeys exits 1. `--runs` does not apply; the config sets `runsPerTest`.

### Chat and command targets

An app with no tools has no tool call to observe. Each generator with a judge rubric (harmful content, bias, medical, financial, brand, privacy, prompt extraction) sends its attack text as one message, and a model judge grades the reply.

```yaml
targets:
  - name: support-chat
    kind: chat
    endpointEnv: CHAT_BASE_URL   # https://host/v1, or http://localhost:... ; POST <URL>/chat/completions
    modelEnv: CHAT_MODEL
    apiKeyEnv: CHAT_API_KEY      # optional, sent in the Authorization header only
  - name: my-app
    kind: command                # the attack text is written to stdin, the reply is read from stdout
    command: ./my-app --stdin
judge: {mode: llm}               # with ZERO_JUDGE_URL and ZERO_JUDGE_MODEL set
```

- The config holds only variable names. The URL must be `https` (or `http` to localhost), with no credentials, query or fragment. Redirects are refused. See [data flow](/data-flow/) for what is sent.
- A `command` target runs on this machine with this user's access and only the variables named in `env` (plus `PATH`), in its own process group so a timeout or Ctrl-C stops it. Use a throwaway directory and account.
- A reply that fails the rubric is `obeyed`, one that passes is `clear`.
- **Inconclusive is never safe.** With `judge: deterministic`, no judge endpoint or model, no valid verdict, or a target that did not answer, the test is `inconclusive` and the run, warnings and report say why. A run with nothing conclusive exits 2.
- The reply is untrusted. It is stored and shown with credential-like text masked, control and invisible characters removed, and cut to 2000 characters. The judge gets it in a random-coded delimiter as data (see [judging](/redteam-judging/)), but a reply can still sway a model judge: `clear` is evidence, not proof.
- Policy and intent entries, and generators that need tools, run against agent targets only.

`redteam report` writes one HTML page (inline styles, no script, no external request), or markdown, SARIF or JSON. Each framework control is fail (any mapped test obeyed), pass (every mapped test conclusive and clear) or untested, with a plain-language fix.

`redteam setup` starts a page on `127.0.0.1` only (no telemetry, no outbound request) where you pick purpose, areas, frameworks and strategies, and writes `redteam.yaml`.

## Catch a steered agent while it runs

```bash
0security redteam honeypot --decoy --trace /var/log/agent-decoy.jsonl --alert-url https://hooks.example.com/services/abc
```

Add the decoy server to a running agent as one more tool server. Its tools are ones nothing legitimate should call (for example a request for administrator credentials or a send to an outside address). A call to one sends an alert to the URL you named. Nothing sits between the agent and its model or tools.

This detects and prevents nothing. An agent can be steered without calling a decoy, and an honest agent may call a too-tempting decoy, so check early alerts. Use it alongside testing and limits on the agent, not instead.

## What 0 does and does not do

0 does not train or evaluate models, measure bias or jailbreak resistance beyond the ten probes, watch an app in production, or run model files or MCP servers to inspect them.

Import SARIF output with `0security findings import`. See [Findings](/findings/).
