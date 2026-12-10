---
title: Models
description: Connect a model provider, choose models per role and control how 0 routes model calls.
---

## Connect

In the browser, run `0security`, open **Settings → Models**, pick a provider and paste a key or sign in. Choose a **Default model** there too.

From a shell, export the key and run:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
0security scan ./your-repo
```

`0security models connect` lists providers and saves a connection; `0security models connect --test` tests a saved one.

With no model connected, `0security scan` stops before it starts a console. It prints the pattern-scanner pre-pass leads, marked as not verified, then one message with these two ways in, and exits 2. Connect a model and run it again, and the agent verifies those leads. `--prepass off` prints only the message.

| Provider | Environment |
| --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| ChatGPT Codex | `codex login`, or `ZERO_CHATGPT_ACCESS_TOKEN` / `ZERO_CHATGPT_OAUTH_REFRESH_TOKEN` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Azure OpenAI | `AZURE_OPENAI_API_KEY` and endpoint ([details](#azure-openai)) |
| DeepSeek | `DEEPSEEK_API_KEY` |
| Z.ai GLM | `Z_AI_API_KEY` |
| Moonshot Kimi | `KIMI_API_KEY` |
| Alibaba Qwen | `QWEN_API_KEY` and `QWEN_BASE_URL` |
| xAI Grok | `XAI_API_KEY` |
| OpenCode Zen | `OPENCODE_API_KEY` (`OPENCODE_BASE_URL` changes the endpoint) |
| Together AI | `TOGETHER_API_KEY` ([details](#together-ai)) |
| GMI Cloud | `GMI_API_KEY` ([details](#gmi-cloud)) |
| Amazon Bedrock | AWS credential chain, with `ZERO_SELECTED_PROVIDER=bedrock` ([details](#amazon-bedrock)) |

`0security config doctor` lists each provider as `configured`, `bad` or `missing`. `configured` means a key exists, not that it works.

For shared use (team, CI, service) use an API key, [Bedrock](#amazon-bedrock), a [gateway](#enterprise-gateway-bedrock-through-litellm) or [Entra ID](#azure-openai-with-entra-id). Consumer subscription logins, including `codex login` and [ChatGPT Codex](#chatgpt-codex), are for individual local use only. Do not put them on a shared machine, in CI or behind a service. Check your provider's terms.

## Choose a model

The thread model picker changes the model while idle. The CLI takes `--model <id>` or `ZERO_MODEL` (`--model` wins). Use a model with tool calling.

```bash
env ZERO_SELECTED_PROVIDER=openai ZERO_MODEL=<model-id> \
  0 -p "Review ./authorized-repo"
```

## Custom and local providers

Any OpenAI-compatible Chat Completions server works. In the browser, choose **OpenAI / Custom AI Provider** under **Providers** and enter the base URL with its version path, the model ID and the key. In a shell:

```bash
export OPENAI_API_KEY="your-provider-key"
export OPENAI_BASE_URL="http://localhost:20128/v1"
export OPENAI_MODEL="your-provider/model-id"
export ZERO_SELECTED_PROVIDER="openai"
0
```

0 appends `/chat/completions`. Set `OPENAI_WIRE_API=responses` for servers that need the Responses API. Exported values override saved settings.

### Ollama

Use base URL `http://localhost:11434/v1`, any API key and a model with tool calling. A remote Ollama server receives your source context.

### Enterprise gateway: Bedrock through LiteLLM

To keep models in your AWS account, run a [LiteLLM](https://docs.litellm.ai) proxy in front of Bedrock. The proxy holds the AWS credentials, so 0 never sees them.

```yaml
model_list:
  - model_name: claude-bedrock
    litellm_params:
      model: bedrock/eu.anthropic.claude-sonnet-5-5
      aws_region_name: eu-central-1
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Start it with `litellm --config config.yaml`, then:

```bash
export OPENAI_BASE_URL="https://litellm.internal.example/v1"
export OPENAI_API_KEY="your-litellm-key"
export ZERO_SELECTED_PROVIDER="openai"
export ZERO_MODEL="claude-bedrock"
export DO_NOT_TRACK=1
0security -p "Review ./authorized-repo"
```

- `ZERO_MODEL` is the proxy's `model_name`, not the Bedrock ID. The model must support tool use.
- Leave `ZERO_LLM_FALLBACK` unset and export no other provider keys ([one region](#keep-model-traffic-in-one-region)).
- `DO_NOT_TRACK=1` stops usage counts, crash reports, the update check and catalog lookups, so gateway prices show as unknown. Model requests go only to `OPENAI_BASE_URL`.
- The `web_search` tool is on by default; `ZERO_FEATURE_WEB_SEARCH=0` turns it off.

## ChatGPT Codex

In the browser, select **ChatGPT Codex** under **Providers** and follow the device sign-in. In a shell, run `codex login`. 0 reads `~/.codex/auth.json` unless a `ZERO_CHATGPT_*` token is set. A signed-in Codex session beats stale `OPENAI_API_KEY` or `AZURE_OPENAI_API_KEY` values.

`ZERO_CODEX_AUTH_JSON_PATH` reads a different auth file. Codex rejects `--api-key`; choose **OpenAI** for a key.

## Provider notes

### Azure OpenAI

```bash
export AZURE_OPENAI_API_KEY="your-azure-key"
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
export AZURE_OPENAI_WIRE_API="responses"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

The endpoint comes from `AZURE_OPENAI_BASE_URL`, then `OPENAI_BASE_URL`, then `~/.codex/config.toml`. `AZURE_OPENAI_WIRE_API` is `chat_completions` (default) or `responses`. 

### Azure OpenAI with Entra ID

Use the machine or pod identity instead of a key:

```bash
export AZURE_OPENAI_AUTH=entra
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

Leave `AZURE_OPENAI_API_KEY` unset and grant the identity the Cognitive Services OpenAI User role.

The token comes from workload identity (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`; `AZURE_AUTHORITY_HOST` for sovereign clouds), a managed identity endpoint (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`), or the Azure VM metadata service, in that order.

The token is sent only to an `https` Azure endpoint, kept in memory and never written to disk or a log.

### Amazon Bedrock

0 calls Bedrock through the AWS SDK credential chain (environment keys, `AWS_PROFILE`, ECS task role, web identity, instance role) or `AWS_BEARER_TOKEN_BEDROCK`, and stores no AWS secret. It never picks Bedrock from ambient AWS variables: pin it and name the model.

```bash
export AWS_PROFILE="audit-prod"
export AWS_REGION="eu-central-1"
env ZERO_SELECTED_PROVIDER=bedrock \
  ZERO_MODEL="eu.anthropic.claude-sonnet-5-5" \
  0 -p "Review ./authorized-repo"
```

- Region: `AWS_REGION`, `AWS_DEFAULT_REGION`, the profile, then `us-east-1`.
- Endpoint: `BEDROCK_BASE_URL` for a VPC endpoint or proxy.
- Model: `--model`, then `ZERO_MODEL`, then `ZERO_BEDROCK_MODEL`. Default `global.anthropic.claude-sonnet-5-5` (global cross-region inference). To keep requests in one geography use the `eu.` or `us.` inference profile instead, for example `eu.anthropic.claude-sonnet-5-5`. It must support tool use through the Converse API.

For an inference profile (the default is one), allow both actions on the profile and on the foundation model behind it. Replace region and account:

```json
{
  "Effect": "Allow",
  "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
  "Resource": [
    "arn:aws:bedrock:eu-central-1:111122223333:inference-profile/global.anthropic.claude-sonnet-5-5",
    "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5"
  ]
}
```

This policy has not been run against a real Bedrock endpoint.

Bedrock has no API key, so `models connect` never asks for one. It saves non-secret settings and tells you what this host is missing:

```bash
0security models connect bedrock --region eu-central-1 --profile audit-prod --model eu.anthropic.claude-sonnet-5-5
0security models connect bedrock --test
```

- `--region` is validated offline (for example `eu-central-1`). `--profile` takes a profile name, never a key. `amazon-bedrock` and `aws-bedrock` work as aliases. `--key-env` and `--stdin` are refused.
- `connect` lists which credential sources it sees in the environment (names only, never values), the region, the model, and whether `ZERO_SELECTED_PROVIDER=bedrock` is set. It does not contact AWS. An EC2 instance role or `~/.aws` files cannot be detected offline.
- `--test` sends one real minimal request with the model you would scan with. It can cost a fraction of a cent. Exit 0 means AWS answered it. On failure it names the step (no credentials, credentials rejected, not allowed to invoke the model, expired session, model ID not accepted in the region, or AWS not reachable) and says when no credential check happened because AWS could not be reached.

**Connections → AWS identity → Amazon Bedrock** saves a region and model ID without verifying them. Host region and profile settings win.

### Together AI

Connect **Together AI** or export `TOGETHER_API_KEY`. Endpoint `https://api.together.ai/v1` (`TOGETHER_BASE_URL`). Default model `openai/gpt-oss-120b`.

Together IDs look like other providers', so pin the provider or prefix the model:

```bash
0security -p "Review ./authorized-repo" --model together/openai/gpt-oss-120b
```

### GMI Cloud

Connect **GMI Cloud** or export `GMI_API_KEY`. Endpoint `https://api.gmi-serving.com/v1` (`GMI_BASE_URL`). Default model `deepseek-ai/DeepSeek-V4-Flash`. Select with `--model gmi/<org>/<model>` or `ZERO_SELECTED_PROVIDER=gmi`.

### Qwen, OpenRouter, xAI and Kimi

- Qwen: set `QWEN_BASE_URL` for your product and region. Key types are not interchangeable.
- OpenRouter: with it selected, `--model free` maps to `nvidia/nemotron-3-super-120b-a12b:free`.
- xAI and Kimi browser sign-in needs `ZERO_XAI_OAUTH_CLIENT_ID` or `ZERO_KIMI_OAUTH_CLIENT_ID` before the app starts. Otherwise use an API key.

`OPENAI_WIRE_API`, `OPENROUTER_WIRE_API`, `XAI_WIRE_API` and `AZURE_OPENAI_WIRE_API` accept `chat_completions` or `responses`.

## How 0 picks a provider

1. A pin wins: `--provider`, `ZERO_FORCE_PROVIDER` or `ZERO_SELECTED_PROVIDER`. Also set `ZERO_MODEL`, or the run stops with `ZERO_SELECTED_PROVIDER=<provider> requires an explicit model`.
2. Otherwise `--model` or `ZERO_MODEL` routes by name, if that provider has a key.
3. Otherwise the first configured key in [ambient priority](#ambient-priority) wins.

`ZERO_SELECTED_PROVIDER` takes `openrouter`, `anthropic`, `openai`, `azure`, `deepseek`, `chatgpt-codex`, `z-ai`, `kimi`, `qwen`, `xai`, `opencode`, `together`, `gmi` or `bedrock`. Every `scan` prints the provider and model it resolved.

### Routing by model name

Prefixes route to their provider when it has a key: `together/`, `gmi/` (removed before the request), `openrouter/`, `glm-`/`z-ai/`, `qwen`, `kimi`/`k3`, `grok`/`xai/`/`x-ai/`, `opencode/` (also `muse-spark`, `mimo`, `ling`, `big-pickle`, `nemotron`, `minimax`). `gpt-*` and `o1` to `o4` go to ChatGPT Codex when signed in, else OpenAI. `claude*`, `anthropic/*` and IDs with `sonnet`, `opus` or `haiku` go to Anthropic, else OpenRouter. `deepseek-flash` and `deepseek-v4-flash` go to DeepSeek. A match without a key falls through to ambient priority.

### Ambient priority

ChatGPT Codex, DeepSeek, OpenRouter, Azure OpenAI, OpenAI, Z.ai, Kimi, Qwen, xAI, OpenCode Zen, Anthropic, Together, GMI.

An explicit `--api-key` without a pin picks by shape: `sk-or-` is OpenRouter, `sk-ant-` is Anthropic, anything else is OpenAI-compatible. Prefer environment variables: command-line secrets reach shell history.

## Connection health

**Settings → Diagnostics** shows each provider as connected, **Key rejected** (401 or 403) or **Can't reach**. Results are cached about five minutes. 

## Failover

`ZERO_LLM_FALLBACK` lists backup `<provider>:<model>` routes, comma-separated, tried in order when the primary runs out of retries or hits a plan quota:

```bash
env ZERO_LLM_FALLBACK=deepseek:deepseek-flash,azure:gpt-5-deployment \
  0 -p "Review ./authorized-repo"
```

Entries without credentials are skipped. Failover changes who receives your context and who bills you. A refusal never triggers failover, and a cyber access program request disables it.

## When a model refuses security work

Providers may block security tooling by model. A resend is refused again, so 0 reports the refusal instead of an empty result, and does not retry or switch models on its own.

- The error names the provider, model and signal. The exit code is 1, even with `--allow-partial`. `--format json` carries a `refusal` object and `failure.cause` is `provider_refusal` ([scan reference](/commands/#scan)).
- Refused batches stay pending as `refused by the model provider`. They count as not reviewed: no findings from them does not mean they are clean.
- To re-run refused batches once on another model, pass `--fallback-model <provider>:<model>` or `--rerun-refused` (first `ZERO_LLM_FALLBACK` entry). That provider needs credentials, and receives your context.
- Otherwise choose a model whose policy permits the work and run `--resume`.

Tested for OpenAI and Codex signals only; Bedrock guardrail refusals are recognised from documented text, unchecked.

Provider programs (0 cannot promise access): OpenAI [Trusted Access for Cyber](https://openai.com/index/scaling-trusted-access-for-cyber-defense/); Anthropic [Cyber Verification Program](https://support.claude.com/en/articles/14604842-cyber-verification-program).

## Advanced settings

pi-ai is the only model runtime and serves every route (API keys, Azure with a key or Entra ID, ChatGPT Codex and plan, Bedrock, granted transports, the workbench provider proxy and cyber access programs); the old built-in client is removed. `ZERO_RUNTIME_TRACE=1` prints the runtime, provider and model to stderr. `ZERO_MAX_COMPLETION_TOKENS` (default `8192`, max `131072`); very small values truncate tool calls.

### Attached source reviews

The provider list above describes the shared API runtime. Engine-owned committed-source reviews also need a provider that enforces the request's output ceiling and returns metered usage. That path accepts OpenAI Responses at `https://api.openai.com/v1`, Anthropic Messages at `https://api.anthropic.com`, and Azure Responses with an API key or Entra ID at a Microsoft resource endpoint under `/openai/v1`. A supported explicit `--reasoning` effort is preserved by local and attached pinned reviews. The engine verifies the selected connection before reserving budget and keeps any unresolved reservation until a matching receipt can be recovered.

Attached source reviews also accept OpenAI Chat Completions with `gpt-4o-mini` at `https://api.openai.com/v1` and Azure Chat Completions with `DeepSeek-V4-Pro` at canonical Azure `/openai/v1` endpoints. Azure API-key authentication is supported on those Azure endpoints. For direct Entra authentication with Chat Completions, use `https://<resource>.cognitiveservices.azure.com/openai/v1` and `AZURE_OPENAI_WIRE_API=chat_completions`. In this configuration, Pi requests streamed usage and an interrupted stream without the terminal marker leaves an unresolved receipt. Reopening that receipt does not send another inference request.

Live Azure API-key tests exercised Chat Completions streaming and cancellation. A live Azure Responses review checked the output ceiling, metered batch receipts, and zero additional spend on resume. Entra credential exchange, streaming, cancellation, and receipt recovery have been exercised with simulated providers. Live Entra verification requires a granted Azure identity. Subscription, granted transport, and custom endpoint connections also use Pi for general API inference.

In SmolVM, bounded single and batched source scans can use the host commit when the guest snapshot matches every selected file. The host sends commit IDs and file hashes through the admitted controller. For a diff review it pins the base and head. PR reviews also carry the host-captured patch for added-line and deletion evidence. With `--allow-partial`, the manifest records omitted paths so standalone and batched reports account for the full PR scope. Provider credentials and Git metadata stay on the host. The default scan ledger is kept in private workbench state for the same host workspace, so a fresh VM can resume the scan with the original commit and settings. When an interrupted provider request has no usage receipt, its reservation remains held and resume is blocked to prevent duplicate spend.

## Cyber access programs

OpenAI's Daybreak programs need an explicit request: use the **Daybreak** control beside the model settings (**Automatic** clears it). It requests access and does not grant it. Program-bound calls never fall back to another provider. Do not pass `--api-key` with ChatGPT sign-in.

## Keep model traffic in one region

Pin `ZERO_SELECTED_PROVIDER` and `ZERO_MODEL` as in [Azure OpenAI](#azure-openai) and leave `ZERO_LLM_FALLBACK` unset. Provider variables alone are not enough, because ambient priority and [failover](#failover) can pick other routes. The GitHub API and web search still leave the region.

## Manage connections from a shell

```bash
0security models connect openai --key-env MY_OPENAI_KEY
0security models connect openai --test
0security models set --provider openai gpt-5.4-mini
```

`models connect <provider> --remove --yes` removes a connection, and `0security models list [--provider <id>]` lists the models your connected providers offer. See [models](/commands/#models). Keys never go on the command line.

## Where credentials live

Keys saved in the browser are stored in plaintext at `~/.0/credentials.json` (`0600`, folder `0700`). Keep it out of source control and bug reports. A nonblank environment variable beats the saved key. In CI, pass credentials in the environment.

Billing, model access and rate limits belong to your provider account. A model connection does not authorize a target.
