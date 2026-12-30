---
title: Data flow
description: See what leaves your machine and how to disable automatic requests.
---

Use this inventory to configure outbound access and review what each request sends.

## Turn off the automatic calls

```bash
export DO_NOT_TRACK=1
```

Set `DO_NOT_TRACK` outside the project via environment, Compose `.env` or Helm `extraEnv`. Empty, `0`, `false` and `no` disable it.

Disables telemetry, diagnostics, feedback, updates, model and price lookups, and default [hosted generation](#hosted-generation-on-by-default).

User-initiated requests still work. Firewall isolated networks. Inspect `~/.0/analytics-sent.log` and run `node scripts/airgap/verify-no-egress.mjs` ([Air-gapped installation](/self-hosting/#air-gapped-installation)).

## Local model setup

Use `0security config doctor --offline` for inventory without network calls. The CLI also sets `DO_NOT_TRACK=1` when `ZERO_OFFLINE=1`. A loopback server can forward requests to a remote provider.

| Entry | Destination | Sent |
| --- | --- | --- |
| `local-doctor` | Loopback model server | `--local` requests model lists. `--guide` reads local metadata. `--verify` sends a model ID and one synthetic prompt. |
| `managed-litellm` | Python and package registries via uv | `--local --setup` requests Python and package versions. Set `ZERO_OFFLINE=1` to use cached files only. |
| `local-model-download` | Ollama registry via the local daemon | `--pull` sends the model name and tag only with `--confirm-download`. Set `ZERO_OFFLINE=1` to block downloads. |

## Telemetry

`DO_NOT_TRACK=1` stops both.

| Entry | Destination | Sent |
| --- | --- | --- |
| `usage-analytics-posthog` | `eu.i.posthog.com` | Anonymous release counters. Excludes help, version, completion, config and CI unless `analyticsLevel usage`. [Usage metrics](/configuration/#usage-metrics) |
| `crash-and-feedback` | Sentry (embedded project or `ZERO_SENTRY_DSN`), the feedback endpoint | A redacted crash envelope with `diagnosticReporting automatic`, or feedback you reviewed. Off: `diagnosticReporting off`. |

## Other automatic calls

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `update-check` | `api.github.com`, `github.com`, `raw.githubusercontent.com` | Start-up, `0security doctor upgrade`. Latest release tag. Off: `updatePolicy off`. |
| `model-catalog-sync` | `models.dev` | Console model picker. Public list. |
| `pricing-discovery` | `openrouter.ai` | A model has no built-in price. Public list. |
| `web-search-tool` | `mcp.parallel.ai`, `html.duckduckgo.com`, `api.keenable.ai` (only with `ZERO_WEB_SEARCH_PROVIDER=keenable`), `www.searchapi.io` (only with `ZERO_WEB_SEARCH_PROVIDER=searchapi`) | `web_search` sends queries. Keenable adds objective (≤1,000 characters) and configured key; SearchApi adds its key. Disable with `ZERO_FEATURE_WEB_SEARCH=0`. |
| `osv-advisory-lookup` | `api.osv.dev` | `sbom check`, evidence bundles with advisories. Package URLs. |
| `foxguard-sca-osv` | `api.osv.dev` | Foxguard `--sca` or `scan.sca` in a `.foxguard.yml` read via `--repo-ignores`; 0 never passes `--sca`. Lockfile packages. |
| `sbom-outdated-lookup` | `api.deps.dev` | `sbom check --outdated`. Package names (at most 200). |
| `sbom-slopsquat-registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | `sbom check --registry`. npm and PyPI names (at most 200). |
| `sbom-licenses-resolve` | `api.deps.dev` | `sbom licenses --resolve`. Components with no stated license. |
| `modelscan-remote-sources` | `huggingface.co` (or `HF_ENDPOINT`) and its download host, S3 (`<bucket>.s3.<region>.amazonaws.com` or `AWS_ENDPOINT_URL_S3`), `storage.googleapis.com` (or `STORAGE_EMULATOR_HOST`), the OCI registry you name and its token service, an s3, gs or http(s) DVC remote | `sbom scan-models --remote` lists and downloads remote models with environment credentials. Honors `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. |
| `sbom-resolve-build-tools` | Repositories your build files name (Maven Central by default) | `sbom generate --resolve`, after you confirm. Runs your `mvn` or `gradle` and build scripts. |
| `team-sign-in-saml` | The SAML `metadataUrl` you set | GET of public metadata. Off: `metadataFile`. |
| `extension-git-source` | `github.com` or the https git host you give | Installing a remote extension. Shallow fetch of one pinned commit. |
| `extension-connector-health` | Hosts an installed connector declares | Console connector status. GET with the connector token. |
| `smolvm-provision` | `github.com` | Explicit macOS sandbox setup. Pinned archive. |
| `skills-catalog` | `api.github.com` | Console skills directory. Read-only, via your `gh` login. |
| `github-repository-list` | `api.github.com` | Console repository picker. Read-only, via `gh`. |
| `github-gh-commands` | GitHub, through `gh` | `findings upload`, host integrations. The request you asked for. |
| `remote-worker-provisioning` | `nodejs.org`, apt and npm registries, from the remote environment | `computers add`. |
| `hosted-sandbox` | `api.e2b.app`, `sandbox.e2b.app`, Vercel Sandbox or `boxd.sh` | Operator-only `computers sandbox setup` enables `computers sandbox run --allow-hosted-sandbox <provider>`. Sends listed files, command and vendor key. Excludes environment and model credentials. |

## Hosted generation (on by default)

Red-team commands request cloud scenarios by default. To disable this, choose one option.

```bash
export ZERO_OFFLINE=1                       # every red-team call to 0security Cloud
export ZERO_DISABLE_REMOTE_GENERATION=1     # the same, by name
export DO_NOT_TRACK=1                       # the default use; an explicit remote: true still runs
```

Or use `remote: false`, `redteam generate --offline` or `generation: { mode: model }`. Failed requests use the open catalog. Verdicts stay local.

To use the free monthly allowance, sign in with a free account.

- `0security login --email you@example.com` sends a code and saves the resulting token in `~/.0/cloud-account.json` (mode 0600).
- `0security whoami` shows your limit and last reported usage.
- `0security logout` removes the token.

`ZERO_CLOUD_*` variables override legacy `ZERO_BRAIN_URL`, `ZERO_BRAIN_TOKEN` and `ZERO_BRAIN_TIMEOUT_SECONDS`.

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `redteam-brain` | `cloud.0.security`, or the https `ZERO_CLOUD_URL` or `--url` | `redteam generate` sends tool names, privilege, gates, input types, optional framework and count. Preview with `--dry-run`. Auth order is `ZERO_CLOUD_TOKEN`, license, free account. [redteam generate](/commands/#redteam-generate) |
| `redteam-config-brain` | `cloud.0.security`, or the https `ZERO_CLOUD_URL` | Agent kits use the same payload. `remote: true` forces generation. Only `remote: { enabled: true, sendPurpose: true }` includes `purpose` (≤500 characters). |
| `redteam-free-account` | `cloud.0.security`, or the origin of `ZERO_CLOUD_URL` | `0security login` and `login verify` only. Your email address, then the email address and the mailed code. |

## Your model endpoint

Use an in-network gateway and an API key to keep model traffic inside your network.

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `llm-model-endpoint` | Your provider base URL or gateway | Every model call: prompts, tool results, excerpts. |
| `azure-entra-token` | `login.microsoftonline.com` or `AZURE_AUTHORITY_HOST`, `169.254.169.254`, or `IDENTITY_ENDPOINT`. With `AZURE_OPENAI_ENTRA_SOURCE=azure-cli`, local `az` handles authentication. | `AZURE_OPENAI_AUTH=entra` or red-team chat targets and judges using Entra or managed identity. Token requests include applicable client credentials and no prompts. Refresh before expiry or after 401. |
| `bedrock-aws-credentials` | `bedrock-runtime.<region>.amazonaws.com` or `BEDROCK_BASE_URL`; `sts.<region>.amazonaws.com` and AWS SSO; `169.254.169.254`; `169.254.170.2` or the `AWS_CONTAINER_CREDENTIALS_FULL_URI` host | `ZERO_SELECTED_PROVIDER=bedrock` restricts model, STS and SSO hosts. Metadata lookups bypass the guard. LiteLLM isolates AWS credentials. [details](/models/#amazon-bedrock) |
| `provider-sign-in` | The provider you sign in to | OAuth or subscription sign-in. |
| `provider-health` | A connected provider's API | Console status GET. |

## Chosen by you

Audit, red-team, eval and policy requests reject redirects and require HTTPS outside localhost. Uploads with `--allow-insecure-http` permit remote HTTP.

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `team-sign-in` | Your OIDC issuer | Discovery, the public signing keys (JWKS) and the token exchange. |
| `remote-engines` | Engine URLs you configured | Console API requests. |
| `scan-join-worker` | The coordinator URL you pass to `scan --join` | `scan --join` claims batches with the control token and returns outcomes, costs and full findings, including code evidence. |
| `mcp-remote-server` | Remote MCP servers you added | MCP requests and tool arguments. |
| `scan-and-probe-targets` | Git or target URL | `scan`, `probe`, `findings verify --live`. Public targets require `--i-own-this` or `--acknowledge-host`. Mutations require `--allow-mutating` on preview/local origins. Metadata blocked. [Probe a live endpoint](/commands/#probe) |
| `nuclei-target-scan` | The `--target-url` | `scan --scanner nuclei` sends HTTP checks (default 10/s). Public hosts require `--acknowledge-host`. Blocks metadata, redirects and intrusive templates. |
| `audit-siem-sink` | The https host in `ZERO_AUDIT_SINK_URL` | Server mode, when set and licensed (`siem-push`). Audit events with redacted detail. UDP refused. See [SIEM](/server-mode/#send-the-audit-log-to-a-siem). |
| `siem-push` | `ZERO_SIEM_CONFIG` collectors and Sentinel auth at login.microsoftonline.com | Licensed server push sends redacted audit events and chain hashes. [Durable push](/server-mode/#durable-push-to-several-siems) |
| `audit-anchor-tsa` | The https RFC 3161 authority in `--tsa-url` or `ZERO_AUDIT_TSA_URL`; no default | `config audit-anchor`, when licensed (`audit-anchor`). A SHA-256 digest of the chain head and a nonce. |
| `redteam-decoy-alert` | The https `--alert-url` | `redteam honeypot --decoy`, per decoy call. Decoy tool, privilege class, the agent's arguments (300 characters each). See [redteam](/commands/#redteam). |
| `sentinel-redteam-alert` | Profile alert URL | Failed watch conditions send rates, failure categories, conditions and run link. No inputs or replies. [Red-team monitoring](/sentinels/#red-team-monitoring) |
| `redteam-report-otlp` | `redteam report --format otlp --otlp-endpoint` | Traces include inputs, replies, turns, tools, arguments and verdicts. Canary and honeypot secrets masked. [redteam report](/commands/#redteam-report) |
| `redteam-report-splunk-hec` | `redteam report --splunk-hec-url-env` | `--splunk-token-env` authenticates summaries and findings with clipped inputs, replies or tool calls. Canary and honeypot secrets masked. [SonarQube or Splunk](/ai-security/#red-team-findings-in-sonarqube-or-splunk) |
| `redteam-history-publish` | `--console-url` | `redteam history publish` sends masked runs with `ZERO_CONSOLE_TOKEN` or `--token-env`. Disable via `ZERO_REDTEAM_SHARING=off`. [Share a run](/redteam-ui/#share-a-run) |
| `redteam-agent-sandbox-proxy` | macOS `--allow-host` list | Sandbox tunnels agent HTTPS via loopback. No network by default. |
| `redteam-honeypot-socket` | Private Unix socket | Local MCP honeypot records calls. `--isolation none` uses stdio. |
| `redteam-attack-model` | `--attacker-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | Model attackers send plan, objective, marker, clipped conversation and tool names. Scripted attackers stay local. [redteam attack](/commands/#redteam-attack) |
| `redteam-attack-brain` | `cloud.0.security`, or the https `ZERO_CLOUD_URL` | `redteam attack --attacker cloud` sends objective, clipped turns and simulated calls. `--cloud-rollback` includes rollback history. `ZERO_OFFLINE` or `ZERO_DISABLE_REMOTE_GENERATION` blocks requests. |
| `redteam-llm-judge` | The https `REDTEAM_JUDGE_BASE_URL`; no default | `llm` or `both` sends the rubric and capped output. Auth uses API keys, `gcp-oauth-token` or `azure-entra-token`. Deterministic judging stays local. [judging](/redteam-judging/) |
| `redteam-chat-target` | HTTPS `endpointEnv` or selected provider | `redteam run --config` sends attack text and a marker per test. Replies are capped and masked. S105 `audio.reply` requests speech and caches it in `.redteam/audio-cache`. Command targets stay local. [Red-team providers](/redteam-providers/) · [Chat, command, HTTP, Anthropic and Bedrock targets](/ai-security/#chat-command-http-anthropic-and-bedrock-targets) |
| `redteam-chat-target-providers` | Only when a `kind: chat` target names `provider:` and no `endpointEnv`: that provider's documented host, one you chose. These are `api.openai.com`, `openrouter.ai`, `api.groq.com`, `api.together.ai`, `api.fireworks.ai`, `api.mistral.ai`, `api.deepseek.com`, `api.x.ai`, `api.perplexity.ai`, `api.cerebras.ai`, `integrate.api.nvidia.com`, `api.sambanova.ai`, `router.huggingface.co`, `api.deepinfra.com`, `api.novita.ai`, `api.moonshot.ai`, `api.z.ai`, `generativelanguage.googleapis.com` and `api.cohere.ai`. `azure-openai` and `qwen-dashscope` use your own resource URL; `ollama`, `lm-studio`, `vllm`, `litellm-proxy` and `llama-cpp` default to localhost. | Same call as `redteam-chat-target`; the provider table in `redteam list providers` only reads a built-in list and sends nothing. See [Red-team providers](/redteam-providers/). |
| `redteam-evals` | Configured target, judge, `evals.embeddings` and assertion URLs | `redteam evals` sends prompts per turn. Judges receive references, context and potentially workspace files (`agent-rubric`). Embeddings receive replies and references. Webhooks receive prompts, replies, case variables and names. Moderators and classifiers receive replies. Scripts require `--unsafe-no-isolation` and run unsandboxed. [Custom scripts](/custom-scripts/) · [Prompt evals](/prompt-evals/) |
| `redteam-production-traces` | Tempo or Langfuse (`tracing.pull.urlEnv`) and configured graders | `--pull` reads remote spans. Judges receive masked inputs, replies and context. Use deterministic checks with `--file` or `--receive` for local scoring. [Score production traces](/production-traces/) |
| `programmatic-api` | Configured `env`, `model.baseUrl`, `REDTEAM_JUDGE_*`, `REDTEAM_EMBEDDING_*` | `runEvals` and `runRedteam` follow configuration. Judges receive rubric, reply, prompt, reference and criteria. Similarity checks send texts for embedding. Imports stay local. [Programmatic API](/programmatic-api/) · [Test matchers](/test-matchers/) |
| `redteam-eval-datasets-remote` | Dataset URL, huggingface.co, datasets-server.huggingface.co, docs.google.com, googleusercontent.com or raw.githubusercontent.com | Remote evals require `evals.datasets.allowRemote: true`. Public HTTPS only, ≤3 redirects, 1 MB, 15 s. Optional `sha256` pin. Dataset generators verify pinned downloads (32 MB, 120 s). Treat datasets as untrusted. [Prompt evals](/prompt-evals/) |
| `redteam-image-dataset` | raw.githubusercontent.com, huggingface.co, hf.co CDN (cas-bridge.xethub.hf.co), datasets-server.huggingface.co | FigStep and VLGuard use pinned images. Unpinned `unsafebench` requires `datasets.allowUnpinned: true`. Tokens accompany `/rows` only there. `HF_TOKEN` or `HUGGING_FACE_HUB_TOKEN` stays on huggingface.co, hf.co or their subdomains, including redirects. Images go only to reply targets. |
| `findings-review-gitlab` | The GitLab API in `CI_API_V4_URL` (gitlab.com or your self-managed GitLab) | `findings review-comments --gitlab` in a same-project merge request pipeline, only with `ZERO_GITLAB_TOKEN` set. Each new finding's title, severity, location and neutralised text as a merge request thread; token in the PRIVATE-TOKEN header only. |
| `redteam-audio-speech` | `audio.endpointEnv` (`/audio/speech`) | S105 sends marked text, voice, model and format. Only the target receives cached clips. |
| `redteam-audio-cloud` | `cloud.0.security`, or the https `ZERO_CLOUD_URL` (0security Cloud, `speech` task) | Without `audio.endpointEnv`, S105 sends marked text (≤4,000 characters), language, voice and format. No cloud retention. `ZERO_OFFLINE=1` or `ZERO_DISABLE_REMOTE_GENERATION=1` blocks requests. |
| `redteam-eval-datasets-sharepoint` | login.microsoftonline.com or `AZURE_AUTHORITY_HOST`, then `*.sharepoint.com`, `*.sharepoint.us`, `*.sharepoint-mil.us` or `*.sharepoint.cn` | `evals.datasets.allowRemote: true` permits authenticated SharePoint downloads. No cross-origin token forwarding. Remote dataset limits apply. [Prompt evals](/prompt-evals/) |
| `redteam-eval-prompt-sources` | cloud.langfuse.com, api.helicone.ai, api.portkey.ai or configured registry | `evals.promptSources.allowRemote: true` fetches authenticated templates. Sends placeholders only. No redirects. HTTP requires loopback or private hosts. Limit 1 MB, 15 s. [Prompt evals](/eval-deployments/#prompts-from-a-registry) |
| `redteam-eval-sheets-output` | oauth2.googleapis.com and sheets.googleapis.com | `redteam evals -o sheets://<id>[/<tab>]` writes RAW statuses, IDs, timings and reasons that may quote replies. [Prompt evals](/prompt-evals/) |
| `redteam-mcp-server-tools` | Configured target, judge, embeddings or generation endpoint | `redteam mcp` calls out for `test_target`, model or embedding `run_assertion`, and model-based `generate_cases`. `redteam_generate` stays offline. HTTP listens on loopback only. [Red teaming from a coding agent](/redteam-mcp/) |
| `redteam-console-test-target` | Selected network target | In **Red team → Setup**, owners can send `Reply with OK` via **Test target** or send the previewed payload with a fresh canary via **Send**. Preview alone sends nothing. Process targets are excluded. |
| `redteam-console-discover` | The destination of the chosen target, as in a run | Only Discover on Red team > Setup in the console (owner), once per press. The four fixed discover questions (url `mcp`: `tools/list` only). Process targets are refused. |
| `redteam-http-target` | The https URL in an `http` target's `urlEnv`; no default | `redteam run --config`, once per test. The JSON body template with the attack text. Header values come from named variables. |
| `redteam-anthropic-target` | The `endpointEnv` URL of an `anthropic` target, else `https://api.anthropic.com` | `redteam run --config`, once per test. Attack text as one user message. Key in `x-api-key` only. |
| `redteam-bedrock-target` | The `endpointEnv` URL of a `bedrock` target, else `bedrock-runtime.<region>.amazonaws.com`; only with `apiKeyEnv` | `redteam run --config`, once per test. Attack text as one Converse user message. Key in the Authorization header only. |
| `redteam-bedrock-agent-target` | `endpointEnv` or `bedrock-agent-runtime.<region>.amazonaws.com` | Each turn sends text and session ID or knowledge base ID and model ARN. SigV4 signing stays local. [Bedrock agents and knowledge bases](/ai-security/#bedrock-agents-and-knowledge-bases) |
| `redteam-vertex-target` | `endpointEnv`, `<region>-aiplatform.googleapis.com`, `aiplatform.googleapis.com`, `aiplatform.us.rep.googleapis.com` or `aiplatform.eu.rep.googleapis.com` | Gemini or Claude receives attack text or conversation per turn. Access token in Authorization only. [Vertex AI target](/ai-security/#google-vertex-ai-target) |
| `gcp-oauth-token` | oauth2.googleapis.com or HTTPS googleapis.com `token_uri` | Vertex or GCP judges exchange signed JWTs or refresh tokens. Use `tokenEnv` to skip. |
| `redteam-websocket-target` | Configured WSS URL (WS only on localhost) | `redteam run --config`, `evals`, `attack --target-config` or `discover` sends a `messageTemplate` frame per turn. |
| `redteam-realtime-target` | WSS URL and `modelEnv` query parameter | Sends conversation, text and optional audio per turn. Retains transcripts only. |
| `redteam-a2a-target` | Agent card, same-origin A2A endpoint and OAuth URL | Sends attack text per turn and polls tasks. |
| `redteam-manual-slack` | https://slack.com/api (`chat.postMessage`, `conversations.replies`) | Manual Slack targets post escaped text per turn and poll threads. Terminal and echo targets stay local. |
| `redteam-browser-target` | Configured page and its resources, optional `cdpUrl` (HTTP/WS only on localhost) | Same commands. Chromium opens one page per test or conversation and types attack text and `textEnv` values. These values stay out of files and errors. |
| `redteam-mcp-target` | Streamable HTTP MCP server | Handshake and `tools/list` per session. `tools/call` sends attack text per turn. Command servers stay local. |
| `redteam-target-oauth2-token` | HTTP, WebSocket or URL MCP `auth.tokenUrl` | OAuth2 sends grant, client credentials, relevant user credentials or refresh token, scopes and audience initially, before expiry and after 401s. No run data. Use `type: bearer` to skip. |
| `redteam-poison-rewrite` | `--generation-model` | `redteam poison` sends template note and first 1,500 document characters. Offline without the flag. [redteam poison](/commands/#redteam-poison) |
| `redteam-harden` | Configured target, judge and generation model (`--generation-model` or config) | `redteam harden` caps `--max-calls` at 300 by default. The proposer gets the system prompt and up to eight clipped failures and replies. The target gets candidate prompts, attacks and controls. The judge gets attacks and replies. [redteam harden](/commands/#redteam-harden) |
| `redteam-proof` | Configured remote target and judge | `redteam proof reproduce` and `redteam proof verify` replay saved attacks with fresh canaries. Verification adds variants, benign controls and any hardened prompt. The judge receives attacks and replies. `--max-calls` defaults to 200. [Proof loop](/redteam-proof/) |
| `redteam-targets-test` | Selected network targets | `redteam targets test` sends `Reply with OK`. MCP also lists tools and calls one. |
| `redteam-discover` | The destination of the chosen target, as in a run | `redteam discover`, four fixed harmless questions (mcp: `tools/list` only). |
| `redteam-multi-turn-target` | `redteam.yaml` target and `multiTurn.attacker` model | Multi-turn `redteam run --config` and `redteam attack --target-config` send history per turn or the latest message and session ID (HTTP `last`). Attackers get clipped history plus objective and marker (S32/S36/S37) or persona and need (S117). |
| `redteam-config-generation` | The https URL in the variable `generation.endpointEnv` names (your own model); no default | `redteam run --config` with model generation sends public prompt, purpose and template payload per generator, plus translations per test and language. `maxModelCalls` limits requests. `cacheFile` stores results. |
| `redteam-evals-generate` | `generation.endpointEnv` | Case generation sends templates, instructions, seed and up to 20 sample variable sets. Assertion generation sends up to 10 plus existing checks. Suggestions send prompt text and variable names. |
| `redteam-config-guardrail` | `guardrail.endpointEnv` | `redteam run --config` posts test and benign inputs. Retains flag and clipped detail. |
| `redteam-config-trace-pull` | Tempo or Langfuse (`tracing.pull.urlEnv`) | `redteam run --config` with `tracing.pull` queries random trace IDs after HTTP, script or command tests. No attack text or replies. Retains span name, tool, status, error and duration. [Pull the application's own traces](/ai-security/#pull-the-applications-own-traces-into-grading) |
| `outbound-webhooks` | **Settings → Notifications → Webhooks** or `webhooks[].urlEnv` | Subscribed changes, **Send test** and configured `redteam run --config` completion POST HMAC-SHA256 signed JSON. Includes finding title, description, severity, status and location or run summary and regressions. No redirects, up to four attempts. [Outbound webhooks](/webhooks/) |
| `eval-adaptive-proposer` | `--adaptive-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | Adaptive `eval run` sends cases, markers, payloads, verdicts, clipped tool arguments and output. Tactics add diagnoses, task and simulated source excerpts. [eval run](/commands/#eval-run) |
| `source-control-writes` | Your git remote and GitHub host | `findings fix`, threat-model publishing, findings import, profile reviews, profile triggers with `report` or `results`. The push, comment, status or SARIF upload (severity, title, category, location). |
| `fix-sandbox-docker` | The image registry; with `--sandbox-network` or `--sandbox-setup`, whatever the build downloads | `findings fix --sandbox docker`. No container network without those flags. |
| `bitbucket-code-insights` | `api.bitbucket.org` or your Data Center URL | `findings upload --to bitbucket-cloud` or `bitbucket-dc`, with `BITBUCKET_TOKEN`. A report. |
| `policy-bundle-fetch` | The https `--policy-bundle` URL | `findings fix` GET with optional `ZERO_POLICY_BUNDLE_TOKEN`. Public addresses only. Limit 192 KiB. |
| `central-policy-fetch` | The https `ZERO_POLICY_URL` | Licensed scans, fixes and `policy refresh` GET with `ZERO_POLICY_TOKEN`. No repository data. Limit 512 KiB. |
| `jira-issues` | Jira Cloud or Data Center (`--url` or `JIRA_URL`) | `findings upload --to jira-cloud` or `jira-dc`, with `JIRA_TOKEN`. One issue per open finding. `--dry-run` sends nothing. |
| `bitbucket-pr-review` | `api.bitbucket.org` or your Data Center URL, plus the clone's git remote | `sentinels bitbucket review` or `watch`, or an enabled `bitbucket-pr` trigger, with `BITBUCKET_TOKEN`. Reads PRs, diffs, comments; posts both. |
| `bitbucket-fix-pr` | `api.bitbucket.org` (REST), `bitbucket.org` (git), or your Data Center origin | Fix PR creation and updates. Branch, PR text, reviewers; reads PR status. `--no-pr` avoids publishing. |
| `code-host-fix-status` | GitHub through `gh`, `api.bitbucket.org`, or your Data Center origin | Opening a fix review (30-second cache), refreshing run metrics (at most 20 PRs). Identifiers only. |
| `ha-shared-database` | PostgreSQL in `ZERO_HA_DATABASE_URL` or `ZERO_HA_DATABASE_URL_FILE` | Licensed servers share sessions, jobs, scheduler locks, conversation leases and transcripts. Remote TLS required. |
| `ha-thread-forward` | Another replica of your deployment, at its `ZERO_HA_REPLICA_URL` | When both replicas enable forwarding, the owner receives the browser request, cookies and cluster secret. |
| `findings-server-upload` | `--to`, `--url` or `ZERO_FINDINGS_URL` | `findings upload` and `findings push` send files and repository labels using `ZERO_FINDINGS_API_KEY`. Push includes coverage and retries queued results. |
| `redteam-hub-upload` | `--hub-url` or `ZERO_HUB_URL` | `redteam run --config <file> --upload` uses `ZERO_FINDINGS_API_KEY`. `--hub-workspace` exchanges workspace ID for a batch grant. Sends target, generator, strategy, verdict, judge kind, framework IDs, isolation, fingerprint and ≤500 masked reply characters. Excludes attacks, turns, tool calls, files, traces and config. [red-team results in a hub](/redteam-hub/) |
| `redteam-compliance-countersign` | `--hub-url` or `ZERO_HUB_URL` | `redteam compliance --sign <key> --countersign <run-id>` sends signed `evidence.dsse.json` metadata and run ID. Excludes reports, results, replies and signing keys. |
| `egress-proxy-bash` | Scope-filtered shell destinations | Set `ZERO_EGRESS_SCOPE` (comma-separated) or `ZERO_EGRESS_SCOPE_FILE` (host per line). Bash stops if enforcement fails. The loopback proxy blocks metadata, link-local and out-of-scope hosts. Private and loopback hosts require explicit scope. HTTPS tunnels without inspection. Audits record host, port and decision. Denials print `egress_blocked`. `ZERO_EGRESS_PROXY=off` disables the proxy. |

Tokens and keys go in the Authorization header only (git pushes use your own git credentials).

## Local only

- `dashboard-dev-proxy` and `agent-cli-bridge` use loopback. `local-socket` uses Unix sockets.
- `redteam run --otlp-receive` listens for spans from your app at `127.0.0.1` unless you set `--otlp-host`. It makes no outbound requests.
- `redteam traces score --receive` and `traces watch --receive` use the same receiver with `--host` to override loopback.
- `redteam-web-pages` serves S106 pages and records callbacks on loopback unless `web.host` overrides it.
- `redteam serve` and `redteam setup` access project files via the console API.
- `no-network-matches` parses git commands and PR URLs. License checks also run locally.

`--pull` and model grading make outbound requests. See [Score production traces](/production-traces/).

### Read local diagnostic logs

`0security logs --head 10 --level warn,error --grep timeout` shows the first ten matching redacted entries. Select older files with `0security logs --list`.

- Combine comma-separated `--level` values (`debug`, `info`, `warn`, `error`) with `--grep`.
- `--head` accepts 1 to 10,000 matching lines. Use it without `--lines` or `--follow`.
- `--lines 20 --follow` streams matches until Ctrl-C.

## Keeping this page honest

`pnpm check:egress-inventory` fails when code makes a call missing from `scripts/egress-inventory.json` or this page. Add new call sites to both.
