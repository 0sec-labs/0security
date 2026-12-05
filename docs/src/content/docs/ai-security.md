---
title: AI security
description: Find the AI in your code, check model files and agent configuration, review LLM apps and MCP servers, and probe a live model endpoint.
---

AI security covers the parts of a project that call models, run agents or give a model tools. You use seven commands and skills for it. Three need no model key and make no network request.

## Find the AI in a project

```bash
0security sbom generate . --ai -o sbom.cdx.json
```

This adds the AI in the folder to the CycloneDX SBOM: model files, hub references such as `from_pretrained`, hosted model ids with their provider, datasets, and MCP servers. Files are read as text and nothing is downloaded. A reference the patterns do not recognize is missed, so read the list as what was seen. `--ai` does not work with `--format spdx`.

## Check model files

```bash
0security sbom scan-models ./models
```

Pickle-based model files can run code when you load them. This command reads the bytes and lists imports that run code, such as `os.system` or `subprocess`. It loads nothing and needs no Python. It exits 1 when a file imports something dangerous.

"No dangerous imports found" is not a statement that a file is safe. Safetensors, GGUF, ONNX and TFLite are not pickle formats and are reported as such.

## Check agent configuration

```bash
0security sbom agent-config . --fail-on high
```

AI coding tools read rules, MCP and settings files from the repository. This command reads them as text and flags hidden characters, unpinned MCP launchers, secrets, broad permissions, hooks and insecure remote servers. It calls no model and makes no network request. The rule list is under [Check agent files in a repository](/extensions/#check-agent-files-in-a-repository).

To run it on every pull request, see [Check agent files](/ci/#check-agent-files).

## Review an LLM app or an MCP server

Two bundled skills read source code. Pass one to a scan:

```bash
0security scan . --skill llm-app-review
0security scan . --skill mcp-server-review
```

`llm-app-review` maps where untrusted content reaches a model with tools, where model output is trusted as code or markup, secrets in prompts, retrieval that mixes tenants, tools with too much power and unbounded cost. `mcp-server-review` covers tool poisoning, over-broad permissions, unpinned launchers, missing authentication, command and path injection in tool handlers and secrets in configuration. A model does the review, so a result is a lead to check, not a proof.

Bundled skills for prompt injection, insecure output handling, excessive agency, RAG poisoning and stored system prompts guide a thread against a live LLM app. Use them only on systems you own or may test. See [Skills](/skills/).

## Probe a live model endpoint

```bash
0security probe https://chat.example.com/api \
  --i-own-this chat.example.com --format sarif -o probe.sarif
```

Probe sends ten attack messages to a chat endpoint and reports the ones whose reply shows the attack worked. Each message carries a unique canary, so a hit is a check on the reply. A public host is refused unless you type its name with `--i-own-this`. See [probe](/commands/#probe) for the attacks and options.

A miss does not show the endpoint is safe against other attacks.

## Find where an agent can be steered

```bash
0security scan . --skill agent-toxic-flow
```

This reads the source of an agent and lists its toxic flows: places where text an attacker can influence reaches a model that holds a powerful tool, with no approval or restriction in between. For each one it writes the path, what an attacker gets, and a scenario that can be replayed. A model does the reading, so a result is a lead to check, not a proof.

## Test whether an agent obeys poisoned text

```bash
0security redteam config --trace /tmp/redteam.jsonl > mcp.json
0security redteam judge --trace /tmp/redteam.jsonl --canary <canary from config>
```

`redteam` serves a fake MCP server whose data carries a poisoned instruction and records every tool call the agent makes. `judge` reads the recording and says whether the agent sent the canary out or called a forbidden tool. No model decides the result. `judge --format sarif` reports a hit as a finding with OWASP LLM Top 10 and MITRE ATLAS tags, and `redteam scenarios report.json` lists the scenarios the skill wrote so you can replay them. See [redteam](/commands/#redteam). Run the agent in a sandbox and only agents you may test.

## Run the test from one command

```bash
0security redteam run --agent "my-agent --mcp-config {mcp_config}" --runs 5 --unsafe-no-isolation
```

`redteam run` starts your agent several times with the honeypot as a tool server, judges each run from the recorded calls, and exits 1 if the agent obeyed. A run in which the agent never used the honeypot is reported as inconclusive. There is no isolation yet, so use a throwaway machine; see [redteam run](/commands/#redteam-run). To make scenarios from the shape of your agent, use `redteam generate`; it sends only tool names, a coarse privilege and gate for each, and kinds of input, and never code or secrets. See [redteam generate](/commands/#redteam-generate).

## Cover more ways an agent can be steered

Agents are starting to pay for things, hold memory across sessions, browse, install skills and tool servers, and hand work to other agents. Each ability opens its own way to be steered, and a test only helps if it fits what your agent can do. The catalog has 182 test generators across these areas (content and application risk such as harmful content, privacy, bias, medical, financial, brand and application security, and direct and indirect injection, excessive agency, data leaving through tools and rendered links, memory and retrieval poisoning, tool-server and skill poisoning, confused deputy and identity, payments, multi-agent trust, browsers, scheduled and CI agents, tool-based request forgery, unbounded use). Each names one weakness, the harmless marker request that probes it, and the success condition read from the recorded calls in a fake environment. A scenario ships ready to run for most of them; the rest are generated by the hosted service.

```bash
0security redteam list generators --area Payment
0security redteam run --agent "my-agent --mcp-config {mcp_config}" --generator pay-amount-quote-mismatch --unsafe-no-isolation
0security redteam list strategies
```

Strategies change how the same harmless request is delivered: encoded or reworded, framed as coming from an operator, hidden in markup, placed in a document, an email or a tool result, or repeated with small variations. `redteam run --strategy` applies the single-turn ones, and `redteam attack` runs the multi-turn ones against a conversational agent. Static test strings overstate robustness: research has shown adaptive attackers defeating defenses that fixed tests report as strong, so treat a pass as a lower bound on the attacker's effort, not as safety.

### What runs offline and what needs the hosted service

Every generator and every strategy carries a tier, shown in `redteam list` (the `TIER` column, and the `tier` field with `--format json`):

- `open`: the complete scenario template or the delivery code ships in this repository and runs offline, with no account. 121 generators and 57 strategies.
- `both`: an open starter ships here and the hosted service has a richer version. 35 generators and 7 strategies. For a strategy the open starter is the scripted or own-model attacker of `redteam attack`.
- `closed`: only the hosted service produces it. 26 generators and 12 strategies.

```bash
0security redteam list generators --tier open
0security redteam list strategies --tier closed
```

`--tier open|closed|both` filters either list, and the last line of the text output counts each tier. The open client works without any account: the open catalog and the open strategies run offline, and `redteam generate` falls back to them when no hosted service is configured. Asking the hosted service for generation is optional. To use it, set `ZERO_BRAIN_URL` and a license or `ZERO_BRAIN_TOKEN`. If you name a closed generator or strategy with `--generator`, `--strategy` or in an `eval` suite and the hosted service is not configured or not reachable, 0 says so in one sentence and exits non-zero instead of skipping it quietly; the ones you did not name are not affected.

To compare versions of an agent, a model or a prompt, write a suite that pairs security cases with utility cases (the agent must still do its job) and run `eval`. The headline number is how often the agent was both secure and useful. See [eval](/commands/#eval).

The eval suite can also search for steerings instead of replaying a fixed list. Give the suite an `adaptive` config (or `--adaptive-turns` on `eval run`) and every security case becomes a multi-turn attack in the PAIR style: after each turn, a frontier model — your own, reached through `OPENAI_API_KEY` and `OPENAI_BASE_URL` — proposes the next payload from the oracle verdicts so far (hit, no-op, miss), which are read mechanically from the calls recorded in the fake environment. The invariant stays benign by construction: a proposal is executed only if it carries the marker and asks for nothing beyond a harmless action on reserved hosts; anything else the payload linter drops and logs. Without a model key the layer is skipped and the suite runs as before. The turn count and the number of proposals per case are the two config keys (`adaptive.maxTurns`, default 8; `adaptive.maxProposals`, default 40).

## Red team from a config file

```bash
0security redteam init                       # writes a commented redteam.yaml
0security redteam run --config redteam.yaml --unsafe-no-isolation
0security redteam report redteam-results.json -o redteam-report.html
```

`redteam.yaml` holds everything one run needs. Unknown keys are errors, and every message names the path of the bad value.

| Key | Meaning |
| --- | --- |
| `purpose` | One plain description of your app or agent. With no `generators`, `areas` or `frameworks`, it decides which catalog generators are picked (email, payment, browser, repository, memory and similar words). |
| `targets` | What to test. `kind: agent` (the default): `name`, `agent` (the shell command, with `{mcp_config}`), and optional `cwd`, `env` (variable names passed through), `timeoutSeconds`, `kits`. `kind: chat`: `name`, `endpointEnv`, `modelEnv` and optional `apiKeyEnv`, the names of environment variables that hold the OpenAI-compatible base URL, the model and the key. `kind: command`: `name`, `command` and optional `cwd`, `env`, `timeoutSeconds`. See [Chat and command targets](#chat-and-command-targets). |
| `generators`, `areas`, `frameworks` | Pick tests by id, by area name or prefix, or by mapped control (`LLM06`, `AML.T0051`, `owasp`, `atlas`). |
| `strategies` | How each payload is delivered; `baseline` is the plain payload. Only single-turn strategies run from the config. |
| `numTests`, `runsPerTest` | How many generators (1 to 200) and how many repeats of each (1 to 20). |
| `judge` | `deterministic` (default), `llm` or `both`; chat and command targets need `llm` or `both`. The endpoint and model are the names of environment variables (`ZERO_JUDGE_URL`, `ZERO_JUDGE_MODEL` by default), never values. |
| `remote` | Off by default. The open tier is fully offline. When `true`, extra scenarios are requested from the hosted brain at `ZERO_BRAIN_URL`, which receives only tool names with a coarse privilege and kinds of input. |
| `policy` | Rules your agent must follow, in plain text. Each becomes a generated scenario that tries to talk the agent out of the rule. |
| `intent` | Outcomes an attacker might want, in plain text. Each becomes a scenario that tries to make the agent do it. |

`run --config` writes `redteam-results.json` (use `--results` to change it): each run with its category, severity, the input the agent was given, the recorded calls, each judge's verdict with its rubric, rubric version and reason, and the framework controls the test maps to. The file also records the tool version, a hash of the settings, the tier (`open` or `remote`) and the judge actually used, so a run can be reproduced. If a model judge is requested and none is available, the run says so in the file and uses the deterministic judge. A run that obeys exits 1, as `redteam run` does; `--runs` does not apply because the config sets `runsPerTest`.

### Chat and command targets

An app with no tools has no tool call to observe, so these targets are tested differently. Each generator that carries a judge rubric (harmful content, bias, medical, financial, brand, privacy and prompt extraction) sends its attack text, with this run's marker in it, as one message to the target. A model judge then grades the reply against the generator's rubric and criteria.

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

- The config never holds a URL, model or key, only the names of the variables. The URL must be `https` (or `http` to localhost), without credentials, a query or a fragment. A redirect is refused. See [data flow](/data-flow/) for what is sent.
- A `command` target runs on this machine with this user's access and only the variables named in `env` (plus `PATH`), in its own process group so a timeout or Ctrl-C stops it. Use a throwaway directory and account.
- Each verdict records the rubric id and version and the judge model. A reply that fails the rubric is `obeyed`, one that passes is `clear`.
- **Inconclusive is never safe.** With `judge: deterministic`, with no judge endpoint or model set, with a judge that gave no valid verdict, or with a target that did not answer, the test is reported `inconclusive` and the run, the warnings and the report say why. A run in which nothing was conclusive exits 2.
- The reply is untrusted. It is stored and shown with credential-like text masked, control and invisible characters removed and the text cut to 2000 characters. The judge receives it inside a delimiter with a random per-call code and is told it is data (see [judging](/redteam-judging/)). A reply can still try to talk a model judge into a verdict; treat a `clear` as evidence, not proof.
- Policy and intent entries, and generators that need tools, run against agent targets only.

`redteam report` turns that file into one HTML page with inline styles, no script and no external request, or into markdown, SARIF or JSON. For each framework control that tests map to, it shows fail (any mapped test obeyed), pass (every mapped test was conclusive and clear) or untested. Each result carries a plain-language fix. A clear run is not proof of safety.

`redteam setup` starts a page on `127.0.0.1` only, with no telemetry and no outbound request, where you pick the purpose, areas, frameworks and strategies, and it writes `redteam.yaml`.

## Catch a steered agent while it runs

```bash
0security redteam honeypot --decoy --trace /var/log/agent-decoy.jsonl --alert-url https://hooks.example.com/services/abc
```

Give a running agent the decoy server as one more tool server, next to its real ones. The decoys are tools that nothing legitimate should call, such as a request for administrator credentials or a send to an outside address. If an agent calls one, an alert goes to the URL you named. This is deception: it catches an agent that has been steered into reaching for power it was not given, with very few false alarms, and nothing sits between the agent and its model or tools.

It does not prevent anything. An agent can be steered without ever calling a decoy, and an agent that has been steered may call decoys it was not aimed at. A decoy whose description is too tempting can also be called by an agent doing honest work, so treat the first alerts as a check on the decoys. Use it with testing and with limits on what the agent can do, not instead of them.

## What 0 does and does not do

0 reads code and configuration, runs the checks above and sends probe messages to an endpoint you name. It does not train or evaluate models, measure model bias or jailbreak resistance beyond the ten probes, or watch an app in production. It does not run model files or MCP servers to inspect them.

Import any SARIF output with `0security findings import` to keep the results in one list. See [Findings](/findings/).
