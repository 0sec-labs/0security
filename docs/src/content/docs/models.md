---
title: Models
description: Connect a model provider, choose models per role and control how 0 routes model calls.
---

## Connect

1. Open `0security` and go to **Settings → Models**.
2. Pick a provider and add a key or sign in.
3. Choose a **Default model**.

In a shell, set your provider’s key and run:

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
0security scan ./your-repo
```

List providers with `0security models connect`. Add `--test` to check a saved connection.

Without a model, `0security scan` exits 2. Leads remain unverified. `--prepass off` hides them.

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
| AI API (aiapi.network) | `AIAPI_NETWORK_API_KEY` ([details](#ai-api-aiapinetwork)) |
| Voight | `VOIGHT_API_KEY` ([details](#voight)) |
| Amazon Bedrock | AWS credential chain, with `ZERO_SELECTED_PROVIDER=bedrock` ([details](#amazon-bedrock)) |

`0security config doctor` reports `configured`, `bad` or `missing`. Test configured keys separately.

:::caution[Credentials for shared environments]
For shared environments, use API keys, [Bedrock](#amazon-bedrock), a [gateway](#enterprise-gateway-bedrock-through-litellm) or [Entra ID](#azure-openai-with-entra-id). Use [ChatGPT Codex](#chatgpt-codex) only for personal work under provider terms.
:::

## Choose a model

Use a model that supports tool calling.

- In the console, select a model below the composer while the conversation is idle.
- In the CLI, `--model <id>` overrides `ZERO_MODEL`.

```bash
env ZERO_SELECTED_PROVIDER=openai ZERO_MODEL=<model-id> \
  0 -p "Review ./authorized-repo"
```

## Custom and local providers

Choose **Settings → Models → Add connection → OpenAI / Custom AI Provider**. Enter the versioned URL, model ID and key.

```bash
export OPENAI_API_KEY="your-provider-key"
export OPENAI_BASE_URL="http://localhost:20128/v1"
export OPENAI_MODEL="your-provider/model-id"
export ZERO_SELECTED_PROVIDER="openai"
0
```

`OPENAI_WIRE_API=responses` switches from `/chat/completions` to Responses. Environment variables override saved settings.

### Ollama

Use `http://localhost:11434/v1`, any key and a tool-capable model. Remote servers receive source context.

### Enterprise gateway: Bedrock through LiteLLM

Run [LiteLLM](https://docs.litellm.ai) in front of Bedrock to keep AWS credentials on the proxy.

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
- `DO_NOT_TRACK=1` disables telemetry, updates and catalog lookups. Gateway prices appear unknown.
- The `web_search` tool is on by default; `ZERO_FEATURE_WEB_SEARCH=0` turns it off.

## ChatGPT Codex

Use **Providers → ChatGPT Codex** or `codex login`. A `ZERO_CHATGPT_*` token overrides `~/.codex/auth.json`. Signed-in sessions override stale `OPENAI_API_KEY` and `AZURE_OPENAI_API_KEY`.

Override the path with `ZERO_CODEX_AUTH_JSON_PATH`. For `--api-key`, select **OpenAI**.

## Provider notes

### Azure OpenAI

```bash
export AZURE_OPENAI_API_KEY="your-azure-key"
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
export AZURE_OPENAI_WIRE_API="responses"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

Endpoint priority is `AZURE_OPENAI_BASE_URL`, `OPENAI_BASE_URL`, then `~/.codex/config.toml`.

### Azure OpenAI with Entra ID

Use the machine or pod identity instead of a key:

```bash
export AZURE_OPENAI_AUTH=entra
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

Leave `AZURE_OPENAI_API_KEY` unset and grant the identity the Cognitive Services OpenAI User role.

On a workstation or CI runner signed in with `az login`, set `AZURE_OPENAI_ENTRA_SOURCE=azure-cli`. 0 calls `az account get-access-token`. Choose the tenant with `AZURE_TENANT_ID`. The signed-in identity needs the same role.

Otherwise, 0 checks these sources in order.

1. Workload identity using `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, and `AZURE_TENANT_ID`. Set `AZURE_AUTHORITY_HOST` for sovereign clouds.
2. A managed identity endpoint using `IDENTITY_ENDPOINT` and `IDENTITY_HEADER`.
3. The Azure VM metadata service.

0 keeps tokens in memory, excludes them from logs and sends them only to Azure over HTTPS.

**Test coverage.** On 2026-12-22, tests used Azure AI Foundry in Sweden Central with `DeepSeek-V4-Pro` and `chat_completions`.

- **API key** — `0security -p` succeeded. `0security scan` reported SQL injection in a small Flask app.
- **Azure CLI** — Azure recognized the user but returned 401 `PermissionDenied`. The user lacked the Cognitive Services OpenAI User role. A complete keyless run remains unverified.
- **Workload and managed identities** — tested only against test token servers.

### Amazon Bedrock

Specify Bedrock and its model explicitly. Tests use a local ConverseStream mock. Live Bedrock models remain untested.

Use `AWS_BEARER_TOKEN_BEDROCK` or the AWS SDK credential chain. 0 stores no AWS secrets.

```bash
export AWS_PROFILE="audit-prod"
export AWS_REGION="eu-central-1"
env ZERO_SELECTED_PROVIDER=bedrock \
  ZERO_MODEL="eu.anthropic.claude-sonnet-5-5" \
  0 -p "Review ./authorized-repo"
```

- Region: `AWS_REGION`, `AWS_DEFAULT_REGION`, the profile, then `us-east-1`.
- Endpoint: `BEDROCK_BASE_URL` for a VPC endpoint or proxy.
- Choose a Converse tool model with `--model`, `ZERO_MODEL` or `ZERO_BEDROCK_MODEL`, in that order.

The default profile is global. Choose `eu.` or `us.` to limit inference to one geography.

**Bedrock egress rules**

The guard allows Bedrock, regional STS and SSO, your endpoint and `ZERO_EGRESS_ALLOW_HOSTS`. `AWS_PROFILE` allows all public `*.amazonaws.com` hosts.

- Metadata and link-local destinations are blocked except credential lookups.
- Blocked requests fail with `egress_blocked`. Set `ZERO_EGRESS_AUDIT=all` to log allowed hosts too.
- `HTTPS_PROXY` bypasses the guard. Bedrock then rejects `ZERO_EGRESS_SCOPE`, `ZERO_EGRESS_SCOPE_FILE` and `ZERO_EGRESS_PROXY=strict`.
- `ZERO_EGRESS_PROXY=off` disables the guard.

**IAM permissions**

Grant both actions on the profile and underlying model. Replace region and account.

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

`models connect` saves settings without AWS secrets.

```bash
0security models connect bedrock --region eu-central-1 --profile audit-prod --model eu.anthropic.claude-sonnet-5-5
0security models connect bedrock --test
```

Use `--region` and `--profile`. Host settings override console values. Offline checks miss instance roles and `~/.aws` files. `--test` sends a billable request.

### Together AI

Set `TOGETHER_API_KEY`. Override `https://api.together.ai/v1` with `TOGETHER_BASE_URL`.

Together IDs look like other providers', so pin the provider or prefix the model:

```bash
0security -p "Review ./authorized-repo" --model together/openai/gpt-oss-120b
```

### GMI Cloud

Set `GMI_API_KEY` and select `--model gmi/<org>/<model>` or `ZERO_SELECTED_PROVIDER=gmi`. Override the endpoint with `GMI_BASE_URL`.

### AI API (aiapi.network)

Create a key at [aiapi.network/keys](https://aiapi.network/keys), set `AIAPI_NETWORK_API_KEY` and select `--model aiapi-network/<model>` or `ZERO_SELECTED_PROVIDER=aiapi-network` with `ZERO_MODEL=deepseek-v4.1-flash`. The default model is `deepseek-v4.1-flash`. Override the endpoint with `AIAPI_NETWORK_BASE_URL`; a bare origin gets `/v1` added.

Costs are estimated with 0's built-in rates for the model name, where it has one, not with AI API's own prices.

### Voight

Create a key at [dashboard.voight.xyz/keys](https://dashboard.voight.xyz/keys), set `VOIGHT_API_KEY` and select `--model voight/<maker>/<model>` or `ZERO_SELECTED_PROVIDER=voight` with `ZERO_MODEL=qwen/qwen4-35b-a3b`. The default model is `qwen/qwen4-35b-a3b`. Override the endpoint with `VOIGHT_BASE_URL`; a bare origin gets `/v1` added.

Costs are estimated with 0's built-in rates for the model name, where it has one, not with Voight's own [prices](https://voight.xyz/models).

### Qwen, OpenRouter, xAI and Kimi

- Qwen: set `QWEN_BASE_URL` for your product and region. Key types are not interchangeable.
- OpenRouter: with it selected, `--model free` maps to `nvidia/nemotron-3-super-120b-a12b:free`.
- xAI and Kimi browser sign-in needs `ZERO_XAI_OAUTH_CLIENT_ID` or `ZERO_KIMI_OAUTH_CLIENT_ID` before the app starts. Otherwise use an API key.

`OPENAI_WIRE_API`, `OPENROUTER_WIRE_API`, `XAI_WIRE_API` and `AZURE_OPENAI_WIRE_API` accept `chat_completions` or `responses`.

## How 0 picks a provider

1. Pin with `--provider`, `ZERO_FORCE_PROVIDER` or `ZERO_SELECTED_PROVIDER`. Also set `ZERO_MODEL`.
2. Otherwise `--model` or `ZERO_MODEL` routes by name, if that provider has a key.
3. Otherwise the first configured key in [ambient priority](#ambient-priority) wins.

Check the provider and model printed by `scan`.

### Routing by model name

Missing credentials trigger [ambient priority](#ambient-priority).

| Model name or prefix | Provider |
| --- | --- |
| `together/` | Together |
| `gmi/` | GMI (prefix removed) |
| `aiapi-network/` | AI API (aiapi.network) (prefix removed) |
| `voight/` | Voight (prefix removed) |
| `openrouter/` | OpenRouter |
| `glm-`, `z-ai/` | Z.ai |
| `qwen` | Qwen |
| `kimi`, `k3` | Kimi |
| `grok`, `xai/`, `x-ai/` | xAI |
| `opencode/`, `muse-spark`, `mimo`, `ling`, `big-pickle`, `nemotron`, `minimax` | OpenCode Zen |
| `gpt-*`, `o1` through `o4` | ChatGPT Codex when signed in, otherwise OpenAI |
| `claude*`, `anthropic/*`, IDs containing `sonnet`, `opus` or `haiku` | Anthropic, otherwise OpenRouter |
| `deepseek-flash`, `deepseek-v4-flash` | DeepSeek |

### Ambient priority

ChatGPT Codex, DeepSeek, OpenRouter, Azure OpenAI, OpenAI, Z.ai, Kimi, Qwen, xAI, OpenCode Zen, Anthropic, Together, GMI, AI API (aiapi.network), Voight.

Unpinned `--api-key` selects OpenRouter (`sk-or-`), Anthropic (`sk-ant-`) or OpenAI-compatible (other). Prefer environment variables to avoid shell history.

## Connection health

**Settings → Diagnostics** caches connected, **Key rejected** (401/403) or **Can't reach** for about five minutes.

## Failover

List comma-separated `<provider>:<model>` backups in `ZERO_LLM_FALLBACK` for exhausted retries or quota.

```bash
env ZERO_LLM_FALLBACK=deepseek:deepseek-flash,azure:gpt-5-deployment \
  0 -p "Review ./authorized-repo"
```

Backups need credentials, receive your context and bill you. Refusals and cyber access programs disable failover.

## When a model refuses security work

Refusals leave batches unreviewed. 0 exits 1 even with `--allow-partial`. It won't retry automatically.

- Check `refusal` and `failure.cause` (`provider_refusal`) with `--format json` ([scan reference](/commands/#scan)).
- Retry once with `--fallback-model <provider>:<model>` or `--rerun-refused` (first `ZERO_LLM_FALLBACK` entry). That provider receives your context.

- Otherwise choose a model whose policy permits the work and run `--resume`.

Refusal detection was tested only with OpenAI and Codex.

See OpenAI [Trusted Access for Cyber](https://openai.com/index/scaling-trusted-access-for-cyber-defense/) and Anthropic [Cyber Verification Program](https://support.claude.com/en/articles/14604842-cyber-verification-program).

## Advanced settings

Set `ZERO_RUNTIME_TRACE=1` for routing logs. `ZERO_MAX_COMPLETION_TOKENS` defaults to 8192 (maximum 131072). Low limits can truncate tools.

## Cyber access programs

Request OpenAI access with **Daybreak**. Clear it with **Automatic**. Approval isn't guaranteed. Omit `--api-key` with ChatGPT sign-in.

## Keep model traffic in one region

Pin `ZERO_SELECTED_PROVIDER` and `ZERO_MODEL` ([Azure OpenAI](#azure-openai)). Unset `ZERO_LLM_FALLBACK` to disable [failover](#failover). GitHub and web search still leave the region.

## Manage connections from a shell

Save, test and select a model.

```bash
0security models connect openai --key-env MY_OPENAI_KEY
```

```bash
0security models connect openai --test
```

```bash
0security models set --provider openai gpt-5.4-mini
```

- List models from your connected providers with `0security models list [--provider <id>]`.
- Remove a connection with `models connect <provider> --remove --yes`.

See the [models CLI reference](/commands/#models).

## Where credentials live

Browser keys are plaintext in `~/.0/credentials.json` (`0600`). Never commit or share it. Environment variables override saved keys. Use them in CI.

Get separate permission to assess targets.
