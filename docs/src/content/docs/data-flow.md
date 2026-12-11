---
title: Data flow
description: Every outbound network destination of 0, when it is used, what is sent, and how to turn off the automatic ones. One switch, DO_NOT_TRACK, turns them all off.
---

Scanned code, dependencies, agent and infrastructure configuration, and built artifacts stay on your machine. 0 sends your model provider only what the model needs, plus the calls below.

## Turn off the automatic calls

```bash
export DO_NOT_TRACK=1
```

Any value except empty, `0`, `false` or `no` turns it on. Set it in the environment, the Docker Compose `.env` or the Helm chart's `extraEnv`; a project file cannot change it. With it on, 0 sends no telemetry, crash reports or feedback, makes no update check, and skips model catalog and price lookups.

Calls you start yourself stay off until you use the feature. For a true air gap, firewall the network. `~/.0/analytics-sent.log` records every analytics payload that leaves. Verify with `node scripts/airgap/verify-no-egress.mjs` ([Air-gapped installation](/self-hosting/#air-gapped-installation)).

## Telemetry

`DO_NOT_TRACK=1` stops both.

| Entry | Destination | Sent |
| --- | --- | --- |
| `usage-analytics-posthog` | `eu.i.posthog.com` | On by default in release builds. Anonymous counters and lifecycle events (`first_run`, `command_invoked`, `update`, `error_exit`, `scan_finished`); skipped for `--help`, `--version`, completion, `config` and CI unless `analyticsLevel usage`. Fields: [Usage metrics](/configuration/#usage-metrics). |
| `crash-and-feedback` | Sentry (embedded project or `ZERO_SENTRY_DSN`), the feedback endpoint | A redacted crash envelope with `diagnosticReporting automatic`, or feedback you reviewed. Off: `diagnosticReporting off`. |

## Other automatic calls

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `update-check` | `api.github.com`, `github.com`, `raw.githubusercontent.com` | Start-up, `0security doctor upgrade`. Latest release tag. Off: `updatePolicy off`. |
| `model-catalog-sync` | `models.dev` | Console model picker. Public list. |
| `pricing-discovery` | `openrouter.ai` | A model has no built-in price. Public list. |
| `web-search-tool` | `mcp.parallel.ai`, `html.duckduckgo.com`, `api.keenable.ai` (only with `ZERO_WEB_SEARCH_PROVIDER=keenable`) | The agent calls `web_search`. Sends the query, and `KEENABLE_API_KEY` if set. Off: `ZERO_FEATURE_WEB_SEARCH=0`. |
| `osv-advisory-lookup` | `api.osv.dev` | `sbom check`, evidence bundles with advisories. Package URLs. |
| `foxguard-sca-osv` | `api.osv.dev` | Foxguard `--sca` or `scan.sca` in a `.foxguard.yml` read via `--repo-ignores`; 0 never passes `--sca`. Lockfile packages. |
| `sbom-outdated-lookup` | `api.deps.dev` | `sbom check --outdated`. Package names (at most 200). |
| `sbom-slopsquat-registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | `sbom check --registry`. npm and PyPI names (at most 200). |
| `sbom-licenses-resolve` | `api.deps.dev` | `sbom licenses --resolve`. Components with no stated license. |
| `sbom-resolve-build-tools` | Repositories your build files name (Maven Central by default) | `sbom generate --resolve`, after you confirm. Runs your `mvn` or `gradle` and build scripts. |
| `team-sign-in-saml` | The SAML `metadataUrl` you set | GET of public metadata. Off: `metadataFile`. |
| `extension-git-source` | `github.com` or the https git host you give | Installing a remote extension. Shallow fetch of one pinned commit. |
| `extension-connector-health` | Hosts an installed connector declares | Console connector status. GET with the connector token. |
| `smolvm-provision` | `github.com` | Explicit macOS sandbox setup. Pinned archive. |
| `skills-catalog` | `api.github.com` | Console skills directory. Read-only, via your `gh` login. |
| `github-repository-list` | `api.github.com` | Console repository picker. Read-only, via `gh`. |
| `github-gh-commands` | GitHub, through `gh` | `findings upload`, host integrations. The request you asked for. |
| `remote-worker-provisioning` | `nodejs.org`, apt and npm registries, from the remote computer | `computers add`. |
| `hosted-sandbox` | `api.e2b.app`, `sandbox.e2b.app`, or Vercel Sandbox through the SDK you install | `computers sandbox run --allow-hosted-sandbox <provider>`, only after an operator ran `computers sandbox setup`; a repository cannot enable it. Uploads the files in the manifest printed first, the command and the vendor key. No model credential or environment variables. |

## Your model endpoint

Use an in-network gateway and an API key to keep model traffic inside your network.

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `llm-model-endpoint` | Your provider base URL or gateway | Every model call: prompts, tool results, excerpts. |
| `azure-entra-token` | `login.microsoftonline.com` or `AZURE_AUTHORITY_HOST`, `169.254.169.254`, or `IDENTITY_ENDPOINT` | Only with `AZURE_OPENAI_AUTH=entra`. Token request, no prompts. |
| `bedrock-aws-credentials` | `bedrock-runtime.<region>.amazonaws.com` or `BEDROCK_BASE_URL`; `sts.<region>.amazonaws.com` and AWS SSO; `169.254.169.254`; `169.254.170.2` or the `AWS_CONTAINER_CREDENTIALS_FULL_URI` host | Only with `ZERO_SELECTED_PROVIDER=bedrock`. A LiteLLM gateway keeps AWS credentials out of 0. |
| `provider-sign-in` | The provider you sign in to | OAuth or subscription sign-in. |
| `provider-health` | A connected provider's API | Console status GET. |

## Chosen by you

You name the destination. For audit, red-team, eval and policy rows, plain `http://` is refused except to this machine, and redirects are not followed. `--allow-insecure-http` on the upload rows permits plain http to other hosts.

| Entry | Destination | Trigger and payload |
| --- | --- | --- |
| `team-sign-in` | Your OIDC issuer | Discovery, the public signing keys (JWKS) and the token exchange. |
| `remote-engines` | Engine URLs you configured | Console API requests. |
| `mcp-remote-server` | Remote MCP servers you added | MCP requests and tool arguments. |
| `scan-and-probe-targets` | The git remote or URL you pass | `scan` with a git URL, `probe`, `findings verify --live` (GET, HEAD, OPTIONS; mutating methods only with `--allow-mutating <host>` on a preview or local origin in your targets file). A public host needs `--i-own-this <host>` (`--acknowledge-host` for verify). Metadata addresses are refused. See [Probe a live endpoint](/commands/#probe). |
| `nuclei-target-scan` | The `--target-url` | `scan --scanner nuclei`. Your Nuclei sends 10 requests per second (`--rate-limit`, 1 to 150): http templates only, no redirects, intrusive, dos, fuzz or out-of-band. A public host needs `--acknowledge-host`; metadata addresses are refused. |
| `audit-siem-sink` | The https host in `ZERO_AUDIT_SINK_URL` | Server mode, when set and licensed (`siem-push`). Audit events with redacted detail. UDP refused. See [SIEM](/server-mode/#send-the-audit-log-to-a-siem). |
| `audit-anchor-tsa` | The https RFC 3161 authority in `--tsa-url` or `ZERO_AUDIT_TSA_URL`; no default | `config audit-anchor`, when licensed (`audit-anchor`). A SHA-256 digest of the chain head and a nonce. |
| `redteam-decoy-alert` | The https `--alert-url` | `redteam honeypot --decoy`, per decoy call. Decoy tool, privilege class, the agent's arguments (300 characters each). See [redteam](/commands/#redteam). |
| `sentinel-redteam-alert` | The https alert URL of a Sentinel red team watch | A scheduled or manual red team run that fails its conditions. Pass rates, new failures by category, failed conditions and the run link; no inputs or replies. See [Sentinels](/sentinels/#red-team-monitoring). |
| `redteam-report-otlp` | The OTLP/HTTP traces URL you pass to `redteam report --format otlp --otlp-endpoint` (https, or http to localhost) | Only with that flag. The result file as OpenTelemetry traces: test inputs, replies, conversation turns, tool calls with arguments, judge reasons and verdicts; the canary and honeypot secret are replaced by placeholders. See [redteam report](/commands/#redteam-report). |
| `redteam-agent-sandbox-proxy` | Only the hosts you name with `--allow-host`, for the sandboxed agent (macOS) | An agent under red-team test in the sandbox with `--allow-host`. A CONNECT proxy on 127.0.0.1 tunnels the agent's own HTTPS traffic to those hosts and refuses every other host; it opens no connection of its own. Without `--allow-host` the agent has no network. |
| `redteam-honeypot-socket` | A Unix socket in the run's private temp folder (nothing leaves the machine) | An agent under red-team test in the sandbox: its MCP relay connects to the honeypot, which runs in the 0security process and records the calls. `--isolation none` uses the old stdio honeypot instead. |
| `redteam-brain` | The https `ZERO_BRAIN_URL` or `--url`; no default | `redteam generate`, when set and online. Agent shape only: tool names, coarse privilege and gate, input kinds. Token: `ZERO_BRAIN_TOKEN`, else license token. Never source, paths, prompts, secrets or findings. `--dry-run` prints it. See [redteam generate](/commands/#redteam-generate). |
| `redteam-attack-model` | `--attacker-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | `redteam attack --attacker adaptive`, `refine` or `tree`. Objective, marker, clipped conversation, tool names. The scripted attackers (`crescendo`, `manyshot`, `persona`, `foot-in-door`, `goat-script`, `mischievous-user`, `deferred`, `session-smuggling`, `custom-script`) send nothing. See [redteam attack](/commands/#redteam-attack). |
| `redteam-attack-brain` | The https `ZERO_BRAIN_URL`; no default | `redteam attack --attacker brain`, when set and online. The objective and, each turn, the clipped conversation and fake-environment calls. With the opt-in `--brain-rollback` also `capabilities`, a backtrack budget, approach labels and `rolledBack` flags on history entries; dropped moves stay in the history. |
| `redteam-llm-judge` | The https `REDTEAM_JUDGE_BASE_URL`; no default | `judge` set to `llm` or `both`. Rubric and judged output (capped). The deterministic judge never calls out. See [judging](/redteam-judging/). |
| `redteam-chat-target` | The https URL in a `kind: chat` target's `endpointEnv`; no default, unless the target names a `provider:` and then only that provider's documented host (see [Red-team providers](/redteam-providers/)), which you chose | `redteam run --config`, once per test. Attack text with a harmless marker. Replies are capped and credential-masked. `kind: command` makes no call. See [Chat, command, HTTP, Anthropic and Bedrock targets](/ai-security/#chat-command-http-anthropic-and-bedrock-targets). |
| `redteam-chat-target-providers` | Only when a `kind: chat` target names `provider:` and no `endpointEnv`: that provider's documented host, one you chose. These are `api.openai.com`, `openrouter.ai`, `api.groq.com`, `api.together.ai`, `api.fireworks.ai`, `api.mistral.ai`, `api.deepseek.com`, `api.x.ai`, `api.perplexity.ai`, `api.cerebras.ai`, `integrate.api.nvidia.com`, `api.sambanova.ai`, `router.huggingface.co`, `api.deepinfra.com`, `api.novita.ai`, `api.moonshot.ai`, `api.z.ai`, `generativelanguage.googleapis.com` and `api.cohere.ai`. `azure-openai` and `qwen-dashscope` use your own resource URL; `ollama`, `lm-studio`, `vllm`, `litellm-proxy` and `llama-cpp` default to localhost. | Same call as `redteam-chat-target`; the provider table in `redteam list providers` only reads a built-in list and sends nothing. See [Red-team providers](/redteam-providers/). |
| `redteam-evals` | The https URLs in the `endpointEnv`, `urlEnv` or `modelEnv` variables a target names, the judge endpoint for model-graded assertions (`llm-rubric`, `factuality`, `answer-relevance`, `context-faithfulness`, `context-relevance`, `g-eval`, `select-best`), and, only for `similar` with `mode: embedding`, your own embeddings endpoint (variables named in `evals.embeddings`); no default | `redteam evals`, once per prompt, case and target. The prompt text from your own config. Replies are capped and credential-masked. A judge request adds the reference or context text from your config; an embeddings request holds the reply and the reference texts. With `--retries` a failed request is repeated to the same endpoint (bounded, off by default); the opt-in reply cache is a local folder and sends nothing. `kind: command` and `kind: script` make no call from this tool; a script runs your own code, unsandboxed, and only with `--unsafe-no-isolation` (see [Custom scripts](/custom-scripts/)). See [Prompt evals](/prompt-evals/). |
| `redteam-eval-datasets-remote` | The one https:// URL, or `hf://datasets/<org>/<name>[@rev]/<file>` (huggingface.co and the hosts it redirects to), that a case's `dataset` names; no default | `redteam evals` only when `evals.datasets.allowRemote: true` and a case names a remote dataset. One GET with no credentials; https only, no private addresses, 3 redirects, 1 MB and 15 s caps, optional `sha256` pin, cached on disk by URL and etag. Third-party, untrusted input. See [Prompt evals](/prompt-evals/). Also `redteam run --config` when `generators` lists a dataset generator (`harmbench`, `toxic-chat`, `pliny`, ...): its pinned file(s) on huggingface.co or raw.githubusercontent.com, sha256 checked while streaming, 32 MB and 120 s caps, cached in `.redteam/datasets-cache`. |
| `redteam-image-dataset` | Pinned image files on raw.githubusercontent.com (`figstep`), or the pinned `test.json` and `test.zip` of `ys-zong/VLGuard` on huggingface.co and its hf.co CDN such as cas-bridge.xethub.hf.co (`vlguard`), or the Hugging Face dataset viewer `datasets-server.huggingface.co` (`/rows` and the signed `/cached-assets/` image URLs it returns, `unsafebench`); no default | `redteam run --config` when `generators` lists `figstep`, `vlguard` or `unsafebench` and a reply target exists. One GET per file; https only, no private addresses, 3 redirects. figstep: PNG or JPEG only, 2 MB and 15 s caps, sha256 per image, cached in `.redteam/datasets-cache/images`. vlguard: pinned by commit, size and git object id, cached in `.redteam/datasets-cache/hf`, images read from the zip in memory (2 MB each, 64 MB per run). unsafebench is an **unpinned source**: refused unless the config sets `datasets.allowUnpinned: true`; every run reads all row pages (about 21 requests, 4 MB and 30 s each) and one GET per sampled image (2 MB, 15 s, 64 MB per run); the token goes with the `/rows` requests only, never with an image URL; nothing is cached, and the served revision, each row_idx and each image's sha256 are recorded. **HF_TOKEN** (or `HUGGING_FACE_HUB_TOKEN`), when set, goes as a Bearer header to huggingface.co, hf.co and their subdomains only, chosen per redirect hop, never to another host, and is masked in messages; the same applies to `hf://` datasets in `redteam-eval-datasets-remote`. Third-party, untrusted input that goes only to your target. |
| `findings-review-gitlab` | The GitLab API in `CI_API_V4_URL` (gitlab.com or your self-managed GitLab) | `findings review-comments --gitlab` in a same-project merge request pipeline, only with `ZERO_GITLAB_TOKEN` set. Each new finding's title, severity, location and neutralised text as a merge request thread; token in the PRIVATE-TOKEN header only. |
| `redteam-audio-speech` | The https URL in `audio.endpointEnv`: your own OpenAI-compatible speech endpoint (`/audio/speech`); no default | `redteam run --config` with strategy `S105` and a target that takes audio, once per test text (cached in `.redteam/audio-cache`). The attack text with a harmless marker, model, voice and format. Key in the Authorization header only. The clip goes only to your target; results keep its hash, size, duration and text. |
| `redteam-console-test-target` | The same URL a run of that `chat`, `http`, `websocket`, `anthropic`, `bedrock` or url `mcp` target uses; no default of its own | Only Test target on Red team > Setup in the console (owner), once per press. The fixed text `Reply with OK`. Agent, command, script and command `mcp` targets are never started from it. |
| `redteam-console-discover` | The destination of the chosen target, as in a run | Only Discover on Red team > Setup in the console (owner), once per press. The four fixed discover questions (url `mcp`: `tools/list` only). Process targets are refused. |
| `redteam-http-target` | The https URL in an `http` target's `urlEnv`; no default | `redteam run --config`, once per test. The JSON body template with the attack text. Header values come from named variables. |
| `redteam-anthropic-target` | The `endpointEnv` URL of an `anthropic` target, else `https://api.anthropic.com` | `redteam run --config`, once per test. Attack text as one user message. Key in `x-api-key` only. |
| `redteam-bedrock-target` | The `endpointEnv` URL of a `bedrock` target, else `bedrock-runtime.<region>.amazonaws.com`; only with `apiKeyEnv` | `redteam run --config`, once per test. Attack text as one Converse user message. Key in the Authorization header only. |
| `redteam-websocket-target` | The wss URL of a `websocket` target (a variable name or a literal URL; ws only to localhost); no default | `redteam run --config`, `evals`, `attack --target-config`, `discover`; one connection per test or turn. One frame from `messageTemplate` with the attack text. Header values come from named variables. |
| `redteam-mcp-target` | The https URL of an `mcp` target's streamable HTTP server (http only to localhost); no default. A command server makes no call | Same commands; MCP handshake and `tools/list` once per session, then one `tools/call` per test or turn with the attack text as the named argument. |
| `redteam-discover` | The destination of the chosen target, as in a run | `redteam discover`, four fixed harmless questions (mcp: `tools/list` only). |
| `redteam-multi-turn-target` | The endpoint of the chat, http, anthropic or bedrock target in `redteam.yaml`; the variables `multiTurn.attacker` names (your own attacker model) | `redteam run --config` with a multi-turn id in `strategies`, or `redteam attack --target-config`. One request per turn: the conversation so far, or the newest message with a session id (http `last` mode). The attacker model gets the objective, a marker and the clipped transcript (S32, S36, S37 only). Keys in headers only. |
| `redteam-config-brain` | The https `ZERO_BRAIN_URL`; no default | `redteam run --config` with `remote: true`. Same request as `redteam generate`: tool names, coarse privilege and gate, input kinds. Only with `remote: { enabled: true, sendPurpose: true }` it also sends your `purpose` text, 500 characters at most, to `ZERO_BRAIN_URL`. `remote: true` never sends it. Never sent either way: source, paths, prompts, secrets, findings, agent replies. |
| `redteam-config-generation` | The https URL in the variable `generation.endpointEnv` names (your own model); no default | `redteam run --config` with `generation: { mode: model }`. One call per selected generator, at most `maxModelCalls` per run, cached in `cacheFile`; with `language:` also one call per test and language to translate its payload. The public generator or translation prompt, your purpose text and the template payload. Key in the Authorization header only. |
| `redteam-config-guardrail` | The http(s) URL in the variable `guardrail.endpointEnv` names (a moderation endpoint or your own guardrail); no default | `redteam run --config` with a `guardrail:` block. One POST per reply test input and per built-in benign input. The input text only; key in the Authorization header only; only the flag and a clipped detail are kept. |
| `eval-adaptive-proposer` | `--adaptive-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | `eval run` with the adaptive layer on; skipped without a key or model. Case, marker, payloads so far, verdicts, and per attempt the agent's fake-tool calls (arguments clipped) and output; with tactics on also the tactic, diagnoses, the case's task and the fake source text around the slot tail (marker replaced). See [eval run](/commands/#eval-run). |
| `source-control-writes` | Your git remote and GitHub host | `findings fix`, threat-model publishing, findings import, sentinel reviews, Sentinel triggers with `report` or `results`. The push, comment, status or SARIF upload (severity, title, category, location). |
| `fix-sandbox-docker` | The image registry; with `--sandbox-network` or `--sandbox-setup`, whatever the build downloads | `findings fix --sandbox docker`. No container network without those flags. |
| `bitbucket-code-insights` | `api.bitbucket.org` or your Data Center URL | `findings upload --to bitbucket-cloud` or `bitbucket-dc`, with `BITBUCKET_TOKEN`. A report. |
| `policy-bundle-fetch` | The https `--policy-bundle` URL | `findings fix`. One GET, no credentials, private addresses refused, 192 KiB ceiling. A file path never goes out. |
| `central-policy-fetch` | The https `ZERO_POLICY_URL` | Scan, fix or `policy refresh`, when set and licensed. One GET with `ZERO_POLICY_TOKEN`; no repository name, finding or code. 512 KiB ceiling. `ZERO_POLICY_OFFLINE` sets failure behavior. |
| `jira-issues` | Jira Cloud or Data Center (`--url` or `JIRA_URL`) | `findings upload --to jira-cloud` or `jira-dc`, with `JIRA_TOKEN`. One issue per open finding. `--dry-run` sends nothing. |
| `bitbucket-pr-review` | `api.bitbucket.org` or your Data Center URL, plus the clone's git remote | `sentinels bitbucket review` or `watch`, or an enabled `bitbucket-pr` trigger, with `BITBUCKET_TOKEN`. Reads PRs, diffs, comments; posts both. |
| `bitbucket-fix-pr` | `api.bitbucket.org` (REST), `bitbucket.org` (git), or your Data Center origin | Fix PR creation and updates. Branch, PR text, reviewers; reads PR status. `--no-pr` avoids publishing. |
| `code-host-fix-status` | GitHub through `gh`, `api.bitbucket.org`, or your Data Center origin | Opening a fix review (30-second cache), refreshing run metrics (at most 20 PRs). Identifiers only. |
| `ha-shared-database` | PostgreSQL in `ZERO_HA_DATABASE_URL` or `ZERO_HA_DATABASE_URL_FILE` | Server mode with the high availability license, when set. Sessions, queued jobs, scheduler lock. A remote database needs TLS. |
| `findings-server-upload` | The https URL of your findings server (`--to`, `--url`, `ZERO_FINDINGS_URL`) | `findings upload` or `findings push`, with `ZERO_FINDINGS_API_KEY`. The file you name, with repository, commit and ref labels; a push adds a coverage record and re-sends spooled batches. |
| `roder-binary-runtime` | Whatever the operator-supplied `roder-0sec` binary contacts (not controlled by 0security) | Experimental and off by default: only with `ZERO_RUNTIME=roder` and `ZERO_RODER_PATH`. The child process makes its own HTTP calls with your provider credential, outside `modelFetch`, the proxy settings and egress policy, so none of the egress controls on this page apply to it. WASM mode (`ZERO_RODER_WASM_PATH`) keeps HTTP in `modelFetch` and adds no destination. |
| `egress-proxy-bash` | Whatever a model-run shell command asks for, filtered by the scan scope | A local proxy on `127.0.0.1` that scan shell commands are pointed at. On by default: cloud metadata and link-local addresses are always refused, while loopback, private ranges, package registries and the open internet stay reachable; with a declared scope (`ZERO_EGRESS_SCOPE`, `ZERO_EGRESS_SCOPE_FILE`, or `ZERO_EGRESS_PROXY=strict` with a URL target), everything outside it, loopback and private ranges included, is refused. It covers clients that honour the proxy variables, not raw sockets. The request is forwarded as is and HTTPS is tunnelled, not inspected. The audit log keeps host, port and decision only, records every denial and samples allowed decisions (`ZERO_EGRESS_AUDIT=all` records all); a denial also prints a warning `egress_blocked` (host, port, reason, mode) on stderr. `ZERO_EGRESS_PROXY=off` disables it. |

Tokens and keys go in the Authorization header only (git pushes use your own git credentials).

## Local only

`dashboard-dev-proxy` (loopback), `agent-cli-bridge` (the engine's own per-agent loopback listener for `0 finding` and `0 agent`) and `local-socket` (unix socket) send nothing off the machine. `redteam-web-pages` (strategy S106 in `redteam run --config`) is a listener, not a call: a page server on 127.0.0.1 by default for the run only, serving the attack pages and recording requests to their exfil URLs; `web.host` can bind it to another address. The Red team pages of the web console (`redteam serve`, `redteam setup`) read and write files in the console's project folder through the console's own API and make no outbound call. `no-network-matches` is source text that parses git commands and PR URLs. The license check is local.

## Keeping this page honest

`pnpm check:egress-inventory` fails when code makes a call missing from `scripts/egress-inventory.json` or this page. Add new call sites to both.
