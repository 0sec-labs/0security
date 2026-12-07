---
title: Models
description: Connect a model provider, choose models per role and control how 0 routes model calls.
---

Connect a model provider in the browser or with an environment variable, then pick a model.

## Connect in the browser

1. Run `0security` and open **Settings → Models**.
2. Pick a provider. Paste an API key or follow its sign-in flow.
3. Pick a **Default model**, or keep the one 0 chooses.

Under **Providers** you can turn off single models. Catalog prices do not grant access, so a listed model may be unavailable to your account.

## Connect from a shell

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
0security -p "Review ./your-repo for injection bugs"
```

| Provider | Environment |
| --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| ChatGPT Codex | `codex login`, or `ZERO_CHATGPT_ACCESS_TOKEN` / `ZERO_CHATGPT_OAUTH_REFRESH_TOKEN` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Azure OpenAI | `AZURE_OPENAI_API_KEY`, plus endpoint and deployment ([details](#azure-openai)) |
| DeepSeek | `DEEPSEEK_API_KEY` |
| Z.ai GLM | `Z_AI_API_KEY` |
| Moonshot Kimi | `KIMI_API_KEY` |
| Alibaba Qwen | `QWEN_API_KEY` and `QWEN_BASE_URL` |
| xAI Grok | `XAI_API_KEY` |
| OpenCode Zen | `OPENCODE_API_KEY` (`OPENCODE_BASE_URL` to change the endpoint) |
| Together AI | `TOGETHER_API_KEY` ([details](#together-ai)) |
| GMI Cloud | `GMI_API_KEY` ([details](#gmi-cloud)) |
| Amazon Bedrock | AWS credential chain, pinned with `ZERO_SELECTED_PROVIDER=bedrock` ([details](#amazon-bedrock)) |

Check what 0 found:

```bash
0security config doctor
```

It prints the CLI version and runtime check, then each API provider as `configured`, `bad` (found but unusable, with the reason) or `missing`, and any `claude`, `codex` and `gemini` CLIs on your `PATH`. `configured` means a key exists. 0 does not test it until the first request.

## Which credentials to use

For production and shared use (a team, CI, a service), use credentials issued for that purpose: a provider API key, [Amazon Bedrock](#amazon-bedrock), an [OpenAI-compatible gateway](#enterprise-gateway-bedrock-through-litellm) such as LiteLLM, or [Azure OpenAI with Entra ID](#azure-openai-with-entra-id).

Consumer or per-seat subscription logins, including `codex login` and [ChatGPT Codex](#chatgpt-codex), are for individual local use only. A provider's terms may restrict other use. Do not put such a login on a shared machine, in CI or behind a service.

This page does not interpret provider terms. For a gateway, read the terms of the provider behind it:

- Anthropic: [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) (API keys), [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (Claude subscriptions).
- OpenAI: [Services Agreement](https://openai.com/policies/services-agreement/) (API, business plans), [Terms of Use](https://openai.com/policies/row-terms-of-use/) (individual ChatGPT accounts; EEA, Swiss and UK accounts have their own page, linked there).
- Amazon Bedrock: [AWS Service Terms](https://aws.amazon.com/service-terms/).
- Azure OpenAI: [Microsoft Product Terms](https://www.microsoft.com/licensing/terms/), [Code of Conduct for Microsoft AI Services](https://learn.microsoft.com/en-us/legal/ai-code-of-conduct).

## Choose a model

In the browser, the model picker in a thread changes that thread's model while it is idle. **Settings → Models → Default model** sets the default for new threads.

In the CLI, pass `--model <id>` or set `ZERO_MODEL` (`--model` wins). Use an exact ID your account supports, and a model with tool calling, which agents need.

```bash
env ZERO_SELECTED_PROVIDER=openai ZERO_MODEL=<model-id> \
  0 -p "Review ./authorized-repo"
```

## Custom and local providers

Any OpenAI-compatible Chat Completions server works, local or remote.

In the browser, open **Providers** on the Models page and choose **OpenAI / Custom AI Provider**. Enter the base URL with its version path (for example `http://localhost:20128/v1`), the **Custom model ID** and the API key. HTTP and HTTPS both work.

In a shell:

```bash
export OPENAI_API_KEY="your-provider-key"
export OPENAI_BASE_URL="http://localhost:20128/v1"
export OPENAI_MODEL="your-provider/model-id"
export ZERO_SELECTED_PROVIDER="openai"
0
```

0 appends `/chat/completions` to the base URL. Set `OPENAI_WIRE_API=responses` for servers that need the Responses API. Exported values override saved connection settings. An explicit model choice overrides `OPENAI_MODEL`.

For OpenCode Go, use its published base URL, such as `https://opencode.ai/inference/go/openai/v1`.

### Ollama

```bash
OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_API_KEY=ollama \
  0 -p "Review ./authorized-repo" --model gemma4:27b
```

Use a model with tool calling. A remote Ollama server receives your source context.

### Enterprise gateway: Bedrock through LiteLLM

To run models in your own AWS account, put a [LiteLLM](https://docs.litellm.ai) proxy in front of Amazon Bedrock. 0 treats it as a custom OpenAI-compatible provider, and the proxy holds the AWS credentials, so 0 never sees them.

```yaml
model_list:
  - model_name: claude-bedrock
    litellm_params:
      model: bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0
      aws_region_name: eu-central-1
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Start it with `litellm --config config.yaml`. It uses the AWS credential chain of its host (instance role or `AWS_*` variables). Then point 0 at it:

```bash
export OPENAI_BASE_URL="https://litellm.internal.example/v1"
export OPENAI_API_KEY="your-litellm-key"
export ZERO_SELECTED_PROVIDER="openai"
export ZERO_MODEL="claude-bedrock"
export DO_NOT_TRACK=1
0security -p "Review ./authorized-repo"
```

- Set `ZERO_MODEL` to the proxy's `model_name`, not the Bedrock ID.
- Other OpenAI-compatible gateways (vLLM, an API management layer, a vendor proxy) use the same variables.
- The Bedrock model must support tool use. 0 sends standard OpenAI `tools` definitions and LiteLLM translates them.
- Leave `ZERO_LLM_FALLBACK` unset and do not export other provider keys, so no request can route elsewhere. See [Keep model traffic in one region](#keep-model-traffic-in-one-region).
- To check the route without a scan, run `ZERO_RUNTIME_TRACE=1 0 -p "reply with ok"`. It prints the provider and model on stderr.

`DO_NOT_TRACK=1` stops usage counts, command names, crash reports, the update check and the public price and model-catalog lookups, so gateway model prices show as unknown. Model requests then go only to `OPENAI_BASE_URL`.

The `web_search` tool is on by default; set `ZERO_FEATURE_WEB_SEARCH=0` to turn it off. Scan targets are contacted because you point 0 at them. GitHub is contacted only when you scan a GitHub repository.

## ChatGPT Codex

In the browser, open **Providers** on the Models page, select **ChatGPT Codex** and follow the device sign-in. From a shell, run `codex login`. 0 reads tokens from `~/.codex/auth.json` when no `ZERO_CHATGPT_*` token is set. A signed-in Codex session beats stale `OPENAI_API_KEY` or `AZURE_OPENAI_API_KEY` values.

| Variable | Use |
| --- | --- |
| `ZERO_CODEX_AUTH_JSON_PATH` | Read a different auth file. |
| `ZERO_CHATGPT_ACCESS_TOKEN`, `ZERO_CHATGPT_OAUTH_REFRESH_TOKEN` | Supply tokens directly. The access token is read first. |
| `ZERO_CHATGPT_ACCOUNT_ID` | Set the account ID. Otherwise it comes from the auth file. |

Codex uses its own auth file, not 0's credential store, and rejects `--api-key`. Choose **OpenAI** for an API key.

## Provider notes

### Azure OpenAI

```bash
export AZURE_OPENAI_API_KEY="your-azure-key"
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
export AZURE_OPENAI_WIRE_API="responses"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

| Setting | Resolution |
| --- | --- |
| Endpoint | `AZURE_OPENAI_BASE_URL`, then `OPENAI_BASE_URL`, then the Azure section of `~/.codex/config.toml` |
| Model | `--model`, then `ZERO_MODEL`. Without a pin, `AZURE_OPENAI_MODEL` or an Azure-backed Codex config model also works. |
| Wire | `AZURE_OPENAI_WIRE_API`: `chat_completions` (default) or `responses` |

Include `/openai/v1` in a Responses base URL. With an Azure CLI sign-in, the picker lists your deployments (it never starts a login). With a key alone, enter the deployment ID by hand. The one-time region probe is a diagnostic, not a residency guarantee.

### Azure OpenAI with Entra ID

Use the machine or pod identity instead of a key. Set `AZURE_OPENAI_AUTH=entra`, leave `AZURE_OPENAI_API_KEY` unset, and set `AZURE_OPENAI_BASE_URL`:

```bash
export AZURE_OPENAI_AUTH=entra
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

The token (scope `https://cognitiveservices.azure.com/.default`) comes from the first source that applies:

1. Workload identity: `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID` and `AZURE_TENANT_ID` (AKS sets them). `AZURE_AUTHORITY_HOST` selects a sovereign cloud.
2. A managed identity endpoint your host injects (`IDENTITY_ENDPOINT` and `IDENTITY_HEADER`).
3. The instance metadata service of an Azure VM. Set `AZURE_CLIENT_ID` to pick a user-assigned identity.

Grant the identity the Cognitive Services OpenAI User role on the resource. 0 sends the token as a bearer token only to an `https` Azure endpoint and never uses `OPENAI_BASE_URL` for it. It keeps the token in memory, refreshes it before expiry and never writes it to disk or a log. The metadata addresses are local to the host and stay allowed. The region probe is skipped because it needs a key.

### Amazon Bedrock

0 calls Bedrock directly through the AWS SDK credential chain (environment keys, `AWS_PROFILE` including SSO, ECS task role, web identity, instance role) or `AWS_BEARER_TOKEN_BEDROCK`. 0 stores no AWS secret.

0 never picks Bedrock from ambient AWS variables. Pin it and name the model with `ZERO_MODEL` (or `ZERO_BEDROCK_MODEL` for Bedrock only):

```bash
export AWS_PROFILE="audit-prod"
export AWS_REGION="eu-central-1"
env ZERO_SELECTED_PROVIDER=bedrock \
  ZERO_MODEL="eu.anthropic.claude-sonnet-4-5-20250929-v1:0" \
  0 -p "Review ./authorized-repo"
```

| Setting | Resolution |
| --- | --- |
| Credentials | The AWS SDK chain. `AWS_BEARER_TOKEN_BEDROCK` wins when set. |
| Region | `AWS_REGION`, then `AWS_DEFAULT_REGION`, then the profile's region, then `us-east-1`. |
| Endpoint | `BEDROCK_BASE_URL` for a VPC endpoint or internal proxy. Otherwise the regional `bedrock-runtime` endpoint. |
| Model | A model ID or cross-region inference profile ID your account can invoke. `--model`, then `ZERO_MODEL`, then `ZERO_BEDROCK_MODEL`. Default `global.anthropic.claude-sonnet-4-5-20250929-v1:0`. |

`scan`, `findings fix`, `findings verify` and the other model commands send no model of their own when `ZERO_MODEL`, `--provider` or a pinned non-OpenAI provider is set. The engine picks the model from your settings. Against an engine reached with `--engine-url` or `--computer`, set `ZERO_MODEL` on that engine or pass `--model`.

Anthropic Claude and Amazon Nova IDs are priced at the on-demand rate of the model inside the ID (an estimate: regional profiles can cost more). Other Bedrock models show an unknown rate.

When the model ID is an inference profile (the default is one), allow `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the profile and on the foundation model behind it. A `foundation-model/*` entry alone does not cover the profile ARN. Replace the region and account:

```json
{
  "Effect": "Allow",
  "Action": ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
  "Resource": [
    "arn:aws:bedrock:eu-central-1:111122223333:inference-profile/global.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-4-5-20250929-v1:0"
  ]
}
```

This policy has not been run against a real Bedrock endpoint. The model must support tool use through the Converse API.

In **Connections → AWS identity → Amazon Bedrock**, save a region and a model or inference-profile ID. The browser accepts only these non-secret settings and AWS credentials stay on the host. Saving makes no AWS request and verifies nothing, so the badge stays **AWS chain · unverified**. The saved model is an operator choice, not a list of models your account may invoke. Host region settings take precedence. CLI users can still pass `--model` or `ZERO_MODEL`. `bedrock:<model>` works in [`ZERO_LLM_FALLBACK`](#failover) when AWS credentials are set. For LiteLLM, see [OpenAI-compatible gateway](#custom-and-local-providers).

### Together AI

Connect **Together AI** or export `TOGETHER_API_KEY`. Endpoint `https://api.together.ai/v1` (`TOGETHER_BASE_URL` changes it). Default model `openai/gpt-oss-120b`.

Together and GMI IDs look like other providers' (`Qwen/...`, `deepseek-ai/...`), so 0 never routes to them by model name. Pin the provider, or prefix the model (0 removes the prefix before the request):

```bash
0security -p "Review ./authorized-repo" --model together/openai/gpt-oss-120b
```

The picker lists chat models with published prices. `TOGETHER_MODEL_LIST=all` lists every chat model your key can see. Unlisted IDs, including dedicated endpoints, still work with `--model`.

### GMI Cloud

Connect **GMI Cloud** or export `GMI_API_KEY`. Endpoint `https://api.gmi-serving.com/v1` (`GMI_BASE_URL` changes it). Default model `deepseek-ai/DeepSeek-V4-Flash`. Select it with `--model gmi/<org>/<model>` or `ZERO_SELECTED_PROVIDER=gmi`. Unlisted IDs work with `--model`. Prices come from the [models.dev](https://models.dev/api.json) `gmicloud` catalog when sync runs.

### Alibaba Qwen

Set `QWEN_API_KEY` and `QWEN_BASE_URL` for the product and region in your account. QwenCloud, Model Studio, Coding Plan and Token Plan keys are not interchangeable, and 0 does not infer the region. Qwen OAuth is discontinued upstream.

### OpenRouter, xAI and Kimi sign-in

- OpenRouter: browser sign-in creates an API key. With OpenRouter selected, `--model free` maps to `nvidia/nemotron-3-super-120b-a12b:free`.
- xAI and Kimi: browser sign-in needs a client registered for 0. Set `ZERO_XAI_OAUTH_CLIENT_ID` or `ZERO_KIMI_OAUTH_CLIENT_ID` before the app starts, or use an API key.

OpenAI, OpenRouter, xAI and Azure accept `OPENAI_WIRE_API`, `OPENROUTER_WIRE_API`, `XAI_WIRE_API` and `AZURE_OPENAI_WIRE_API`, set to `chat_completions` or `responses`.

## How 0 picks a provider

With several keys set, 0 resolves the provider in this order:

1. A pin. `--provider`, `ZERO_FORCE_PROVIDER` or `ZERO_SELECTED_PROVIDER` selects the provider and always wins. Set `ZERO_MODEL` with it (for `openai`, `OPENAI_MODEL` also works). Without a model the run stops with `ZERO_SELECTED_PROVIDER=<provider> requires an explicit model. Set ZERO_MODEL, for example ZERO_MODEL=...`.
2. The model name. `--model` or `ZERO_MODEL` routes by prefix when that provider has a key.
3. Ambient priority. Otherwise the first configured key in the [priority list](#ambient-priority) wins, so `DEEPSEEK_API_KEY` beats `OPENAI_API_KEY` when nothing is pinned.

Every `scan` starts by printing the provider and model this shell resolves, and any keys set but not used. A console already running keeps its own settings. Check a connection with `0security -p "Reply with the single word ready"`.

### Pin a provider

`ZERO_SELECTED_PROVIDER` accepts `openrouter`, `anthropic`, `openai`, `azure`, `deepseek`, `chatgpt-codex`, `z-ai`, `kimi`, `qwen`, `xai`, `opencode`, `together`, `gmi` and `bedrock`.

```bash
env ZERO_SELECTED_PROVIDER=deepseek ZERO_MODEL=deepseek-flash \
  0 -p "Review https://example.com"
```

Pin a provider for a predictable bill, especially with Azure deployment names.

### Routing by model name

| Model ID | Provider |
| --- | --- |
| `together/<org>/<model>` | Together AI (prefix removed) |
| `gmi/<org>/<model>` | GMI Cloud (prefix removed) |
| `openrouter/*` | OpenRouter |
| `glm-*`, `z-ai/*`, IDs containing `glm` | Z.ai GLM |
| `qwen*` | Alibaba Qwen |
| `k3*`, `kimi*` | Moonshot Kimi |
| `grok*`, `xai/*`, `x-ai/*` | xAI Grok |
| `opencode/*`, `muse-spark*`, `mimo*`, `ling*`, `big-pickle`, `nemotron*`, `minimax*` | OpenCode Zen |
| `gpt-*`, `o1` to `o4` | ChatGPT Codex when signed in, else OpenAI |
| `claude*`, `anthropic/*`, IDs containing `sonnet`, `opus` or `haiku` | Anthropic, else OpenRouter |
| Exact `deepseek-flash`, `deepseek-v4-flash` | DeepSeek |
| Known Azure Foundry deployment IDs | Azure |

A match without that provider's key falls through to ambient priority. These rules route. They do not check availability.

### Ambient priority

1. ChatGPT Codex (`ZERO_CHATGPT_*` tokens or `~/.codex/auth.json`)
2. DeepSeek
3. OpenRouter
4. Azure OpenAI
5. OpenAI
6. Z.ai GLM
7. Moonshot Kimi
8. Alibaba Qwen
9. xAI Grok
10. OpenCode Zen
11. Anthropic
12. Together AI
13. GMI Cloud

An explicit `--api-key` without a pin picks by shape: `sk-or-` is OpenRouter, `sk-ant-` is Anthropic, anything else is OpenAI-compatible. Prefer environment variables, because command-line secrets end up in shell history and process lists.

## Connection health

**Connected** (green) means the provider accepted the key. 0 checks when you open **Connections** or **Models** and when you start a thread, and reuses the answer for about five minutes.

| Badge | Meaning |
| --- | --- |
| **Key rejected** | The provider answered 401 or 403. Set the named variable or update the saved key. |
| **Can't reach** | No answer in time. Check your network or endpoint. |
| **Connected** (grey) | A key is present, but the provider has no cheap check (for example Azure OpenAI), so it is unverified. |

0 never picks a rejected or unreachable provider as the default. A failed message offers **Switch to** a working model (which resends it) or **Manage connection**. **Settings → Diagnostics** shows the same states.

## Failover

`ZERO_LLM_FALLBACK` lists backup routes for when the primary runs out of retries or hits a plan quota:

```bash
env ZERO_LLM_FALLBACK=deepseek:deepseek-flash,azure:gpt-5-deployment \
  0 -p "Review ./authorized-repo"
```

Entries are `<provider>:<model>`, comma-separated, tried in order. 0 skips entries without credentials, or for Azure without an endpoint. Failover changes who receives your context and who bills you. A cyber access program request disables failover. A provider refusal never triggers failover; see [When a model refuses security work](#when-a-model-refuses-security-work).

## When a model refuses security work

Providers may block security tooling by model (a Codex `cyber_policy` answer, an OpenAI "flagged for possible cybersecurity risk" error, Bedrock guardrails, Azure content filters, an Anthropic `refusal` stop). A resend is refused again. 0 reports a refusal, not an empty result:

- The error names the provider, model and signal. 0 does not retry and does not switch models on its own, not even to `ZERO_LLM_FALLBACK`, because a different model would run your scan without you knowing.
- To opt in for a batched scan, pass `--fallback-model <provider>:<model>` (split at the first colon) or `--rerun-refused` (first entry of `ZERO_LLM_FALLBACK`). Only refused batches run again, once, within the remaining budget and time. That provider needs credentials, or the scan stops before it starts. Credentials go only to the provider you name. A batch the fallback also refuses stays refused. The coverage statement and `coverage.refusedRerun` count both. Without either flag nothing is re-run. An interrupted scan does not start the re-run.
- Refused batches stay pending with the reason `refused by the model provider`. The coverage statement lists them as not reviewed: no findings from them does not mean the code is clean. JSON `failure.cause` is `provider_refusal` and `coverage.refusedBatches` counts them.
- The exit code is 1, with or without `--allow-partial`. `findings verify` and `findings fix` show the same message. `--format json` carries a `refusal` object (`provider`, `model`, `signal`); see [the scan reference](/commands/#scan).
- An evaluation sheet for a refused scan has the status `refused`. In the console, a refused turn shows a notice and no Retry button.

Tested for the OpenAI and Codex signals. The Bedrock guardrail signal is recognised from its documented text, but no refusal from a Bedrock-hosted Claude model has been checked.

To continue, choose another model or provider whose policy permits the work, then run again. `--resume` continues the same scan with the model you now select.

Providers' own pages on security-work access (0 does not run these programs and cannot promise access):

- OpenAI: [Trusted Access for Cyber](https://openai.com/index/scaling-trusted-access-for-cyber-defense/).
- Anthropic: [Cyber Verification Program](https://support.claude.com/en/articles/14604842-cyber-verification-program) and the [Cyber Use Case form](https://claude.com/form/cyber-use-case).
- Google Cloud, Azure, AWS: no program page could be verified. Ask your provider.

## Advanced settings

| Variable | Default | Effect |
| --- | --- | --- |
| `ZERO_RUNTIME` | `auto` | Provider client. `auto` picks the right client per route, `legacy` always uses the built-in client, and `pi-ai` uses the pi-ai client wherever it can serve the route. |
| `ZERO_RUNTIME_TRACE` | unset | `1` prints the chosen client, provider and model to stderr. |
| `ZERO_MAX_COMPLETION_TOKENS` | `8192` | Completion tokens requested per call. Positive integer, clamped to `131072`. Very small values truncate tool calls. |

If a provider misbehaves under `auto`, set `ZERO_RUNTIME=legacy` and report it. Bedrock ignores `legacy`.

## Cyber access programs

OpenAI's Daybreak programs need an explicit request. A model name alone does not select one. In the browser, use the **Daybreak** control beside the model settings. **Automatic** clears the request.

The control requests access and does not grant it. Reports keep the requested program separate from what the provider confirmed. Program-bound calls never fall back to another provider. Do not pass `--api-key` with ChatGPT sign-in.

## Keep model traffic in one region

Pin the provider and its endpoint with `ZERO_SELECTED_PROVIDER` and `ZERO_MODEL`, as in the [Azure OpenAI](#azure-openai) example. Leave `ZERO_LLM_FALLBACK` unset. Provider variables alone do not send all traffic there, because ambient priority and [failover](#failover) can pick other routes. The GitHub API and web search still leave the region.

## Manage connections from a shell

These commands do what **Settings → Connections** and **Models** do. Keys come from an environment variable or stdin, never from an argument.

```bash
0security models connect openai --key-env MY_OPENAI_KEY
0security models connect openai --test
0security models list --provider openai
0security models set --provider openai gpt-5.4-mini
0security models connect openai --remove --yes
```

## Where credentials live

Keys saved under **Providers** on the Models page are stored in plaintext at `~/.0/credentials.json`, with `0600` file and `0700` folder permissions. Keep that file out of source control and bug reports.

A nonblank environment variable wins over the saved key for that provider. Connections marks such a row **From environment** and the saved key **Not in use**. In CI and other automation, pass credentials in the environment.

## Limits

- Billing, model access and rate limits belong to your provider account.
- Shown prices are estimates. Unknown prices are unknown, not zero.
- A model connection does not authorize a target.
