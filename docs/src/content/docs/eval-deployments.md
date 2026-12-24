---
title: External prompts and deployments
description: Load a prompt from a registry or compare gateway deployments.
tableOfContents:
  maxHeadingLevel: 2
---

<span id="prompts-from-a-registry"></span>

## Connect a registry

Set `evals.promptSources.allowRemote: true`. Replace `template` with a Langfuse, Helicone or Portkey `source`. Each named source resolves once per run.

```yaml
evals:
  promptSources:
    allowRemote: true
    langfuse: {baseUrlEnv: LANGFUSE_HOST}       # optional: the env NAMES to read, never the values
  prompts:
    - id: support
      source: langfuse://support-bot@production   # a label; langfuse://support-bot:3 is version 3
    - id: triage
      source: helicone://triage:2.1                # major version 2, minor 1; helicone://triage is the latest
      vars: [question]
    - id: summary
      source: portkey://pp-summary-a1b2c3
      vars: [question]
      sha256: "<64 hex>"                           # optional pin of the resolved template
```

| Source | Keys (default variable names) | Base URL variable (default) |
| --- | --- | --- |
| `langfuse://<name>`, `:<version>` or `@<label>` | `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | `LANGFUSE_HOST` (`https://cloud.langfuse.com`) |
| `helicone://<id>`, `:<major>` or `:<major>.<minor>` | `HELICONE_API_KEY` | `HELICONE_BASE_URL` (`https://api.helicone.ai`) |
| `portkey://<id>` or `<id>@<version>` | `PORTKEY_API_KEY` | `PORTKEY_BASE_URL` (`https://api.portkey.ai`) |

Override `apiKeyEnv`, `baseUrlEnv` or Langfuse `publicKeyEnv` under `evals.promptSources.<registry>`. Self-hosted Langfuse requires HTTPS except on loopback or private hosts like `http://langfuse:3000`.

List placeholders in `vars`. Substitution runs locally. Chat messages become plain text. Images are unsupported.

Pin the SHA-256 from `promptSources` or a numbered Langfuse version to reuse cached prompts. Unpinned labels refresh each run.

`--validate` fetches prompts without running targets. See [Data flow](/data-flow/).

#### Gateways

Set chat `endpointEnv` or judge `REDTEAM_JUDGE_BASE_URL` to the OpenAI-compatible gateway URL and `apiKeyEnv` to its key variable. For headers like `x-portkey-config`, use `http`.

<span id="compare-gateway-deployments"></span>

## Compare deployments

Opt in to deployment metadata for single-turn `chat` targets under `evals`.

```yaml
evals:
  gatewayMetadata: [deployment, requestId, fallbacks, costUsd]
  prompts: [{id: greeting, template: hello}]
  cases: [{id: greeting, vars: {}, assert: [{type: contains, value: hello}]}]
```

| Field | Response source |
| --- | --- |
| `deployment` | `x-model-deployment`, then the response body’s `model` |
| `requestId` | `x-request-id` or `x-litellm-call-id` |
| `fallbacks` | `x-fallback-count` or `x-litellm-attempted-fallbacks` |
| `costUsd` | `x-response-cost-usd` or `x-litellm-response-cost` |

**Quality, latency and cost** groups results by deployment. Cached replies omit deployment. Repeats must agree. Selected costs override token pricing. Endpoint claims are unverified. Enable request IDs only if safe to share.
