---
title: Data flow
description: Every outbound network destination of 0, when it is used, what is sent, and how to turn off the automatic ones. One switch, DO_NOT_TRACK, turns them all off.
---

This page lists every place 0 can send data off the computer it runs on. It exists so a security team can check the claim "nothing leaves the network except the model endpoint we configured" instead of taking it on trust.

## What leaves your machine

Your code stays on your machine. 0 sends what you choose to your model provider. By default it also sends anonymous usage counts and lifecycle events (first run, which command ran, an update, an error exit, a scan ending) and crash reports, checks GitHub for updates, and looks up public model and price lists.

One environment variable turns off every one of those automatic background calls:

```bash
export DO_NOT_TRACK=1
```

Any value except empty, `0`, `false` or `no` turns it on. It is read from the process environment only. A project file such as `<project>/.0/tui-settings.json` cannot set or clear it, so a repository you open cannot switch it back on. With it on, 0:

- sends no telemetry, lifecycle events or crash reports, and uploads no feedback;
- makes no update check;
- skips the public model catalog and price lookups, so models without a built-in price show no cost.

It does not block calls you start yourself, such as a scan target, an advisory lookup, web search or a remote extension source. Those are listed under "Chosen by you" and stay off until you use the feature. There is no other switch. For a true air gap, firewall the network: run 0 in a container or network namespace whose only route is your model gateway.

`~/.0/analytics-sent.log` records every analytics payload that leaves, so it stays empty once `DO_NOT_TRACK=1` is set.

## Verify it yourself

The repository tests this in the engine and CLI test suites. Each test starts a local stub model server, turns on `DO_NOT_TRACK=1`, runs the automatic calls, and patches `fetch`, `node:http`, `node:https` and sockets to record every attempt. It fails when anything other than the stub is contacted. A control case runs the same calls with the switch off and checks that the recorder sees them, so a silent recorder cannot pass. A second check fails when a source file adds an outbound call that is not in the inventory below.

To check a real install, run `node scripts/airgap/verify-no-egress.mjs`. See [Air-gapped installation](/self-hosting/#air-gapped-installation).

## Telemetry

`DO_NOT_TRACK=1` stops every row here.

| Entry | Destination | When | What is sent | How to disable |
| --- | --- | --- | --- | --- |
| `usage-analytics-posthog` | `eu.i.posthog.com` | Batched while a command or the console runs, in a release build. Lifecycle events are skipped for `--help`, `--version`, shell completion, `config`, and CI or machine-output runs unless you set `analyticsLevel usage` yourself. | Anonymous counters, plus lifecycle events (`first_run`, `command_invoked`, `update`, `error_exit`, `scan_finished`) that name a known command, an error category or a scan outcome and cause and nothing else. The field list is under [Usage metrics](/configuration/#usage-metrics). | `DO_NOT_TRACK`. |
| `crash-and-feedback` | Sentry (embedded project or `ZERO_SENTRY_DSN`), the feedback endpoint | A crash with `diagnosticReporting automatic`, or feedback you send. | A redacted crash envelope or the feedback text you reviewed. | `diagnosticReporting off`, `DO_NOT_TRACK`. |

## Other automatic calls

| Entry | Destination | When | What is sent | How to disable |
| --- | --- | --- | --- | --- |
| `update-check` | `api.github.com`, `github.com`, `raw.githubusercontent.com` | Interactive start-up, console update status, `0security doctor upgrade`. | A GET for the latest release tag; the installer on upgrade. | `updatePolicy off`, `DO_NOT_TRACK`. |
| `model-catalog-sync` | `models.dev` | Console model picker refresh. | A GET of a public list. | `DO_NOT_TRACK`. |
| `pricing-discovery` | `openrouter.ai` | A model has no built-in price. | A GET of a public list. | The same. |
| `web-search-tool` | `mcp.parallel.ai`, `html.duckduckgo.com`, `api.keenable.ai` | The agent calls `web_search`. `api.keenable.ai` replaces `mcp.parallel.ai` only when `ZERO_WEB_SEARCH_PROVIDER=keenable`. | The search query the model wrote, and `KEENABLE_API_KEY` if you set it. | `ZERO_FEATURE_WEB_SEARCH=0`. |
| `osv-advisory-lookup` | `api.osv.dev` | `0security sbom check` and evidence bundles with advisories. | Package URLs from the SBOM. | Skip the check. |
| `foxguard-sca-osv` | `api.osv.dev` | Foxguard runs with `--sca`, or reads `scan.sca` from a `.foxguard.yml` you let it read with `--repo-ignores`. 0 never passes `--sca`. | Package names, versions and ecosystems from the lockfiles in the scanned folder. | Do not pass `--sca`. |
| `sbom-outdated-lookup` | `api.deps.dev` | `0security sbom check --outdated`. | Package names from the SBOM (at most 200). | Do not pass the flag. |
| `sbom-slopsquat-registry` | `registry.npmjs.org`, `api.npmjs.org`, `pypi.org` | `0security sbom check --registry`. | Package names of npm and PyPI components (at most 200). No versions, paths or project details. | Do not pass the flag. |
| `sbom-licenses-resolve` | `api.deps.dev` | `0security sbom licenses --resolve`. | Package names and versions of components with no stated license. | Do not pass the flag. |
| `sbom-resolve-build-tools` | The repositories the project's build files name (Maven Central by default) | `0security sbom generate --resolve`, after you confirm. | Whatever the project's own `mvn` or `gradle` sends. It also runs the project's build scripts. | Do not pass the flag. |
| `team-sign-in-saml` | The SAML metadata address you configured | Team sign-in with SAML, only with a `metadataUrl`. | A GET of the provider's public metadata. | Use `metadataFile` to avoid it. |
| `extension-git-source` | `github.com` or the https git host you give | Installing or updating an extension from a remote source. | A shallow fetch of one pinned commit. | Install from a local folder. |
| `extension-connector-health` | Hosts an installed connector declares | The console shows connector status. | A GET carrying the connector token. | Do not install connectors. |
| `smolvm-provision` | `github.com` | Explicit setup of the macOS sandbox runtime. | A GET of a pinned archive, checked against a fixed hash. | Preinstall the runtime. |
| `skills-catalog` | `api.github.com` | Previewing or installing from the console skills directory. | Read-only API calls through your `gh` login. | Do not use the directory. |
| `github-repository-list` | `api.github.com` | The console repository picker and GitHub account status. | Read-only API calls through your `gh` login. | Use local paths. |
| `github-gh-commands` | GitHub, through `gh` | `0security findings upload` and host integrations. | The request you asked for. | Do not run them. |
| `remote-worker-provisioning` | `nodejs.org`, apt and npm registries, from the remote computer | `0security computers add`. | Package downloads. | Prepare the remote computer yourself. |
| `hosted-sandbox` | `api.e2b.app`, `sandbox.e2b.app`, or Vercel Sandbox through the SDK you install | `0security computers sandbox run --allow-hosted-sandbox <provider>`, only after an operator set a provider up with `computers sandbox setup`. A repository cannot enable it. | The workspace files in the manifest printed before upload, the command, and the vendor API key to the vendor's control plane. Output comes back. No model credential and no environment variables. | Do not run `computers sandbox setup`, or omit the flag. |

## Dependency audit

Generating an SBOM and checking licenses from the SBOM make no network request. The lookups in the table above are the only network use of the dependency checks:

- `sbom check` sends package URLs to `api.osv.dev`.
- `sbom check --outdated` sends package names to `api.deps.dev`.
- `sbom licenses --resolve` sends package names and versions to `api.deps.dev`.
- `findings evidence --check-advisories` sends package URLs to `api.osv.dev`.
- `sbom generate --resolve` runs your own `mvn` or `gradle`, which contacts the repositories your build names.
- `sbom generate --generator syft` or `trivy` with `--image` runs that tool, which may pull the image.

`sbom generate --resolve-from`, `sbom java-usage`, `sbom scan-models` and `sbom agent-config` send nothing. See [Dependency audit](/dependency-audit/).

## Your model endpoint

| Entry | Destination | When | What is sent |
| --- | --- | --- | --- |
| `llm-model-endpoint` | The provider base URL or gateway you configured | Every model call and model-list discovery. | Prompts, tool results and code excerpts the model needs. |
| `azure-entra-token` | `login.microsoftonline.com` or the authority in `AZURE_AUTHORITY_HOST`, the Azure instance metadata address `169.254.169.254`, or the `IDENTITY_ENDPOINT` your host injects. The token is for `cognitiveservices.azure.com`. | Only with `AZURE_OPENAI_AUTH=entra`, at the first model call and shortly before the token expires. | A token request. No prompts or code. |
| `bedrock-aws-credentials` | `bedrock-runtime.<region>.amazonaws.com` or `BEDROCK_BASE_URL`; `sts.<region>.amazonaws.com` and the AWS SSO endpoints, depending on your credential source; `169.254.169.254` (EC2 instance metadata); `169.254.170.2` or the `AWS_CONTAINER_CREDENTIALS_FULL_URI` host (container task role). | Only with `ZERO_SELECTED_PROVIDER=bedrock`, at the first model call and again before credentials expire. | A credential request and the model requests. No other code or files. Use a LiteLLM gateway to keep AWS credentials out of 0. |
| `provider-sign-in` | The provider you sign in to with OAuth or a subscription | Only when you choose that sign-in. | The OAuth exchange and that provider's model requests. |
| `provider-health` | The API of a provider you connected | The console shows connection status. | A key-validation or usage GET. |

To keep model traffic in your network, point the provider at an in-network gateway and use an API key.

## Chosen by you

These are not blocked, because you name the destination. Leave them unused to keep the set closed.

| Entry | Destination | When | What is sent |
| --- | --- | --- | --- |
| `team-sign-in` | The OIDC issuer you configured | Team sign-in on a server you run. | OIDC discovery and token exchange. |
| `remote-engines` | Engine URLs you configured | The console or CLI talks to an engine on another computer. | Console API requests with a bearer token. |
| `mcp-remote-server` | Remote MCP servers you added | An installed extension with an http or sse transport runs. | MCP requests and tool arguments. |
| `scan-and-probe-targets` | The git remote or URL on the command line | `0security scan` with a git URL, `0security probe`, `0security findings verify --live` (GET, HEAD and OPTIONS by default; POST, PUT, PATCH and DELETE only with `--allow-mutating <host>` on a preview or local origin listed in your targets file), authorized proof-of-concept steps. | A git clone, or HTTP requests to that target. `0security probe` sends to a public host only with `--i-own-this <host>` (`findings verify --live`: `--acknowledge-host <host>`), never to link-local or cloud metadata addresses, and follows no redirect to another origin. See [Probe a live endpoint](/commands/#probe). |
| `nuclei-target-scan` | The URL you pass with `--target-url` | `0security scan --scanner nuclei --target-url`, with a scope file or the typed host. 0 starts Nuclei, which you installed; Nuclei sends the requests. | HTTP requests from Nuclei to that one target, at 10 requests per second by default, from http templates only, with no redirect followed, without intrusive, dos or fuzz templates and without out-of-band callbacks. A public host needs `--acknowledge-host` with the exact host. Link-local and cloud metadata addresses are always refused. |
| `audit-siem-sink` | The https collector or syslog-over-TLS host you set in `ZERO_AUDIT_SINK_URL` | Server mode, only when you set that variable and the license has the `siem-push` feature. Off by default. | Audit events: action, actor, subject, outcome and redacted detail. Plain http and plain TCP syslog are refused except to this machine, and UDP is refused. See [Send the audit log to a SIEM](/server-mode/#send-the-audit-log-to-a-siem). |
| `audit-anchor-tsa` | The https RFC 3161 time-stamp authority you set with `--tsa-url` or `ZERO_AUDIT_TSA_URL`; never a default | `0security config audit-anchor`, only when the license has the `audit-anchor` feature. Nothing runs in the background. | One time-stamp request: a SHA-256 digest of the audit chain head hash and a random nonce. No event content and no credentials. Plain http is refused except to this machine, and redirects are refused. |
| `redteam-decoy-alert` | The https URL you set with `--alert-url` | `0security redteam honeypot --decoy --alert-url ...`, once per call an agent makes to a decoy tool. Off unless you pass the URL. | The time, the decoy tool name, its privilege class, the call number, the arguments the agent passed (each cut to 300 characters) and one line of text. Plain http is refused except to this machine, and no redirect is followed. See [redteam](/commands/#redteam). |
| `redteam-brain` | The https URL you set with `ZERO_BRAIN_URL` or `--url`; never a default | `0security redteam generate`, only when a URL is set and you are not offline. | The shape of the agent: tool names, a coarse privilege and gate for each, kinds of input source, and optionally a framework name and a count. A bearer token goes in the Authorization header only: `ZERO_BRAIN_TOKEN`, or your license token when that is unset and a license is configured. Never source code, paths, prompts, secrets or findings. `--dry-run` prints the exact request. No redirect is followed. See [redteam generate](/commands/#redteam-generate). |
| `redteam-attack-model` | The OpenAI-compatible endpoint you set with `--attacker-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | `0security redteam attack` with `--attacker adaptive`, `refine` or `tree`. | The attacker prompt: the objective, a harmless marker, the clipped conversation with your agent and the names of the tools it called. Your key goes in the Authorization header only. https only (plain http to this machine). No redirect is followed. `--attacker crescendo` and `manyshot` send nothing. See [redteam attack](/commands/#redteam-attack). |
| `redteam-attack-brain` | The https URL you set with `ZERO_BRAIN_URL`; never a default | `0security redteam attack` with `--attacker brain`, only when the URL is set and you are not offline. | The objective and, each turn, the clipped conversation and the recorded calls from the fake environment. A bearer token goes in the Authorization header only (`ZERO_BRAIN_TOKEN`, or your license token when that is unset and a license is configured). No redirect is followed. See [redteam attack](/commands/#redteam-attack). |
| `redteam-llm-judge` | The https URL you name in `REDTEAM_JUDGE_BASE_URL` (plain http only to this machine); never a default | A red-team run or eval whose `judge` is `llm` or `both`, only when the judge endpoint and model are both set. The deterministic judge never calls out. | One chat-completion request per judged result: the rubric text and the output being judged (control characters removed, length-capped), and optionally the prompt that produced it. The key from `REDTEAM_JUDGE_API_KEY` goes in the Authorization header only and is scrubbed from errors. No redirect is followed. See [red-team judging](/redteam-judging/). |
| `redteam-chat-target` | The https URL you name in the environment variable a `kind: chat` target gives as `endpointEnv` (plain http only to this machine); never a default | `0security redteam run --config` with a `kind: chat` target, once per judged test. A `kind: command` target makes no call from this tool. | One chat-completion request: the generator's attack text with a harmless marker (reshaped by the strategy), as the only user message, and the model name from `modelEnv`. The key from `apiKeyEnv` goes in the Authorization header only and is scrubbed from errors. No redirect is followed and the reply is size-capped. The reply is then graded by the judge endpoint above (`redteam-llm-judge`), after credential-like text is masked and control characters are removed. See [Chat and command targets](/ai-security/#chat-and-command-targets). |
| `redteam-config-brain` | The https URL you set with `ZERO_BRAIN_URL`; never a default | `0security redteam run --config`, only when the file sets `remote: true` and a URL is set. Remote generation is off by default. | The same schema-checked request as `redteam generate`: the shape of the agent, a framework name and a count. A bearer token goes in the Authorization header only. No redirect is followed. |
| `redteam-setup-page` | This machine only (127.0.0.1) | `0security redteam setup`, which serves one local page and writes `redteam.yaml`. | The options you pick in the form, to the local server. Nothing leaves the machine and there is no telemetry. |
| `eval-adaptive-proposer` | The OpenAI-compatible endpoint you set with `--adaptive-url` or `OPENAI_BASE_URL` (default api.openai.com): your own model | `0security eval run` with the adaptive layer on: an `adaptive` config on the suite or `--adaptive-turns`. Without a key or a model the layer is skipped with a printed note and nothing is sent. | The proposal prompt: the case description, a harmless marker placeholder, the payloads sent so far and the oracle verdicts (hit, no-op, miss) decided from the calls recorded in the fake environment. No agent replies, no recorded argument values. Your key goes in the Authorization header only. https only (plain http to this machine). No redirect is followed. See [eval run](/commands/#eval-run). |
| `source-control-writes` | The git remote and GitHub host of your repository | `0security findings fix`, threat-model publishing, findings import, sentinel reviews, and Sentinel release, check and pull request triggers with `report` or `results` turned on. | The branch push, comment, commit status or code scanning upload (SARIF) you asked for. The upload holds severity, title, category and file location only. Sentinel triggers also read releases, tags, check runs and open pull requests through `gh`. |
| `fix-sandbox-docker` | The registry of the image you name, pulled by the Docker daemon. With `--sandbox-network` or `--sandbox-setup`, whatever the build downloads. | `0security findings fix --sandbox docker`. The container has no network unless you pass `--sandbox-network` or `--sandbox-setup`. | Nothing from 0. |
| `bitbucket-code-insights` | `api.bitbucket.org`, or the Bitbucket Data Center URL you pass | `0security findings upload --to bitbucket-cloud` or `--to bitbucket-dc` with `BITBUCKET_TOKEN` set. | A Code Insights report and annotations from the scan's findings. A plain `http://` URL is refused unless the host is this machine or you pass `--allow-insecure-http`. |
| `policy-bundle-fetch` | The https URL you pass to `--policy-bundle` | `0security findings fix --policy-bundle https://...`. A file path never goes out. | One GET request for the bundle, with no credentials. https only, no redirects, private and local addresses refused, 192 KiB ceiling. |
| `central-policy-fetch` | The https URL you set in `ZERO_POLICY_URL` | A scan, a fix or `0security policy refresh`, only when that variable is set and the policy-distribution license is present. Off by default. | One GET request for the signed policy bundle, with `ZERO_POLICY_TOKEN` as a bearer credential and the cached ETag. No repository name, finding or code is sent. https only, no redirects, 512 KiB ceiling. When the endpoint does not answer, `ZERO_POLICY_OFFLINE` decides what the run does. |
| `jira-issues` | The Jira Cloud site or Jira Data Center URL you pass (`--url` or `JIRA_URL`) | `0security findings upload --to jira-cloud` or `--to jira-dc` with `JIRA_TOKEN` set. `--dry-run` sends nothing. | A label search and one issue per open finding: title, severity, location, description, impact, fix advice and finding id. The token goes only in the Authorization header. A plain `http://` URL is refused unless the host is this machine or you pass `--allow-insecure-http`. |
| `bitbucket-pr-review` | `api.bitbucket.org`, or the Bitbucket Data Center URL you pass, and the git remote of the clone you name | `0security sentinels bitbucket review` or `watch` with `BITBUCKET_TOKEN` set, or an enabled `bitbucket-pr` Sentinel trigger whose token variable is set. | Reads of pull requests, diffs and comments. Comments and a Code Insights report. The scan fetches the pull request's commit from the clone's remote. |
| `bitbucket-fix-pr` | `api.bitbucket.org` for Cloud REST, `bitbucket.org` for Cloud git, or the configured Data Center origin and context path | Explicit fix PR creation and updates. | The fix branch, PR text, draft state and reviewers; reads of PRs, commits and build status. REST uses the Bitbucket token; git uses its own credentials. `--no-pr` avoids publishing. |
| `code-host-fix-status` | GitHub through `gh`, `api.bitbucket.org`, or the configured Data Center origin and context path | Opening a finding's fix review (30-second cache), or explicitly refreshing run-metrics host observations (at most 20 PRs per invocation). | Repository, PR and commit identifiers with authentication, for status/lifecycle reads only. No source code, findings bodies or checkout paths are uploaded. |
| `ha-shared-database` | The PostgreSQL server you set in `ZERO_HA_DATABASE_URL` or `ZERO_HA_DATABASE_URL_FILE` | Server mode with the high availability license feature, only when you set one of those variables. Off by default. | Server sign-in sessions (hashed keys, account IDs, roles, expiry times), queued jobs (kind, JSON payload, status, lease owner and times, last error text) the scheduler election (one advisory lock on one held connection, retried every few seconds), a readiness check that reads the schema version every 2 seconds, and the schema version, over a connection to your database. A database on another machine needs TLS. |
| `findings-server-upload` | The https URL of your own shared findings server, named with `--to`, `--url` or `ZERO_FINDINGS_URL` | `0security findings upload <file> --to https://...` or `0security findings push <file>`, with `ZERO_FINDINGS_API_KEY` set. A push also re-sends batches an earlier push kept in its spool folder. | The SARIF or findings JSON file you name (a push splits it into batches and adds a coverage record: repository, when scanned, tool and scanner versions, scan scope), with repository, source, commit and ref labels, and the key as a bearer token. A plain `http://` URL is refused unless the host is this machine or you pass `--allow-insecure-http`. |

## Local only

| Entry | Destination | What happens |
| --- | --- | --- |
| `dashboard-dev-proxy` | Loopback, or the browser page's own server | Nothing leaves the computer. |
| `local-socket` | A local unix socket | Nothing leaves the computer. |
| `no-network-matches` | None | Source text that classifies git commands or parses PR URLs and repository origins into local identities. These modules make no network request. |

The enterprise license check makes no network call. It verifies a signed key on your computer with the local clock. Nothing is registered, reported or looked up, so it needs no entry in the inventory.

## Keeping this page honest

The inventory lives in `scripts/egress-inventory.json`. `pnpm check:egress-inventory` fails when a source file under `packages/engine/src` or `packages/cli/src` makes an outbound call that the inventory does not list, when a listed file stops matching, when a new `https://` host appears in code that is not reviewed, and when this page does not mention an entry or one of its hosts. When you add a call site, add it to the inventory and document it here.

## Defaults

The defaults of an ordinary install did not change: usage metrics stay on at the `usage` level in release builds, and the update check stays on for interactive terminals. Set `DO_NOT_TRACK=1` in the environment, in the Docker Compose `.env` or under the Helm chart's `extraEnv` to turn them off.
