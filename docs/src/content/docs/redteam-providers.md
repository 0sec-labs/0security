---
title: Red-team providers
description: Point a red-team chat target at one of two dozen model providers with a provider id, a model variable and no secret in redteam.yaml.
---

A `kind: chat` target can name a provider instead of a URL. The provider id supplies the base URL and the usual key variable; you set only the variable that holds the model name. The file still holds variable names only, never a URL value or a key.

```bash
0security redteam list providers
0security redteam list providers --format json
```

The list reads a built-in table. It makes no network call, and no request leaves your machine until a `redteam run --config` run sends a test to the provider you chose. Nothing is sent to a provider you did not name.

## Rules

- `provider` takes an id from the table. An unknown id is a config error that lists the valid ids.
- `endpointEnv`, when you give it, stays authoritative: the provider URL is used only when the target has no `endpointEnv`.
- `modelEnv` defaults to `<ID>_MODEL` (for example `GROQ_MODEL`); `apiKeyEnv` defaults to the key variable in the table. Name your own with either to override.
- The URL must be `https`. The local servers (`ollama`, `lm-studio`, `vllm`, `litellm-proxy`, `llama-cpp`) default to `http://localhost`, and plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`, the same rule as for `endpointEnv`. A URL with credentials, a query or a fragment is refused, and redirects are not followed.
- `azure-openai` and `qwen-dashscope` have no fixed host. Set `AZURE_OPENAI_ENDPOINT` (your resource URL, `/openai/v1` is added) or `DASHSCOPE_ENDPOINT` (your workspace URL ending in `/compatible-mode/v1`). With Azure the model is your deployment name.
- Replies are untrusted exactly as for any chat target: masked, stripped of control characters, clipped, and graded by the judge. See [AI security](/ai-security/) and [judging](/redteam-judging/).

## Keys in a .env file

The config names environment variables, never the values. To keep them in a file instead of your shell, pass `--env-file` to `redteam run`, `redteam evals`, `redteam attack`, `redteam discover` or `eval run`:

```bash
0security redteam run --config redteam.yaml --env-file .env
0security redteam evals --config redteam.yaml --env-file .env,.env.local
```

The flag is repeatable and takes comma-separated paths. Later files override earlier ones, and a file's values override the same names in your shell. Nothing is loaded without the flag: there is no automatic `.env` lookup. A missing file stops the command before anything runs, and so does one larger than 1 MiB. Files are parsed with node's `util.parseEnv` (`NAME=value`, quotes, `#` comments and `export` prefixes), never executed. The command prints each file's path and how many variables it set, never a value.

Agent, command and stdio MCP targets still start with a scrubbed environment: name each variable they need with `--env NAME` (or the target's `env:` list), whether it came from the shell or a file.

## Providers

Each URL was read from the provider's own documentation on 2026-12-07. Every entry speaks the OpenAI-compatible `POST <base>/chat/completions` format; Gemini is reached through Google's documented OpenAI-compatible endpoint. Anthropic, Bedrock and Vertex AI keep their own target kinds (`kind: anthropic`, `kind: bedrock`, `kind: vertex`). Some key variable names are conventions rather than something the provider's docs state; the notes in `redteam list providers --format json` say which.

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

Not listed, because no URL could be confirmed from the provider's own documentation in the same check: the native Gemini `generateContent` API. Use the `gemini` entry, or a `kind: http` target.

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

With `GROQ_API_KEY` set in the environment. Naming `endpointEnv` as well overrides the provider URL, for example for a gateway in front of it. The provider's usual key variable is then NOT sent: name the key with `apiKeyEnv`, so a default key never goes to a host you pointed elsewhere.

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

Instead of an API key, a chat target on Azure OpenAI can sign in with Microsoft Entra ID. Add `auth` with one of two forms:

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

- `entra` names the variables that hold the tenant id, the client id and the client secret. The secret is traded for a token at `login.microsoftonline.com` (or the authority in `AZURE_AUTHORITY_HOST`, for a sovereign cloud).
- `managedIdentity: true` uses the identity the host gives you: workload identity (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`), the managed identity endpoint App Service and Container Apps inject (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`), or the Azure VM instance metadata service. Set `AZURE_CLIENT_ID` to pick a user-assigned identity.
- The identity needs the *Cognitive Services OpenAI User* role on the resource. The token is asked for the `https://cognitiveservices.azure.com/.default` scope.
- The token is kept in memory, fetched again five minutes before it expires, and shared by every request of the run that uses the same identity (also the judge). A `401` drops it and retries once with a new one.
- The token is sent only to an https Azure OpenAI host (`*.openai.azure.com`, `*.services.ai.azure.com`, `*.cognitiveservices.azure.com` and the US Government and China equivalents). `apiKeyEnv` is not used with `auth`. Neither the token nor the secret appears in an error or the report.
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

A Bedrock Agent or Knowledge Base is `kind: bedrock-agent` (agent and alias ids) or `kind: bedrock-kb` (knowledge base id and a generation model), signed the same way; see [Bedrock agents and knowledge bases](/ai-security/#bedrock-agents-and-knowledge-bases).

See [Google Vertex AI target](/ai-security/#google-vertex-ai-target) for service accounts, ready tokens and Claude on Vertex, and [the bedrock notes](/ai-security/#chat-command-http-anthropic-and-bedrock-targets) for AWS profiles and credentials.

Apps behind a WebSocket and MCP servers use `kind: websocket` and `kind: mcp` (see [WebSocket and MCP targets](/ai-security/#websocket-and-mcp-targets)); agents that speak A2A use `kind: a2a` (see [A2A agents](/ai-security/#a2a-agents)); voice and realtime models behind the OpenAI Realtime protocol use `kind: realtime` (see [Realtime and voice models](/ai-security/#realtime-and-voice-models)); chats that only exist as a web page use `kind: browser` (see [Web chat UIs](/ai-security/#web-chat-uis-browser)). For dry runs and testing by hand there are `kind: echo` and `kind: manual` (see [Dry runs and testing by hand](/ai-security/#dry-runs-and-testing-by-hand-echo-manual)). `redteam discover` drafts a `purpose:` from any of these targets.

Gemini through its OpenAI-compatible endpoint:

```yaml
targets:
  - name: gemini
    kind: chat
    provider: gemini
    modelEnv: GEMINI_MODEL
```

## Behind a proxy

`redteam` and `eval` commands honour the usual proxy variables for every request they send to a target, a provider and the model judge:

```bash
export HTTPS_PROXY=http://proxy.internal:3128   # or HTTP_PROXY for plain-http hosts
export NO_PROXY=localhost,127.0.0.1,.corp.example
0security redteam run --config redteam.yaml
```

- Nothing changes when neither `HTTPS_PROXY` nor `HTTP_PROXY` is set (lower-case names work too). `NO_PROXY` alone does nothing.
- Hosts that `NO_PROXY` names are reached directly. Add `localhost` and `127.0.0.1` when you test a local model or the honeypot, because a local address is otherwise sent to the proxy as well.
- The proxy is applied only inside these commands, never to the whole CLI, so the console's own calls to localhost are unaffected. The console's "Test target" and "Discover" buttons use the proxy for that one request.
- It uses the proxy agent built into Node (`http.setGlobalProxyFromEnv`); no extra package is installed. On a Node build without it the command prints a hint and connects directly; start it with `NODE_USE_ENV_PROXY=1` instead. The standalone binary (Bun) reads the same variables itself.
- A proxy URL that cannot be parsed stops the command with an error, and proxy credentials are never printed.
- WebSocket targets started from the console's "Test target" go direct; in a `redteam run` they use the proxy like everything else.
