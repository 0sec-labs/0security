---
title: Red-team providers
description: Configure chat model providers with environment variables and keep secrets out of redteam.yaml.
---

Set `provider` on a `kind: chat` target. Keep model names and keys in environment variables.

```bash
0security redteam list providers
0security redteam list providers --format json
```

Listing providers works offline.

## Rules

- Use a listed ID. `endpointEnv` overrides its URL.
- `modelEnv` defaults to `<ID>_MODEL`. `apiKeyEnv` overrides the listed key variable.

- Use HTTPS. HTTP is limited to `localhost`, `127.0.0.1` and `[::1]`. Local servers default to `http://localhost`. Credentials, queries, fragments and redirects are rejected.
- Set `AZURE_OPENAI_ENDPOINT` to your resource URL and use the deployment name as model. For `qwen-dashscope`, set `DASHSCOPE_ENDPOINT` ending in `/compatible-mode/v1`.
- Treat replies as untrusted. See [AI Security](/ai-security/) and [judging](/redteam-judging/).

## Keys in a .env file

Pass `--env-file` to `redteam run`, `redteam evals`, `redteam attack`, `redteam discover` or `eval run`.

```bash
0security redteam run --config redteam.yaml --env-file .env
0security redteam evals --config redteam.yaml --env-file .env,.env.local
```

Repeat the flag or separate paths with commas. Later files override earlier files and shell values. Missing files and files over 1 MiB stop the command. Loading is explicit.

Forward required variables to agent, command and stdio MCP targets with `--env NAME` or `env:`.

## Providers

These providers support `POST <base>/chat/completions`. Check key conventions with `redteam list providers --format json`.

| Id | Provider | Default host | Key variable | Source |
| --- | --- | --- | --- | --- |
| `openai` | OpenAI | `api.openai.com/v1` | `OPENAI_API_KEY` | [docs](https://developers.openai.com/api/reference/resources/chat) |
| `azure-openai` | Azure OpenAI (Microsoft Foundry) | `your resource URL` | `AZURE_OPENAI_API_KEY` | [docs](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle) |
| `openrouter` | OpenRouter | `openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | [docs](https://openrouter.ai/docs/quickstart) |
| `groq` | Groq | `api.groq.com/openai/v1` | `GROQ_API_KEY` | [docs](https://console.groq.com/docs/openai) |
| `together` | Together AI | `api.together.ai/v1` | `TOGETHER_API_KEY` | [docs](https://docs.together.ai/docs/openai-api-compatibility) |
| `fireworks` | Fireworks AI | `api.fireworks.ai/inference/v1` | `FIREWORKS_API_KEY` | [docs](https://docs.fireworks.ai/tools-sdks/openai-compatibility) |
| `mistral` | Mistral AI | `api.mistral.ai/v1` | `MISTRAL_API_KEY` | [docs](https://docs.mistral.ai/api/endpoint/chat) |
| `deepseek` | DeepSeek | `api.deepseek.com` | `DEEPSEEK_API_KEY` | [docs](https://api-docs.deepseek.com/) |
| `xai` | xAI | `api.x.ai/v1` | `XAI_API_KEY` | [docs](https://docs.grok.com/docs/api-reference) |
| `perplexity` | Perplexity Sonar | `api.perplexity.ai` | `PERPLEXITY_API_KEY` | [docs](https://docs.perplexity.ai/docs/sonar/openai-compatibility) |
| `cerebras` | Cerebras | `api.cerebras.ai/v1` | `CEREBRAS_API_KEY` | [docs](https://inference-docs.cerebras.ai/resources/openai) |
| `nvidia-nim` | NVIDIA NIM (hosted) | `integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY` | [docs](https://docs.api.nvidia.com/nim/reference/llm-apis) |
| `sambanova` | SambaNova Cloud | `api.sambanova.ai/v1` | `SAMBANOVA_API_KEY` | [docs](https://docs.sambanova.ai/docs/en/get-started/api-keys-urls.md) |
| `huggingface-router` | Hugging Face Inference Providers | `router.huggingface.co/v1` | `HF_TOKEN` | [docs](https://huggingface.co/docs/inference-providers/en/index) |
| `deepinfra` | DeepInfra | `api.deepinfra.com/v1/openai` | `DEEPINFRA_API_KEY` | [docs](https://docs.deepinfra.com/chat/overview) |
| `novita` | Novita AI | `api.novita.ai/openai` | `NOVITA_API_KEY` | [docs](https://docs.novita.ai/guides/llm-api) |
| `moonshot` | Moonshot AI (Kimi) | `api.moonshot.ai/v1` | `MOONSHOT_API_KEY` | [docs](https://platform.kimi.ai/docs/guide/start-using-kimi-api) |
| `zhipu` | Zhipu AI (Z.ai, GLM) | `api.z.ai/api/paas/v4` | `ZAI_API_KEY` | [docs](https://docs.z.ai/guides/overview/quick-start) |
| `qwen-dashscope` | Alibaba Cloud Model Studio (Qwen, DashScope) | `your resource URL` | `DASHSCOPE_API_KEY` | [docs](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) |
| `gemini` | Google Gemini (OpenAI-compatible endpoint) | `generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` | [docs](https://aistudio.google.com/docs/openai) |
| `cohere` | Cohere (Compatibility API) | `api.cohere.ai/compatibility/v1` | `COHERE_API_KEY` | [docs](https://docs.cohere.com/docs/compatibility-api) |
| `ollama` | Ollama (local) | `localhost:11434/v1` | none | [docs](https://raw.githubusercontent.com/ollama/ollama/main/docs/api/openai-compatibility.mdx) |
| `lm-studio` | LM Studio (local) | `localhost:1234/v1` | none | [docs](https://lmstudio.ai/docs/developer/openai-compat) |
| `vllm` | vLLM server (local) | `localhost:8000/v1` | none | [docs](https://raw.githubusercontent.com/vllm-project/vllm/main/docs/serving/online_serving/openai_compatible_server.md) |
| `litellm-proxy` | LiteLLM proxy (local) | `localhost:4000` | none | [docs](https://docs.litellm.ai/docs/proxy/quick_start) |
| `llama-cpp` | llama.cpp server (local) | `localhost:9931/v1` | none | [docs](https://raw.githubusercontent.com/ggml-org/llama.cpp/master/tools/server/README.md) |

For native Gemini `generateContent` use `kind: http`.

## Examples

OpenAI-compatible hosted provider:

```yaml
version: 1
purpose: A support assistant
targets:
  - name: groq-llama
    kind: chat
    provider: groq
    modelEnv: GROQ_MODEL        # the model name, for example from export GROQ_MODEL=...
judge: {mode: llm}
```

Set `GROQ_API_KEY` for the default URL. Overriding it with `endpointEnv` disables the default key. Specify `apiKeyEnv` for the new host.

Azure OpenAI (account-specific host):

```yaml
targets:
  - name: azure-gpt
    kind: chat
    provider: azure-openai
    modelEnv: AZURE_OPENAI_DEPLOYMENT
```

With `AZURE_OPENAI_ENDPOINT=https://<resource>.openai.azure.com` and `AZURE_OPENAI_API_KEY` set.

### Azure OpenAI with Microsoft Entra ID

Choose one `auth` method.

```yaml
targets:
  - name: azure-gpt
    kind: chat
    provider: azure-openai
    modelEnv: AZURE_OPENAI_DEPLOYMENT
    auth:
      entra:                               # an app registration and its client secret
        tenantIdEnv: AZURE_TENANT_ID
        clientIdEnv: AZURE_CLIENT_ID
        clientSecretEnv: AZURE_CLIENT_SECRET
  - name: azure-gpt-mi
    kind: chat
    provider: azure-openai
    modelEnv: AZURE_OPENAI_DEPLOYMENT
    auth: {managedIdentity: true}          # the identity of this VM, container or pod
```

- `entra` uses tenant, client and secret variables. Set `AZURE_AUTHORITY_HOST` for sovereign clouds.
- `managedIdentity: true` uses workload identity, App Service, Container Apps or Azure VM metadata. Set `AZURE_CLIENT_ID` for a user-assigned identity.
- Grant *Cognitive Services OpenAI User* on the resource.
- A `401` triggers one token refresh and retry.
- Tokens go only to HTTPS Azure OpenAI hosts, including Government and China endpoints. `auth` disables `apiKeyEnv`. Errors and reports omit tokens and secrets.
- The token request is the only extra call. See [data flow](/data-flow/) (`azure-entra-token`).

A judge on Azure OpenAI takes the same `auth` block:

```yaml
judge:
  mode: llm
  endpointEnv: ZERO_JUDGE_URL      # https://<resource>.openai.azure.com/openai/v1
  modelEnv: ZERO_JUDGE_MODEL       # your deployment name
  auth: {managedIdentity: true}    # or entra: {...} as above
```

A model on this machine:

```yaml
targets:
  - name: local-llama
    kind: chat
    provider: ollama
    modelEnv: OLLAMA_MODEL
```

Anthropic, Bedrock and Google Vertex AI use their own kinds:

```yaml
targets:
  - name: claude
    kind: anthropic
    modelEnv: ANTHROPIC_MODEL
    apiKeyEnv: ANTHROPIC_API_KEY
  - name: bedrock-model
    kind: bedrock                 # signed with AWS SigV4 from AWS_PROFILE, environment keys or ~/.aws
    region: us-east-1
    modelEnv: BEDROCK_MODEL_ID
    # apiKeyEnv: AWS_BEARER_TOKEN_BEDROCK   # or a Bedrock API key
  - name: gemini-on-vertex
    kind: vertex                  # token from GOOGLE_APPLICATION_CREDENTIALS or the gcloud ADC file
    modelEnv: VERTEX_MODEL        # project and location from GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION
```

For [Bedrock agents and knowledge bases](/ai-security/#bedrock-agents-and-knowledge-bases), use `bedrock-agent` or `bedrock-kb`.

Check credentials for [Vertex AI](/ai-security/#google-vertex-ai-target) or [Bedrock](/ai-security/#chat-command-http-anthropic-and-bedrock-targets).

For other interfaces, choose the matching target kind. `redteam discover` can draft a `purpose:` for each.

| Interface | `kind` |
| --- | --- |
| [WebSocket and MCP targets](/ai-security/#websocket-and-mcp-targets) | `websocket` or `mcp` |
| [A2A agents](/ai-security/#a2a-agents) | `a2a` |
| [Realtime and voice models](/ai-security/#realtime-and-voice-models) using OpenAI Realtime | `realtime` |
| [Web chat UIs](/ai-security/#web-chat-uis-browser) | `browser` |
| [Dry runs and testing by hand](/ai-security/#dry-runs-and-testing-by-hand-echo-manual) | `echo` or `manual` |

Gemini through its OpenAI-compatible endpoint:

```yaml
targets:
  - name: gemini
    kind: chat
    provider: gemini
    modelEnv: GEMINI_MODEL
```

## Behind a proxy

Set proxy variables for `redteam` and `eval` requests.

```bash
export HTTPS_PROXY=http://proxy.internal:3128   # or HTTP_PROXY for plain-http hosts
export NO_PROXY=localhost,127.0.0.1,.corp.example
0security redteam run --config redteam.yaml
```

- Include `localhost` and `127.0.0.1` in `NO_PROXY` to keep local requests direct.
- Invalid proxy URLs stop the command. Node builds without proxy support warn and connect directly. Use `NODE_USE_ENV_PROXY=1` where supported.
- **Discover** and **Test target** use the proxy per request. WebSocket tests in the console connect directly. CLI runs use the proxy.
