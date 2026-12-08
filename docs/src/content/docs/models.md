---
title: Models
description: Connect a model provider, choose models per role and control how 0 routes model calls.
---

0 runs on your own model provider. Connect one in the browser or with an environment variable, then pick a model.

## Connect in the browser

1. Run `0security` and open **Settings → Models**.
2. Pick a provider. Paste an API key or follow its sign-in flow.
3. Pick a **Default model**, or keep the one 0 chooses for a new connection.

The model list comes from your connections. It flags a connection that needs attention. Under **Providers**, you can turn off single models of a connection. Public catalogs add price and context data but do not grant access, so a listed model can still be unavailable to your account.

## Connect from a shell

Export a provider key, then run any command:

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
| Amazon Bedrock | AWS credential chain, pinned with `ZERO_SELECTED_PROVIDER=bedrock` ([details](#amazon-bedrock)) |

Check what 0 found:

```bash
0security config doctor
```

It prints the CLI version, runtime and Node.js check, then the status of each API provider: `configured`, `bad` (found but unusable, with the reason) or `missing`. It also lists any `claude`, `codex` and `gemini` CLIs on your `PATH`. A provider marked configured has a key, but 0 does not test it until the first request.

## Which credentials to use

For production and shared use, such as a team, CI or a service, use credentials issued for that purpose:

- A provider API key, such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`.
- Amazon Bedrock through the AWS credential chain ([details](#amazon-bedrock)).
- An OpenAI-compatible gateway such as LiteLLM ([details](#enterprise-gateway-bedrock-through-litellm)).
- Azure OpenAI with Entra ID ([details](#azure-openai-with-entra-id)).

Consumer or per-seat subscription logins are for individual local use only. This includes `codex login` and the other sign-in flows that use a personal or per-seat plan, such as [ChatGPT Codex](#chatgpt-codex). A provider's terms may restrict that use. Do not put such a login on a shared machine, in CI or behind a service. A company subscription does not replace API credentials.

Read the provider's own terms for what your account allows:

- Anthropic: [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) for API keys, [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) for Claude subscriptions.
- OpenAI: [Services Agreement](https://openai.com/policies/services-agreement/) for the API and business plans, [Terms of Use](https://openai.com/policies/row-terms-of-use/) for individual ChatGPT accounts. Accounts in the European Economic Area, Switzerland and the UK have their own terms page, linked from the Terms of Use.
- Amazon Bedrock: [AWS Service Terms](https://aws.amazon.com/service-terms/).
- Azure OpenAI: [Microsoft Product Terms](https://www.microsoft.com/licensing/terms/) and the [Code of Conduct for Microsoft AI Services](https://learn.microsoft.com/en-us/legal/ai-code-of-conduct).

For a gateway, read the terms of the provider behind it. This page does not interpret any of these terms.

## Choose a model

In the browser, the model picker in a thread changes that thread's model while it is idle. **Settings → Models → Default model** sets the default for new threads.

In the CLI, pass `--model <id>` or set `ZERO_MODEL`. `--model` wins. Use an exact model ID your account supports:

```bash
env ZERO_SELECTED_PROVIDER=openai ZERO_MODEL=<model-id> \
  0 -p "Review ./authorized-repo"
```

Choose a model that supports tool calling. Agents need it.

## Custom and local providers

Any OpenAI-compatible Chat Completions server works, local or remote. The model does not need to be in a catalog.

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

Ollama serves an OpenAI-compatible endpoint. Connect it as a custom provider:

```bash
OPENAI_BASE_URL=http://localhost:11434/v1 OPENAI_API_KEY=ollama \
  0 -p "Review ./authorized-repo" --model gemma4:27b
```

Pull a model that supports tool calling first. A remote Ollama server receives your source context.

### Enterprise gateway: Bedrock through LiteLLM

To run models in your own AWS account, put a [LiteLLM](https://docs.litellm.ai) proxy in front of Amazon Bedrock. 0 treats the proxy as a custom OpenAI-compatible provider. The proxy holds the AWS credentials, so 0 never sees them.

A LiteLLM configuration file that exposes one Bedrock model:

```yaml
model_list:
  - model_name: claude-bedrock
    litellm_params:
      model: bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0
      aws_region_name: eu-central-1
general_settings:
  master_key: os.environ/LITELLM_MASTER_KEY
```

Start the proxy with `litellm --config config.yaml`. It uses the AWS credential chain of its host, such as an instance role or `AWS_*` variables. Then point 0 at it:

```bash
export OPENAI_BASE_URL="https://litellm.internal.example/v1"
export OPENAI_API_KEY="your-litellm-key"
export ZERO_SELECTED_PROVIDER="openai"
export ZERO_MODEL="claude-bedrock"
export DO_NOT_TRACK=1
0security -p "Review ./authorized-repo"
```

- Set `ZERO_MODEL` to the proxy's `model_name`, not the Bedrock ID.
- Any other OpenAI-compatible gateway (vLLM, an API management layer, a vendor proxy) uses the same variables.
- The Bedrock model must support tool use. 0 sends standard OpenAI `tools` definitions, and LiteLLM translates them for Bedrock.
- Leave `ZERO_LLM_FALLBACK` unset and do not export other provider keys, so no request can route elsewhere. See [Keep model traffic in one region](#keep-model-traffic-in-one-region).
- To check the route without a scan, run `ZERO_RUNTIME_TRACE=1 0 -p "reply with ok"`. It prints the chosen provider and model on stderr.

With `DO_NOT_TRACK=1`, 0 sends no usage counts, command names or crash reports. It also skips the update check and the public price and model-catalog lookups, so prices for gateway models show as unknown. With it set, model requests go only to `OPENAI_BASE_URL`.

Some traffic stays under your control. The `web_search` tool is off unless you set `ZERO_FEATURE_WEB_SEARCH=1`. Scan targets are contacted because you point 0 at them. GitHub is contacted only when you scan a GitHub repository.

## ChatGPT Codex

In the browser, open **Providers** on the Models page, select **ChatGPT Codex** and follow the device sign-in.

From a shell, run `codex login`. At startup, 0 reads tokens from `~/.codex/auth.json` when no `ZERO_CHATGPT_*` token is set. A signed-in Codex session takes priority over stale `OPENAI_API_KEY` or `AZURE_OPENAI_API_KEY` values in your shell.

| Variable | Use |
| --- | --- |
| `ZERO_CODEX_AUTH_JSON_PATH` | Read a different auth file. |
| `ZERO_CHATGPT_ACCESS_TOKEN`, `ZERO_CHATGPT_OAUTH_REFRESH_TOKEN` | Supply tokens directly. The access token is read first. |
| `ZERO_CHATGPT_ACCOUNT_ID` | Set the account ID. Otherwise it comes from the auth file. |

Codex uses its own auth file, not 0's credential store, and rejects a generic `--api-key`. Choose **OpenAI** for an API-key connection.

## Provider notes

### Azure OpenAI

Supply the key, the endpoint and the deployment ID, and pin the provider:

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

Include `/openai/v1` in a Responses base URL. With an existing Azure CLI sign-in, the model picker lists the deployments of your resource. It never starts a login. With a key alone, enter the deployment ID by hand.

0 probes the endpoint once to learn its region. That is a diagnostic, not a residency guarantee.

### Azure OpenAI with Entra ID

Use the identity of the machine or pod instead of a key. Set `AZURE_OPENAI_AUTH=entra` and leave `AZURE_OPENAI_API_KEY` unset:

```bash
export AZURE_OPENAI_AUTH=entra
export AZURE_OPENAI_BASE_URL="https://your-resource.openai.azure.com/openai/v1"
env ZERO_SELECTED_PROVIDER=azure ZERO_MODEL="your-deployment-id" \
  0 -p "Review ./authorized-repo"
```

0 gets a token for `https://cognitiveservices.azure.com/.default` from the first source that applies:

1. Workload identity: `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID` and `AZURE_TENANT_ID`, which AKS sets for you. `AZURE_AUTHORITY_HOST` selects a sovereign cloud.
2. A managed identity endpoint your host injects (`IDENTITY_ENDPOINT` and `IDENTITY_HEADER`).
3. The instance metadata service of an Azure VM. Set `AZURE_CLIENT_ID` to pick a user-assigned identity.

Set `AZURE_OPENAI_BASE_URL` to your Azure OpenAI endpoint. 0 sends the token only to an `https` Azure endpoint, and never uses `OPENAI_BASE_URL` for it.

Grant the identity the Cognitive Services OpenAI User role on the resource. 0 keeps the token in memory, refreshes it before it expires and sends it as a bearer token. It never writes the token to disk or a log.

The metadata addresses are local to the host and stay allowed. The region probe is skipped because it needs a key.

### Amazon Bedrock

0 calls Bedrock directly with the AWS SDK, with no proxy in between. Authentication uses the standard AWS credential chain: environment keys, `AWS_PROFILE` (including SSO), an ECS task role, a web identity token or an instance role. You can also set `AWS_BEARER_TOKEN_BEDROCK` for a Bedrock API key. 0 stores no AWS secret.

0 never picks Bedrock from ambient AWS variables. Pin it. Name the model with `ZERO_MODEL`, or with `ZERO_BEDROCK_MODEL` when only Bedrock should use it:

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
| Endpoint | `BEDROCK_BASE_URL` for a VPC endpoint or an internal proxy. Otherwise the regional `bedrock-runtime` endpoint. |
| Model | A Bedrock model ID or cross-region inference profile ID your account can invoke. `--model` wins, then `ZERO_MODEL`, then `ZERO_BEDROCK_MODEL`. The default is `global.anthropic.claude-sonnet-4-5-20250929-v1:0`. |

`scan`, `findings fix`, `findings verify` and the other model commands send no model of their own when `ZERO_MODEL`, `--provider` or a pinned provider other than OpenAI is set. The engine picks the model from your settings. Against an engine you reach with `--engine-url` or `--computer`, set `ZERO_MODEL` on that engine or pass `--model`.

0 prices Anthropic Claude and Amazon Nova model IDs at the on-demand rate of the model inside the ID. The model picker shows that rate and the cost limit uses it. Regional inference profiles can cost more, so treat the figure as an estimate. Other Bedrock models show an unknown rate.

The IAM policy needs two kinds of resource when the model ID is an inference profile (the default is one). Allow `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the profile and on the foundation model behind it:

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

Replace the region and account. A `foundation-model/*` entry alone does not cover the profile ARN. This policy has not been run against a real Bedrock endpoint.

The model must support tool use through the Converse API. Prices for Bedrock models show as unknown. In **Connections → AWS identity → Amazon Bedrock**, save a region and a model or inference-profile ID. The model then appears in the picker with an unknown rate. This is an operator-configured choice, not a list of models your account is entitled to invoke. AWS credentials stay on the host; the browser accepts only non-secret region, model and endpoint settings. Saving does not make an AWS request, verify access or establish that credentials have not expired. The connection badge stays **AWS chain · unverified**. Existing host region settings take precedence. CLI users can still pass `--model` or `ZERO_MODEL`. You can use `bedrock:<model>` in [`ZERO_LLM_FALLBACK`](#failover) when AWS credentials are set. To reach Bedrock through a LiteLLM proxy instead, use an [OpenAI-compatible gateway](#custom-and-local-providers).

Bedrock has no API key, so `models connect` never asks for one. It saves non-secret settings and tells you what this host is missing:

```bash
0security models connect bedrock --region eu-central-1 --profile audit-prod --model eu.anthropic.claude-sonnet-4-5-20250929-v1:0
0security models connect bedrock --test
```

- `--region` is validated offline (for example `eu-central-1`). `--profile` takes a profile name, never a key. `amazon-bedrock` and `aws-bedrock` work as aliases. `--key-env` and `--stdin` are refused.
- `connect` lists which credential sources it sees in the environment (names only, never values), the region, the model, and whether `ZERO_SELECTED_PROVIDER=bedrock` is set. It does not contact AWS. An EC2 instance role or `~/.aws` files cannot be detected offline.
- `--test` sends one real minimal request with the model you would scan with. It can cost a fraction of a cent. Exit 0 means AWS answered it. On failure it names the step (no credentials, credentials rejected, not allowed to invoke the model, expired session, model ID not accepted in the region, or AWS not reachable) and says when no credential check happened because AWS could not be reached.

### Together AI

Connect **Together AI** or export `TOGETHER_API_KEY`. The default endpoint is `https://api.together.ai/v1`. Set `TOGETHER_BASE_URL` to change it.

Together model IDs look like other providers' IDs (`Qwen/...`, `deepseek-ai/...`), so 0 never routes to Together by model name. Select it explicitly:

```bash
env ZERO_SELECTED_PROVIDER=together ZERO_MODEL=openai/gpt-oss-120b \
  0 -p "Review ./authorized-repo"
# or, with no provider pin:
0security -p "Review ./authorized-repo" --model together/openai/gpt-oss-120b
```

0 removes the `together/` prefix before the request. The default model is `openai/gpt-oss-120b`. The picker lists chat models with published prices. Set `TOGETHER_MODEL_LIST=all` to list every chat model your key can see. Unlisted IDs, including dedicated endpoints, still work with `--model`.

### Alibaba Qwen

Set `QWEN_API_KEY` and `QWEN_BASE_URL` for the product and region shown in your account. QwenCloud, Model Studio, Coding Plan and Token Plan keys are not interchangeable, and 0 does not infer the region. Qwen OAuth is discontinued upstream.

### OpenRouter, xAI and Kimi sign-in

- OpenRouter: browser sign-in creates an API key for you. When OpenRouter is the selected provider, `--model free` maps to `nvidia/nemotron-3-super-120b-a12b:free`.
- xAI and Kimi: browser sign-in needs a client registered for 0. Set `ZERO_XAI_OAUTH_CLIENT_ID` or `ZERO_KIMI_OAUTH_CLIENT_ID` before the app starts, or use an API key.

OpenAI, OpenRouter, xAI and Azure accept `OPENAI_WIRE_API`, `OPENROUTER_WIRE_API`, `XAI_WIRE_API` and `AZURE_OPENAI_WIRE_API`, set to `chat_completions` or `responses`.

## How 0 picks a provider

With several keys set, 0 resolves the provider in this order:

1. A pin. `--provider`, `ZERO_FORCE_PROVIDER` or `ZERO_SELECTED_PROVIDER` selects the provider outright, and it always wins over the other keys you have set. Set `ZERO_MODEL` with it (for `openai`, `OPENAI_MODEL` also works). Without a model the run stops with `ZERO_SELECTED_PROVIDER=<provider> requires an explicit model. Set ZERO_MODEL, for example ZERO_MODEL=...`.
2. The model name. `--model` or `ZERO_MODEL` routes by prefix when that provider has a key.
3. Ambient priority. Otherwise the first configured key in the [priority list](#ambient-priority) wins. A `DEEPSEEK_API_KEY` therefore beats an `OPENAI_API_KEY` when both are set and nothing is pinned.

Every `scan` prints a line near its start that names what the shell running it resolves (a console that was already running keeps its own settings, and the line says so), for example `model provider: deepseek, model deepseek-flash (no explicit selection; first key in the precedence order (also set but not used: OPENAI_API_KEY). Set ZERO_SELECTED_PROVIDER to choose); resolved from this shell, a console that was already running uses its own settings`. Read it before a long run. To check the connection first, run `0security -p "Reply with the single word ready"`.

### Pin a provider

`ZERO_SELECTED_PROVIDER` accepts `openrouter`, `anthropic`, `openai`, `azure`, `deepseek`, `chatgpt-codex`, `z-ai`, `kimi`, `qwen`, `xai`, `opencode`, `together` and `bedrock`.

```bash
env ZERO_SELECTED_PROVIDER=deepseek ZERO_MODEL=deepseek-flash \
  0 -p "Review https://example.com"
```

Pin a provider when you need a predictable bill, especially with Azure deployment names.

### Routing by model name

| Model ID | Provider |
| --- | --- |
| `together/<org>/<model>` | Together AI (prefix removed) |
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

An explicit `--api-key` without a pin picks by shape. `sk-or-` selects OpenRouter, `sk-ant-` selects Anthropic, and anything else selects OpenAI-compatible access. Prefer environment variables, because command-line secrets end up in shell history and process lists.

## Connection health

A connection shows **Connected** (green) only after the provider accepts its key. 0 checks each connection with a short request when you open **Connections** or **Models** and when you start a thread. It reuses the answer for about five minutes.

| Badge | Meaning |
| --- | --- |
| **Connected** | The provider accepted the key. |
| **Key rejected** | The provider answered 401 or 403. The row tells you which variable to set, or to update the saved key. |
| **Can't reach** | The provider did not answer in time. Check your network or the API endpoint. |
| **Connected** (grey) | A key is present, but the provider has no cheap check (for example Azure OpenAI), so 0 has not verified it. |

0 never picks a rejected or unreachable provider as the default for new threads. If a message fails with a rejected key, the thread names the provider and model. It offers **Switch to** a model on a working connection, which resends your message, or **Manage connection**. **Settings → Diagnostics** shows the same states.

## Failover

`ZERO_LLM_FALLBACK` lists backup routes for when the primary runs out of retries or hits a plan quota:

```bash
env ZERO_LLM_FALLBACK=deepseek:deepseek-flash,azure:gpt-5-deployment \
  0 -p "Review ./authorized-repo"
```

Each entry is `<provider>:<model>`. Entries are comma-separated and tried in order. 0 skips entries without credentials, or for Azure without an endpoint. Failover changes who receives your context and who bills you. A cyber access program request disables failover. A provider refusal never triggers failover; see [When a model refuses security work](#when-a-model-refuses-security-work).

## When a model refuses security work

Some providers restrict security tooling by model. A provider policy or safety block can stop a scan before the model reads any code. For example, a Codex route answers `cyber_policy`, and the OpenAI API answers that the request was flagged for possible cybersecurity risk. Bedrock guardrails, Azure content filters and an Anthropic `refusal` stop are recognised the same way. A refusal is different from a rate limit, a quota or a bad key: sending the same request again is refused again.

0 reports it as a refusal and not as an empty result:

- The error names the provider, the model and the signal, then repeats what the provider said.
- 0 does not retry it. 0 also does not move to another model on its own, not even one listed in `ZERO_LLM_FALLBACK`, because a different model would run your scan without you knowing. You can opt in for a batched scan (next point).
- To re-run refused batches on another model, pass `--fallback-model <provider>:<model>` (split at the first colon, so `bedrock:anthropic.claude-3:0` works), or `--rerun-refused` to use the first entry of `ZERO_LLM_FALLBACK`. Only the refused batches run again, once, within the budget and time limit still left. The provider must have credentials configured; otherwise the scan stops before it starts. Credentials go only to the provider you name. A batch the fallback refuses too stays pending as refused, and the coverage statement and `coverage.refusedRerun` say how many units the fallback reviewed and how many are still refused. An interrupted scan does not start the re-run. Without either flag nothing is re-run.
- In a batched scan, the batches the provider refused stay pending with the reason `refused by the model provider`. The coverage statement lists them as not reviewed and says that no findings from them means they did not run, not that the code is clean. The JSON `failure.cause` is `provider_refusal` and `coverage.refusedBatches` counts them.
- The exit code is 1, with or without `--allow-partial`, so a CI job cannot take a refused scan for a clean one. `findings verify` and `findings fix` show the same message. A single-thread scan says the same on stderr and in the text report, and `--format json` carries a `refusal` object (`provider`, `model`, `signal`) next to `failure.cause`; see [the scan reference](/commands/#scan).
- An evaluation sheet written for a refused scan has the status `refused`, never zero findings read as a clean result.
- In the console, a thread turn the provider refused shows a notice with the provider, the model and this advice, and no Retry button.

This is tested for the OpenAI and Codex signals above in the scan and the console. Claude on Bedrock is not tested: the guardrail signal is recognised from its documented text, but no refusal from a Bedrock-hosted Claude model has been checked.

To continue, choose another model or provider whose policy permits the work, then run the scan again. `--resume` continues the same scan with the model you now select. 0 cannot promise that any provider will allow a given scan; check the provider's own terms and access programs.

These are the providers' own pages on access for security work. 0 does not run these programs and cannot promise that a provider will allow anything:

- OpenAI: [Trusted access for the next era of cyber defense](https://openai.com/index/scaling-trusted-access-for-cyber-defense/) describes OpenAI's Trusted Access for Cyber program.
- Anthropic: [Cyber Verification Program](https://support.claude.com/en/articles/14604842-cyber-verification-program) in the Claude Help Center describes Anthropic's program for cybersecurity work, and the [Cyber Use Case form](https://claude.com/form/cyber-use-case) is its adjustment request form. Claude on Bedrock behaviour stays untested, as above.
- Google Cloud, Azure and AWS: no program page for security-research access could be verified. Ask your provider about their security-research access.

## Advanced settings

| Variable | Default | Effect |
| --- | --- | --- |
| `ZERO_RUNTIME` | `auto` | Provider client. `auto` picks the right client per route, `legacy` always uses the built-in client, and `pi-ai` forces the pi-ai client and fails on routes it cannot serve. |
| `ZERO_RUNTIME_TRACE` | unset | `1` prints the chosen client, provider and model to stderr. |
| `ZERO_MAX_COMPLETION_TOKENS` | `8192` | Completion tokens requested per call. Positive integer, clamped to `131072`. Very small values truncate tool calls. |

If a provider misbehaves under `auto`, set `ZERO_RUNTIME=legacy` and report it. Bedrock ignores `legacy`.

## Cyber access programs

OpenAI's Daybreak programs need an explicit request. A model name alone does not select one. In the browser, use the **Daybreak** control beside the model settings. **Automatic** clears the request.

The control requests access. It does not grant it. Reports keep the requested program separate from what the provider confirmed. Program-bound calls never fall back to another provider. Do not pass `--api-key` with ChatGPT sign-in.

## Keep model traffic in one region

Pin the provider and its endpoint with `ZERO_SELECTED_PROVIDER` and `ZERO_MODEL`, as in the [Azure OpenAI](#azure-openai) example. Leave `ZERO_LLM_FALLBACK` unset.

Setting a provider's variables alone does not send all traffic there, because ambient priority and [failover](#failover) can pick other routes. The GitHub API and web search still leave the region.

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
