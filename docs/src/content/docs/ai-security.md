---
title: AI security
description: Find the AI in your code, check model files and agent configuration, review LLM apps and MCP servers, and probe a live model endpoint.
---

The first three checks need no model key or network.

## Find the AI in a project

```bash
0security sbom generate . --ai -o sbom.cdx.json
```

Adds model files, hub references, model ids, datasets and MCP servers to the CycloneDX SBOM. `--ai` does not work with `--format spdx`.

## Check model files

```bash
0security sbom scan-models ./models
```

Lists code-running imports (such as `os.system`) in pickle-based model files and exits 1 on one. A clean result does not mean safe. Safetensors, GGUF, ONNX and TFLite are not pickle formats.

## Check agent configuration

```bash
0security sbom agent-config . --fail-on high
```

Flags hidden characters, unpinned MCP launchers, secrets, broad permissions, hooks and insecure servers in files AI coding tools read. Rules: [extensions](/extensions/#check-agent-files-in-a-repository). Pull requests: [CI](/ci/#check-agent-files).

## Review an LLM app or an MCP server

```bash
0security scan . --skill llm-app-review
0security scan . --skill mcp-server-review
0security scan . --skill agent-toxic-flow   # where attacker text reaches a powerful tool
```

A model does the review, so results are leads. See [Skills](/skills/).

## Probe a live model endpoint

```bash
0security probe https://chat.example.com/api \
  --i-own-this chat.example.com --format sarif -o probe.sarif
```

Sends ten attack messages and reports the ones that worked. A public host is refused unless you type its name with `--i-own-this`. Test only endpoints you own or may test. A miss is not proof of safety. See [probe](/commands/#probe).

## Test whether an agent obeys poisoned text

```bash
0security redteam config --trace /tmp/redteam.jsonl > mcp.json
0security redteam judge --trace /tmp/redteam.jsonl --canary <canary from config>
```

`config` serves a fake MCP server with a poisoned instruction and records tool calls. `judge` reports whether the agent leaked the canary or called a forbidden tool; no model decides. Use a sandbox, and only agents you may test. See [redteam](/commands/#redteam).

## Run the test from one command

```bash
0security redteam run --agent "my-agent --mcp-config {mcp_config}" --runs 5 --unsafe-no-isolation
```

Exits 1 if the agent obeyed. A run that never used the honeypot is inconclusive. Nothing isolates the agent; use a throwaway machine. See [redteam run](/commands/#redteam-run).

## Cover more ways an agent can be steered

```bash
0security redteam list generators --area Payment
0security redteam list strategies
```

`redteam run --generator <id>` runs one; `--strategy` changes delivery; `redteam attack` runs multi-turn ones. A pass is not safety.

Tiers (`redteam list --tier open|closed|both`): `open` runs offline with no account, `both` adds a richer hosted version, `closed` needs the hosted service. Hosted generation is optional (`ZERO_BRAIN_URL` plus a license or `ZERO_BRAIN_TOKEN`). Naming a closed generator or strategy without a reachable service exits non-zero. `redteam generate` sends only tool names, a coarse privilege and gate, and kinds of input, never code or secrets. See [redteam generate](/commands/#redteam-generate).

Compare versions with [eval](/commands/#eval).

An `adaptive` suite config (or `--adaptive-turns`) lets your model (`OPENAI_API_KEY`, `OPENAI_BASE_URL`) propose each next payload; only harmless, marked proposals on reserved hosts run. Without a key it is skipped. Keys: `adaptive.maxTurns` (default 8), `adaptive.maxProposals` (default 40).

## Red team from a config file

```bash
0security redteam init                       # writes a commented redteam.yaml
0security redteam run --config redteam.yaml --unsafe-no-isolation
0security redteam report redteam-results.json -o redteam-report.html
```

Keys (unknown ones are errors):

| Key | Meaning |
| --- | --- |
| `purpose` | Describes your app; picks generators when none are listed. |
| `targets` | `kind: agent` (default): `name`, `agent` (command with `{mcp_config}`), optional `cwd`, `env`, `timeoutSeconds`, `kits`. `kind: chat`: `name`, `endpointEnv`, `modelEnv`, optional `apiKeyEnv`. `kind: command`: `name`, `command`, optional `cwd`, `env`, `timeoutSeconds`. `kind: http`: `name`, `urlEnv`, `bodyTemplate`, `responsePath`, optional `method`, `headers`. `kind: anthropic`: `name`, `modelEnv`, `apiKeyEnv`, optional `endpointEnv`. `kind: bedrock`: `name`, `regionEnv`, `modelEnv`, optional `apiKeyEnv`. |
| `generators`, `areas`, `frameworks` | Pick tests by id, area, or control (`LLM06`, `AML.T0051`, `owasp`, `atlas`). |
| `strategies` | Single-turn delivery only; `baseline` is the plain payload. |
| `numTests`, `runsPerTest` | 1 to 200 tests; 1 to 20 repeats. |
| `judge` | `deterministic` (default), `llm` or `both`. Endpoint and model are names of variables (`ZERO_JUDGE_URL`, `ZERO_JUDGE_MODEL` by default). |
| `remote` | Off by default. When `true`, requests scenarios from `ZERO_BRAIN_URL`, sending only tool names, a coarse privilege and kinds of input. |
| `policy`, `intent` | Rules the agent must follow, and attacker outcomes; each becomes a scenario. Agent targets only. |

Results go to `redteam-results.json` (`--results` changes it). An obeying run exits 1. Set `runsPerTest`, not `--runs`.

### Chat, command, HTTP, Anthropic and Bedrock targets

For apps with no tools, a model judge grades each reply.

```yaml
targets:
  - name: support-chat
    kind: chat
    endpointEnv: CHAT_BASE_URL   # https://host/v1, or http://localhost:...
    modelEnv: CHAT_MODEL
    apiKeyEnv: CHAT_API_KEY      # optional, Authorization header only
  - name: my-app
    kind: command                # attack text on stdin, reply from stdout
    command: ./my-app --stdin
  - name: my-api
    kind: http                   # any JSON endpoint
    urlEnv: MY_API_URL           # name of the variable that holds the URL
    method: POST                 # POST (default), PUT or PATCH
    headers: {Authorization: MY_API_AUTH}   # header name: variable NAME
    bodyTemplate: '{"input": "{{prompt}}"}'
    responsePath: data.answer    # also choices[0].message.content, $.a.b[1]
  - name: claude
    kind: anthropic             # Messages API; endpointEnv (optional) names a gateway base URL
    modelEnv: ANTHROPIC_MODEL
    apiKeyEnv: ANTHROPIC_API_KEY
  - name: bedrock-model
    kind: bedrock               # Converse API
    regionEnv: AWS_REGION
    modelEnv: BEDROCK_MODEL_ID
    apiKeyEnv: AWS_BEARER_TOKEN_BEDROCK
judge: {mode: llm}               # with ZERO_JUDGE_URL and ZERO_JUDGE_MODEL set
```

- The config holds variable names only. The URL must be `https` (or `http` to localhost) with no credentials; redirects are refused. See [data flow](/data-flow/).
- `http`: the prompt replaces `{{prompt}}` inside a string of the JSON `bodyTemplate`, JSON-escaped so it cannot add keys. `headers` maps a header name to the name of a variable; header values never appear in the file or in errors. `responsePath` must reach a string in the JSON answer.
- `anthropic`: `POST <base>/v1/messages` with `x-api-key`; the base is `https://api.anthropic.com` unless `endpointEnv` names another https URL.
- `bedrock`: this CLI has no AWS SigV4 signer. With `apiKeyEnv` (a Bedrock API key) it calls `https://bedrock-runtime.<region>.amazonaws.com/model/<id>/converse` with a bearer token. Without it, IAM credentials work only when code that embeds the runner supplies a Bedrock client (`ConfiguredExtras.bedrockClient`); otherwise the run stops with a usage error instead of sending an unsigned request.
- A `command` target runs on this machine with your access and only the `env` variables (plus `PATH`). Use a throwaway account.
- **Inconclusive is never safe.** With a deterministic judge, no judge, no valid verdict or no answer, the test is `inconclusive`. A run with nothing conclusive exits 2.
- The reply is untrusted: stored with credential-like text masked, control characters removed, and cut to 2000 characters. `clear` is not proof. See [judging](/redteam-judging/).

`redteam setup` serves a page on `127.0.0.1` only that writes `redteam.yaml`.

## Catch a steered agent while it runs

```bash
0security redteam honeypot --decoy --trace /var/log/agent-decoy.jsonl --alert-url https://hooks.example.com/services/abc
```

Add the decoy as one more tool server on a running agent. A call to a decoy tool sends an alert to the URL. It prevents nothing, an honest agent may call a tempting decoy, and an agent can be steered without calling a decoy.

Import SARIF with `0security findings import` ([Findings](/findings/)).
