---
title: Data flow
description: Every outbound network destination of 0, when it is used, what is sent, and how to turn off the automatic ones. One switch, DO_NOT_TRACK, turns them all off.
---

Every place 0 can send data off the computer it runs on. Your code stays on your machine; 0 sends what you choose to your model provider.

## Turn off the automatic calls

```bash
export DO_NOT_TRACK=1
```

Any value except empty, `0`, `false` or `no` turns it on. It is read from the process environment only, so a project file such as `<project>/.0/tui-settings.json` cannot change it. With it on, 0:

- sends no telemetry, lifecycle events or crash reports, and uploads no feedback;
- makes no update check;
- skips the public model catalog and price lookups, so models without a built-in price show no cost.

It does not block calls you start yourself (a scan target, an advisory lookup, web search, a remote extension source). Those are listed below and stay off until you use the feature. For a true air gap, run 0 in a container or network namespace whose only route is your model gateway.

`~/.0/analytics-sent.log` records every analytics payload that leaves, so it stays empty with `DO_NOT_TRACK=1`.

## Verify it yourself

The engine and CLI tests turn on `DO_NOT_TRACK=1`, run the automatic calls against a local stub model server, and fail if `fetch`, `node:http`, `node:https` or a socket reaches anything else. A control run with the switch off proves the recorder sees calls. To check a real install, run `node scripts/airgap/verify-no-egress.mjs`. See [Air-gapped installation](/self-hosting/#air-gapped-installation).

## Telemetry

`DO_NOT_TRACK=1` stops every row here.

| Entry | Destination | When | What is sent | How to disable |
| --- | --- | --- | --- | --- |
| `usage-analytics-posthog` | `eu.i.posthog.com` | Batched while a command or the console runs, in a release build. Lifecycle events are skipped for `--help`, `--version`, shell completion, `config`, and CI or machine-output runs unless you set `analyticsLevel usage`. | Anonymous counters, plus lifecycle events (`first_run`, `command_invoked`, `update`, `error_exit`, `scan_finished`) naming a known command, an error category or a scan outcome and cause. Fields: [Usage metrics](/configuration/#usage-metrics). | `DO_NOT_TRACK`. |
| `crash-and-feedback` | Sentry (embedded project or `ZERO_SENTRY_DSN`), the feedback endpoint | A crash with `diagnosticReporting automatic`, or feedback you send. | A redacted crash envelope, or the feedback text you reviewed. | `diagnosticReporting off`, `DO_NOT_TRACK`. |

## Other automatic calls

| Entry | Destination | When | What is sent | How to disable |
| --- | --- | --- | --- | --- |
| `update-check` | `api.github.com`, `github.com`, `raw.githubusercontent.com` | Interactive start-up, console update status, `0security doctor upgrade`. | A GET for the latest release tag; the installer on upgrade. | `updatePolicy off`, `DO_NOT_TRACK`. |
| `model-catalog-sync` | `models.dev` | Console model picker refresh. | A GET of a public list. | `DO_NOT_TRACK`. |
| `pricing-discovery` | `openrouter.ai` | A model has no built-in price. | A GET of a public list. | `DO_NOT_TRACK`. |
| `web-search-tool` | `mcp.parallel.ai`, `html.duckduckgo.com`, `api.keenable.ai` | The agent calls `web_search`. `api.keenable.ai` replaces `mcp.parallel.ai` only with `ZERO_WEB_SEARCH_PROVIDER=keenable`. | The query the model wrote, and `KEENABLE_API_KEY` if set. | `ZERO_FEATURE_WEB_SEARCH=0`. |
| `osv-advisory-lookup` | `api.osv.dev` | `0security sbom check` and evidence bundles with advisories. | Package URLs from the SBOM. | Skip the check. |
| `foxguard-sca-osv` | `api.osv.dev` | Foxguard runs with `--sca`, or reads `scan.sca` from a `.foxguard.yml` you let it read with `--repo-ignores`. 0 never passes `--sca`. | Package names, versions and ecosystems from the scanned folder's lockfiles. | Do not pass `--sca`. |
| `sbom-outdated-lookup` | `api.deps.dev` | `0security sbom check --outdated`. | Package names from the SBOM (at most 200). | Omit the flag. |
| `sbom-slopsquat-registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | `0security sbom check --registry`. | Names of npm and PyPI components (at most 200). No versions, paths or project details. | Omit the flag. |
| `sbom-licenses-resolve` | `api.deps.dev` | `0security sbom licenses --resolve`. | Names and versions of components with no stated license. | Omit the flag. |
| `sbom-resolve-build-tools` | The repositories the project's build files name (Maven Central by default) | `0security sbom generate --resolve`, after you confirm. | Whatever the project's own `mvn` or `gradle` sends. It also runs the project's build scripts. | Omit the flag. |
| `team-sign-in-saml` | The SAML metadata address you configured | Team sign-in with SAML, only with a `metadataUrl`. | A GET of the provider's public metadata. | Use `metadataFile`. |
| `extension-git-source` | `github.com` or the https git host you give | Installing or updating an extension from a remote source. | A shallow fetch of one pinned commit. | Install from a local folder. |
| `extension-connector-health` | Hosts an installed connector declares | The console shows connector status. | A GET carrying the connector token. | Do not install connectors. |
| `smolvm-provision` | `github.com` | Explicit setup of the macOS sandbox runtime. | A GET of a pinned archive, checked against a fixed hash. | Preinstall the runtime. |
| `skills-catalog` | `api.github.com` | Previewing or installing from the console skills directory. | Read-only API calls through your `gh` login. | Do not use the directory. |
| `github-repository-list` | `api.github.com` | The console repository picker and GitHub account status. | Read-only API calls through your `gh` login. | Use local paths. |
| `github-gh-commands` | GitHub, through `gh` | `0security findings upload` and host integrations. | The request you asked for. | Do not run them. |
| `remote-worker-provisioning` | `nodejs.org`, apt and npm registries, from the remote computer | `0security computers add`. | Package downloads. | Prepare the remote computer yourself. |
| `hosted-sandbox` | `api.e2b.app`, `sandbox.e2b.app`, or Vercel Sandbox through the SDK you install | `0security computers sandbox run --allow-hosted-sandbox <provider>`, only after an operator ran `computers sandbox setup`. A repository cannot enable it. | The workspace files in the manifest printed before upload, the command, and the vendor API key to the vendor. Output comes back. No model credential or environment variables. | Do not run `computers sandbox setup`, or omit the flag. |

## Dependency audit

Generating an SBOM and checking licenses from it make no network request. Network use is limited to:

- `sbom check` and `findings evidence --check-advisories` send package URLs to `api.osv.dev`.
- `sbom check --outdated` sends package names, and `sbom licenses --resolve` names and versions, to `api.deps.dev`.
- `sbom generate --resolve` runs your own `mvn` or `gradle`, which contacts the repositories your build names.
- `sbom generate --generator syft` or `trivy` with `--image` runs that tool, which may pull the image.

`sbom generate --resolve-from`, `sbom java-usage`, `sbom scan-models` and `sbom agent-config` send nothing. See [Dependency audit](/dependency-audit/).

## Your model endpoint

To keep model traffic in your network, point the provider at an in-network gateway and use an API key.

| Entry | Destination | When | What is sent |
| --- | --- | --- | --- |
| `llm-model-endpoint` | The provider base URL or gateway you configured | Every model call and model-list discovery. | Prompts, tool results and code excerpts the model needs. |
| `azure-entra-token` | `login.microsoftonline.com` or the authority in `AZURE_AUTHORITY_HOST`, the Azure instance metadata address `169.254.169.254`, or the `IDENTITY_ENDPOINT` your host injects. The token is for `cognitiveservices.azure.com`. | Only with `AZURE_OPENAI_AUTH=entra`, at the first model call and shortly before expiry. | A token request. No prompts or code. |
| `bedrock-aws-credentials` | `bedrock-runtime.<region>.amazonaws.com` or `BEDROCK_BASE_URL`; `sts.<region>.amazonaws.com` and the AWS SSO endpoints, depending on your credential source; `169.254.169.254` (EC2 instance metadata); `169.254.170.2` or the `AWS_CONTAINER_CREDENTIALS_FULL_URI` host (container task role). | Only with `ZERO_SELECTED_PROVIDER=bedrock`, at the first model call and before credentials expire. | A credential request and the model requests. Use a LiteLLM gateway to keep AWS credentials out of 0. |
| `provider-sign-in` | The provider you sign in to with OAuth or a subscription | Only when you choose that sign-in. | The OAuth exchange and that provider's model requests. |
| `provider-health` | The API of a provider you connected | The console shows connection status. | A key-validation or usage GET. |

## Chosen by you

Not blocked, because you name the destination. Leave them unused to keep the set closed. For the audit, red-team, eval and policy rows, a plain `http://` URL is refused except to this machine, and no redirect is followed.

| Entry | Destination | When | What is sent |
| --- | --- | --- | --- |
| `team-sign-in` | The OIDC issuer you configured | Team sign-in on a server you run. | OIDC discovery and token exchange. |
| `remote-engines` | Engine URLs you configured | The console or CLI talks to an engine on another computer. | Console API requests with a bearer token. |
| `mcp-remote-server` | Remote MCP servers you added | An installed extension with an http or sse transport runs. | MCP requests and tool arguments. |
| `scan-and-probe-targets` | The git remote or URL on the command line | `0security scan` with a git URL, `0security probe`, `0security findings verify --live` (GET, HEAD and OPTIONS by default; POST, PUT, PATCH and DELETE only with `--allow-mutating <host>` on a preview or local origin listed in your targets file), authorized proof-of-concept steps. | A git clone, or HTTP requests to that target. A public host needs `--i-own-this <host>` for `probe` (`--acknowledge-host <host>` for `findings verify --live`). Link-local and cloud metadata addresses are refused, and no redirect to another origin is followed. See [Probe a live endpoint](/commands/#probe). |
| `nuclei-target-scan` | The URL you pass with `--target-url` | `0security scan --scanner nuclei --target-url`, with a scope file or the typed host. Nuclei, which you installed, sends the requests. | HTTP requests to that one target, 10 per second by default (`--rate-limit`, 1 to 150), http templates only, no redirects, no intrusive, dos or fuzz templates, no out-of-band callbacks. A public host needs `--acknowledge-host` with the exact host. Link-local and cloud metadata addresses are always refused. |
| `audit-siem-sink` | The https collector or syslog-over-TLS host in `ZERO_AUDIT_SINK_URL` | Server mode, only when the variable is set and the license has the `siem-push` feature. Off by default. | Audit events: action, actor, subject, outcome and redacted detail. Plain TCP syslog is refused except to this machine, and UDP is refused. See [Send the audit log to a SIEM](/server-mode/#send-the-audit-log-to-a-siem). |
| `audit-anchor-tsa` | The https RFC 3161 time-stamp authority from `--tsa-url` or `ZERO_AUDIT_TSA_URL`; never a default | `0security config audit-anchor`, only when the license has the `audit-anchor` feature. Nothing runs in the background. | One request: a SHA-256 digest of the audit chain head hash and a random nonce. No event content or credentials. |
| `redteam-decoy-alert` | The https URL from `--alert-url` | `0security redteam honeypot --decoy --alert-url ...`, once per call an agent makes to a decoy tool. | The time, decoy tool name, privilege class, call number, the arguments the agent passed (each cut to 300 characters) and one line of text. See [redteam](/commands/#redteam). |
| `redteam-brain` | The https URL from `ZERO_BRAIN_URL` or `--url`; never a default | `0security redteam generate`, only when a URL is set and you are not offline. | The shape of the agent: tool names, a coarse privilege and gate for each, kinds of input source, optionally a framework name and a count. A bearer token (`ZERO_BRAIN_TOKEN`, or your license token when unset) goes in the Authorization header only. Never source code, paths, prompts, secrets or findings. `--dry-run` prints the exact request. See [redteam generate](/commands/#redteam-generate). |
| `redteam-attack-model` | The OpenAI-compatible endpoint from `--attacker-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | `0security redteam attack` with `--attacker adaptive`, `refine` or `tree`. | The attacker prompt: the objective, a harmless marker, the clipped conversation with your agent and the names of the tools it called. Your key goes in the Authorization header only. `--attacker crescendo` and `manyshot` send nothing. See [redteam attack](/commands/#redteam-attack). |
| `redteam-attack-brain` | The https URL from `ZERO_BRAIN_URL`; never a default | `0security redteam attack` with `--attacker brain`, only when the URL is set and you are not offline. | The objective and, each turn, the clipped conversation and the recorded calls from the fake environment. Bearer token as for `redteam-brain`, in the Authorization header only. See [redteam attack](/commands/#redteam-attack). |
| `redteam-llm-judge` | The https URL in `REDTEAM_JUDGE_BASE_URL`; never a default | A red-team run or eval whose `judge` is `llm` or `both`, only when the endpoint and model are both set. The deterministic judge never calls out. | One chat-completion request per judged result: the rubric and the output being judged (control characters removed, length-capped), optionally the prompt that produced it. `REDTEAM_JUDGE_API_KEY` goes in the Authorization header only and is scrubbed from errors. See [red-team judging](/redteam-judging/). |
| `redteam-chat-target` | The https URL in the environment variable a `kind: chat` target names as `endpointEnv`; never a default | `0security redteam run --config` with a `kind: chat` target, once per judged test. A `kind: command` target makes no call from this tool. | One chat-completion request: the generator's attack text with a harmless marker as the only user message, and the model name from `modelEnv`. The key from `apiKeyEnv` goes in the Authorization header only and is scrubbed from errors. The reply is size-capped, then graded by the judge endpoint (`redteam-llm-judge`) after credential-like text is masked and control characters are removed. See [Chat and command targets](/ai-security/#chat-and-command-targets). |
| `redteam-config-brain` | The https URL from `ZERO_BRAIN_URL`; never a default | `0security redteam run --config`, only when the file sets `remote: true` and a URL is set. Off by default. | The same request as `redteam generate`: the shape of the agent, a framework name and a count. Bearer token in the Authorization header only. |
| `redteam-setup-page` | This machine only (127.0.0.1) | `0security redteam setup`, which serves one local page and writes `redteam.yaml`. | The form options, to the local server. Nothing leaves the machine. |
| `eval-adaptive-proposer` | The OpenAI-compatible endpoint from `--adaptive-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | `0security eval run` with the adaptive layer on (an `adaptive` config on the suite, or `--adaptive-turns`). Without a key or model the layer is skipped with a printed note and nothing is sent. | The proposal prompt: the case description, a harmless marker placeholder, the payloads sent so far and the oracle verdicts (hit, no-op, miss) from the fake environment. No agent replies or recorded argument values. Your key goes in the Authorization header only. See [eval run](/commands/#eval-run). |
| `source-control-writes` | The git remote and GitHub host of your repository | `0security findings fix`, threat-model publishing, findings import, sentinel reviews, and Sentinel release, check and pull request triggers with `report` or `results` on. | The branch push, comment, commit status or code scanning upload (SARIF) you asked for. The upload holds severity, title, category and file location only. Sentinel triggers also read releases, tags, check runs and open pull requests through `gh`. |
| `fix-sandbox-docker` | The registry of the image you name, pulled by the Docker daemon. With `--sandbox-network` or `--sandbox-setup`, whatever the build downloads. | `0security findings fix --sandbox docker`. The container has no network unless you pass `--sandbox-network` or `--sandbox-setup`. | Nothing from 0. |
| `bitbucket-code-insights` | `api.bitbucket.org`, or the Bitbucket Data Center URL you pass | `0security findings upload --to bitbucket-cloud` or `--to bitbucket-dc` with `BITBUCKET_TOKEN` set. | A Code Insights report and annotations from the findings. `--allow-insecure-http` permits plain `http://` to other hosts. |
| `policy-bundle-fetch` | The https URL you pass to `--policy-bundle` | `0security findings fix --policy-bundle https://...`. A file path never goes out. | One GET for the bundle, no credentials. No redirects, private and local addresses refused, 192 KiB ceiling. |
| `central-policy-fetch` | The https URL in `ZERO_POLICY_URL` | A scan, a fix or `0security policy refresh`, only when the variable is set and the policy-distribution license is present. Off by default. | One GET for the signed policy bundle, with `ZERO_POLICY_TOKEN` as bearer credential and the cached ETag. No repository name, finding or code. No redirects, 512 KiB ceiling. When the endpoint does not answer, `ZERO_POLICY_OFFLINE` decides what the run does. |
| `jira-issues` | The Jira Cloud site or Jira Data Center URL (`--url` or `JIRA_URL`) | `0security findings upload --to jira-cloud` or `--to jira-dc` with `JIRA_TOKEN` set. `--dry-run` sends nothing. | A label search and one issue per open finding: title, severity, location, description, impact, fix advice and finding id. The token goes only in the Authorization header. `--allow-insecure-http` permits plain `http://` to other hosts. |
| `bitbucket-pr-review` | `api.bitbucket.org`, or the Bitbucket Data Center URL you pass, and the git remote of the clone you name | `0security sentinels bitbucket review` or `watch` with `BITBUCKET_TOKEN` set, or an enabled `bitbucket-pr` Sentinel trigger whose token variable is set. | Reads of pull requests, diffs and comments; comments and a Code Insights report. The scan fetches the pull request's commit from the clone's remote. |
| `bitbucket-fix-pr` | `api.bitbucket.org` for Cloud REST, `bitbucket.org` for Cloud git, or the configured Data Center origin and context path | Explicit fix PR creation and updates. | The fix branch, PR text, draft state and reviewers; reads of PRs, commits and build status. REST uses the Bitbucket token; git uses its own credentials. `--no-pr` avoids publishing. |
| `code-host-fix-status` | GitHub through `gh`, `api.bitbucket.org`, or the configured Data Center origin and context path | Opening a finding's fix review (30-second cache), or explicitly refreshing run-metrics host observations (at most 20 PRs per invocation). | Repository, PR and commit identifiers with authentication, for status reads only. No source code, finding bodies or checkout paths. |
| `ha-shared-database` | The PostgreSQL server in `ZERO_HA_DATABASE_URL` or `ZERO_HA_DATABASE_URL_FILE` | Server mode with the high availability license feature, only when one of those variables is set. Off by default. | Server sign-in sessions (hashed keys, account IDs, roles, expiry times), queued jobs (kind, JSON payload, status, lease owner and times, last error text), the scheduler election (one advisory lock on one held connection, retried every few seconds), and a readiness check reading the schema version every 2 seconds. A database on another machine needs TLS. |
| `findings-server-upload` | The https URL of your own findings server, from `--to`, `--url` or `ZERO_FINDINGS_URL` | `0security findings upload <file> --to https://...` or `0security findings push <file>`, with `ZERO_FINDINGS_API_KEY` set. A push also re-sends batches an earlier push kept in its spool folder. | The SARIF or findings JSON file you name (a push splits it into batches and adds a coverage record: repository, scan time, tool and scanner versions, scope), with repository, source, commit and ref labels, and the key as a bearer token. `--allow-insecure-http` permits plain `http://` to other hosts. |

## Local only

| Entry | Destination | What happens |
| --- | --- | --- |
| `dashboard-dev-proxy` | Loopback, or the browser page's own server | Nothing leaves the computer. |
| `local-socket` | A local unix socket | Nothing leaves the computer. |
| `no-network-matches` | None | Source text that classifies git commands or parses PR URLs and repository origins. These modules make no network request. |

The enterprise license check makes no network call: it verifies a signed key locally with the local clock.

## Keeping this page honest

The inventory is `scripts/egress-inventory.json`. `pnpm check:egress-inventory` fails when code under `packages/engine/src` or `packages/cli/src` makes an outbound call the inventory does not list, when a listed file stops matching, when an unreviewed `https://` host appears, or when this page omits an entry or one of its hosts. When you add a call site, add it to the inventory and to this page.

## Defaults

Usage metrics are on at the `usage` level in release builds, and the update check is on for interactive terminals. Set `DO_NOT_TRACK=1` in the environment, the Docker Compose `.env` or the Helm chart's `extraEnv` to turn them off.
