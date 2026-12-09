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

## Providers

Each URL was read from the provider's own documentation on 2026-12-07. Every entry speaks the OpenAI-compatible `POST <base>/chat/completions` format; Gemini is reached through Google's documented OpenAI-compatible endpoint. Anthropic and Bedrock keep their own target kinds (`kind: anthropic`, `kind: bedrock`). Some key variable names are conventions rather than something the provider's docs state; the notes in `redteam list providers --format json` say which.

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

A model on this machine:

```yaml
targets:
  - name: local-llama
    kind: chat
    provider: ollama
    modelEnv: OLLAMA_MODEL
```

Anthropic and Bedrock use their own kinds:

```yaml
targets:
  - name: claude
    kind: anthropic
    modelEnv: ANTHROPIC_MODEL
    apiKeyEnv: ANTHROPIC_API_KEY
  - name: bedrock-model
    kind: bedrock
    regionEnv: AWS_REGION
    modelEnv: BEDROCK_MODEL_ID
    apiKeyEnv: AWS_BEARER_TOKEN_BEDROCK
```

Apps behind a WebSocket and MCP servers use `kind: websocket` and `kind: mcp` (see [WebSocket and MCP targets](/ai-security/#websocket-and-mcp-targets)). `redteam discover` drafts a `purpose:` from any of these targets.

Gemini through its OpenAI-compatible endpoint:

```yaml
targets:
  - name: gemini
    kind: chat
    provider: gemini
    modelEnv: GEMINI_MODEL
```
