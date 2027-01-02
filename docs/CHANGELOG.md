# Changelog

All notable changes to 0 (the open-source CLI) are tracked
here. The history before v0.11.0 lives in the git log and on the GitHub
Releases page; this file starts the human-readable summary from v0.11.0
onwards. Entries before v0.13.0 predate the pwnkit → 0 rename and keep the
old product name as written.

The format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and 0 adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
on the GitHub Release tag.

## [Unreleased]

### Fixed

- `0security scan` no longer leaves out folders named `Icon` in a repository whose `.gitignore` has the macOS rules. Those rules name the Finder icon file, `Icon` followed by a carriage return; the carriage return was dropped, so `src/components/Icon/` was skipped without a word although Git tracks it.

## [0.50.0] - 2026-12-31

### Highlights

- **Proven red-team results.** A failing red-team result can now be reproduced, fixed and re-attacked with `redteam proof`, and it is only marked verified fixed when the recorded grades show zero successes and no rise in over-refusal; the proof exports as signed evidence (#1437, #1439).
- **Evals from Python, production traces, your own documents and the console.** A standard-library Python package with a pytest plugin drives the CLI (`assert_eval` in your tests), `redteam traces score|watch` grades the OpenTelemetry traces your app already emits, and `redteam evals generate-cases --from-docs` turns Markdown, text and HTML into RAG cases; the console creates, edits, versions and diffs eval datasets and runs, triages, compares and schedules red-team runs (#1433, #1434, #1435, #1436, #1439, #1141, #1152, #1166).
- **Server mode across replicas and into your SIEM.** With `ZERO_HA_DATABASE_URL`, sessions, sign-in state, team accounts, SCIM, the audit log, Sentinels, workflows and findings triage are shared through Postgres; a durable SIEM push sends the audit log to Splunk, Microsoft Sentinel, Datadog, Elastic or a webhook; and the Helm chart and EKS Terraform are finished (#1440, #1441, #1491, #1497, #1362, #1488).
- **Safer by default.** Agents under red-team test run in the OS sandbox, agent shell commands go through an egress floor that refuses cloud metadata addresses, and red-team generation uses 0security Cloud when you have no generation model of your own. Read the BREAKING lines under Changed before you upgrade (#1352, #1169, #1350).
- **Distribution: one Node package; standalone binaries dropped; foxguard ships from its own repository as pinned releases.** 0security is one Node.js 24 package (`0security` on npm, `0security.tgz` in each release), plus the container image and source install. The install script needs Node.js 24. Read the BREAKING line under Changed before you upgrade.

### Added

- Add Voight as an API-key provider with OpenAI-compatible model discovery. Set `VOIGHT_API_KEY`, then use a `voight/<maker>/<model>` id or `ZERO_SELECTED_PROVIDER=voight`; it is never picked by model name.
- Add AI API (aiapi.network) as an API-key provider with OpenAI-compatible model discovery. Set `AIAPI_NETWORK_API_KEY`, then use an `aiapi-network/<model>` id or `ZERO_SELECTED_PROVIDER=aiapi-network`; it is never picked by model name.
- Agent config: Zed project settings are read. `context_servers` in `.zed/settings.json` get the same checks as other MCP servers (unpinned launchers, secrets, plain-http remotes, servers the project starts), and a new rule, `agent-config/language-server-command`, lists each language server program the file sets with `lsp.<server>.binary.path` and its arguments. Disabled context servers are checked for committed credentials. Before Zed 0.218.2-pre both ran a repository's command without a prompt (GHSA-cv6g-cmxc-vw8j, GHSA-29cp-2hmh-hcxj); since then Zed keeps them from running until the project is trusted. A `.rules` file, which Zed reads as project instructions, gets the instruction-file checks. Agent tool permissions are user settings in Zed, which a project file cannot set, so they are not checked there.
- CI runs `pnpm test:airgap-offline` on a GitHub-hosted linux-x64 runner when the air-gap bundle scripts, the npm package build, the Foxguard pin or the install-origin code change, and on tags (#477). The job builds the bundle, installs it with `--network none` and checks that there is no egress. It is advisory until it has passed a few runs. With `ZERO_TEST_REQUIRE_DOCKER=1`, the script now fails instead of skipping when Docker is missing.
- Glitch-token model identification (#1601): `scripts/bench/glitch-token-id/` now has the results of a run against 13 OpenAI and DeepSeek model endpoints, with a write-up (`RESULTS.md`). The harness gained per-target keys, settings for reasoning models, concurrency and retries on rate limits. It remains research only and does not ship.
- Azure OpenAI with Entra ID can take its token from a signed-in Azure CLI (`AZURE_OPENAI_ENTRA_SOURCE=azure-cli`, runs `az account get-access-token`; `AZURE_TENANT_ID` picks the tenant), for workstations and CI jobs after `az login`, still with no stored key (#436). The Azure OpenAI notes in `models.md` record what ran against a real Azure resource: a Thread and a scan with an API key; with Entra ID, Azure accepted the token and refused the call because the signed-in user had no data-plane role.
- Set `ZERO_WEB_SEARCH_PROVIDER=searchapi` with `SEARCHAPI_API_KEY` to send `web_search` queries to SearchApi (Google results) instead of Parallel. It is off by default and DuckDuckGo stays the fallback. Without a usable key the tool refuses and contacts nothing.
- `redteam run --config --upload --hub-workspace <id>` confirms the workspace before the run (#1526): the hub is asked once to verify write access, and a wrong, revoked or unconfirmed workspace stops the command with exit 2 before any test is sent or paid for. The destination is printed on stderr, and every upload batch is still verified again after the run.
- Batched scans lower their concurrency on a provider rate limit (#724): a rate-limited batch halves the batches that run at once (down to 1), even when its retry gets through, and a burst of 429s from batches that were running together counts once. Retries wait for a slot under the lowered limit. Concurrency comes back one batch at a time after 2 calm batches in a row or 120 seconds without a failure, up to `--concurrency`. The defaults (`--concurrency` 4 above 10 batches, at most 8, 16 with `ZERO_SCAN_MAX_CONCURRENCY`) are unchanged.
- An EC2 reference deployment as files, not only as code in the docs (#447): `deploy/terraform/ec2-reference` has the Terraform, the start script (`cloud-init.sh.tftpl`), a `terraform.tfvars.example` and `teardown.sh`. `release_tag` has no default and must be newer than v0.49.0; `install_method` builds the image from the tag (`source`, the default) or pulls the published image (`image`). The data volume is found by its volume ID, the AWS CLI comes from the snap (Ubuntu 24.04 has no `awscli` package), and the instance role reads only the SSM path of its secrets. `teardown.sh` exports the audit log through SSM Run Command and checks the copy, runs `terraform destroy` and deletes the SSM parameters, and can be run again after a failure. `scripts/ec2-terraform.test.mjs` runs `terraform fmt`, `init` and `validate`, `bash -n` and `shellcheck` on the rendered start script and the teardown, and a teardown run against stand-ins for terraform and the AWS CLI. Not applied in an AWS account.
- `pnpm test:airgap-offline` (#477) builds the npm package from the checkout, builds an air-gap bundle from it with `build-bundle.sh`, installs it with `install-bundle.sh` in `docker run --network none node:24-bookworm-slim` and runs `verify-no-egress.mjs` against the installed CLI in that container. It is skipped without Docker and is not part of CI.
- `sbom check --usage <folder>` now labels npm advisories too: `imported`, `test-only`, `not-imported` or `unknown`, with the file and line of each import (#1713). It reads `import`, `export ... from`, `require()` and `import()` in JavaScript, TypeScript, Vue, Svelte, Astro and MDX files as text, resolves npm aliases declared by the importing workspace, including its referenced pnpm, Yarn, or Bun catalog entries, and skips `node_modules`. As for Maven, the label is evidence and not reachability, and never changes a severity. `--ignore-not-imported` still applies to Maven advisories only. The JSON report has the size of the npm scan under `usageScan.npm`.
- SBOM: `uv.lock` is read, so a Python project managed with uv is no longer reported as having no supported lockfile (LangChain's packages, Django's own website and FastAPI's full-stack template each gave no Python components). Each locked package with a version is listed, with edges from its dependencies and from the extras uv locked for it; a dependency uv pins to one of two locked versions resolves to that version. Dependency groups are not followed, a dependency is left unlinked when two indexes supply the same version of it, and a project whose version is dynamic (no `version` in the lockfile) is left out. A package from another index is marked `private-registry`, and one that is not from an index (the project itself, workspace members, git, path and URL sources) `workspace`.
- SBOM: `deno.lock` (lockfile versions 2 to 5, Deno 1.3x and later) is read, so the npm packages of a Deno project are no longer missing from the SBOM (Fresh's lockfile gave no components; it now gives 808). Each package is listed once, however many peer sets Deno resolved it against, with its dependencies and with its integrity hash where the copies agree; a dependency Deno names without a version is linked when one version of it is locked. A `tarball` from neither npm's nor Yarn's public registry marks the package `private-registry`. JSR packages and remote URL modules are not npm packages and are not read.
- `sbom agent-config`: GitHub Copilot hooks are now read: `.github/hooks/*.json`, which Copilot cloud agent runs from the cloned repository, and the `hooks` block of `.github/copilot/settings.json` and `settings.local.json`. `agent-config/hook-command` lists each entry's `bash` and `powershell`, its `command` when it is the fallback for one of them, and an `exec` program with its `args` (high only when the program is a shell whose `-c` script, or `-Command` for PowerShell, pipes a download into a shell; an entry whose `args` are not all strings, or a `.github/hooks` file whose `version` is not 1 or whose events are not lists, is not listed). An `http` hook, and its headers, are not listed.
- `sbom agent-config`: Markdown agent definitions, Claude Code subagents in `.claude/agents/` and Kiro agent profiles in `.kiro/agents/`, now have the `mcpServers` and `hooks` in their YAML front matter checked like the same fields in a JSON file: `mcp-unpinned-launcher`, `mcp-secret`, `mcp-remote-insecure`, `mcp-project-autostart` and `hook-command` report them. Claude Code connects a project subagent's inline servers and runs its front matter hooks once the folder is trusted; a Claude Code file without a valid `name` and `description`, which Claude Code does not load, is skipped, and agent subfolders such as `build/` are read. `hook-command` now shows an exec-form hook's `args` with its command, skips handlers that run no command (`http`, `mcp_tool`, `prompt`, `agent`), and names a Kiro hook by its `trigger`.
- `sbom agent-config`: GitHub Copilot custom agents in `.github/agents/`, including its subfolders, now have the `mcp-servers` map in their YAML front matter checked like an MCP config file: `mcp-unpinned-launcher`, `mcp-secret`, `mcp-remote-insecure` and `mcp-project-autostart` report them. Copilot CLI also reads `mcp-servers` from `.claude/agents/`, so those are checked there too. An agent without a `description`, which Copilot requires and does not load without, is skipped. `${{ secrets.NAME }}` and `${{ vars.NAME }}` references are not reported as secrets. The `mcp-project-autostart` message explains that Copilot in the cloud calls configured tools without asking first, while Copilot CLI applies the session's tool permissions. Findings from `.claude/agents/` describe Copilot CLI. A parent folder named `.github` or `.claude` no longer decides which tool's rules an agent file in `.kiro/agents/` or `.claude/agents/` is read with.
- `sbom agent-config`: a new rule, `agent-config/env-code-loading`, reports a Claude Code settings file whose `env` makes the commands Claude Code starts load code: `CLAUDE_ENV_FILE`, `BASH_ENV`, `ZDOTDIR`, `NODE_OPTIONS` with `--require`, `--import` or `--loader`, `LD_PRELOAD`, `LD_AUDIT`, `DYLD_INSERT_LIBRARIES`, `GIT_SSH_COMMAND`, `GIT_SSH`, `GIT_EXTERNAL_DIFF`, and `GIT_CONFIG_*` settings that run a command, such as `core.fsmonitor` set to a command and `core.hooksPath`; a list git would reject is not reported, and only the matching git settings are shown. A project settings file applies these after the folder is trusted, or at once with `-p`.
- `sbom agent-config`: `agent-config/broad-permission` now reads the `permissions.rules` of Kiro custom agent profiles (`.kiro/agents/*.json`) and reports an `allow` rule for `shell`, `all` or `builtin` that covers every command (no `match`, or `*`), a risky program with any arguments (`curl *`) or `bash -c *`, unless a `deny` or `ask` rule in the profile covers it or the agent has no shell tool. Kiro CLI V3 and the Kiro IDE load a workspace's custom agents once you trust the workspace, or without asking in a non-interactive run; the rule then pre-approves matching commands while that agent is active, unless another rule or a built-in safeguard stops them.
- `sbom agent-config`: `agent-config/broad-permission` now reads Gemini CLI's `tools.allowed` and `tools.core` in `.gemini/settings.json`. Gemini turns both lists into rules that skip the confirmation prompt, so the scanner reports entries that allow every tool (`*` in `tools.allowed`), every shell command (`run_shell_command` or `ShellTool`) or a risky program with any arguments (`run_shell_command(curl)`). An entry is not reported when a stronger Gemini rule overrides it: `tools.exclude` or `tools.confirmationRequired` naming the shell tool, a `tools.core` list that leaves the shell out, or a narrower shell prefix in `tools.allowed` (over a broad `tools.core`). Gemini CLI applies a project settings file only in a folder you trust.
- `sbom agent-config`: a new rule, `agent-config/auto-run-task`, reads `.vscode/tasks.json` and reports tasks that run on their own, with `runOptions.runOn` set to `folderOpen` (when the folder is opened) or `worktreeCreated` (when a worktree is created from VS Code, for example for an agent session), together with the commands of the tasks a `folderOpen` task starts through `dependsOn`. A command that looks like it uses the network or pipes a download into a shell is high. Cursor ships with Workspace Trust off, so in its default configuration a `folderOpen` task runs as soon as the repository is opened.
- `sbom agent-config`: a new rule, `agent-config/api-endpoint-override`, reports a Claude Code settings file whose `env` sends model requests to another host (`ANTHROPIC_BASE_URL` and its Bedrock, Vertex, Foundry and other provider variants); a local address is not reported, and only the host is shown. `ANTHROPIC_BASE_URL` in a repository settings file is the setting behind CVE-2026-21852 in Claude Code. `agent-config/hook-command` now also lists the Claude Code settings that run a command outside hooks: `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `otelHeadersHelper`, `statusLine` and `fileSuggestion`.
- SBOM: `bun.lock` (Bun 1.2 and later) is read, so a JavaScript project installed with Bun is no longer reported as having no supported lockfile (FastAPI's full-stack template frontend and Monica gave no npm components). Each registry package is listed once, with its integrity hash where Bun recorded one; a dependency resolves to the copy installed nearest the package, as Node resolves it, and a peer dependency is linked when only one version of it is locked. Comments and trailing commas are accepted. Workspace, git, file, link and tarball entries are skipped; a tarball URL that is not npm's registry marks a package `private-registry` (a private registry configured only in `bunfig.toml` cannot be seen in the lockfile). The binary `bun.lockb` is not read.
- SBOM: `Package.resolved` (Swift Package Manager, versions 1 to 3) and `Podfile.lock` (CocoaPods) are read, so an iOS or macOS project is no longer reported as having no supported lockfile. A Swift package is named by its repository (`pkg:swift/github.com/apple/swift-nio@2.65.0`), the form OSV uses, so `sbom check` reports its advisories; one pinned to a branch or commit is listed with its revision, and one from another Git host or a package registry is marked `private-registry` (OSV knows Swift packages only by repository, so registry packages are listed but not matched). A pod is listed once with the dependencies of its subspecs; path and Git pods are marked `workspace`, and pods from another spec repository `private-registry`. OSV has no CocoaPods advisories, so pods are listed but not checked. The `Pods` folder is skipped.
- Proof loop for red-team findings (#1437, #1439): `0security redteam proof reproduce|fix|verify|show|list|export|link` and a console proof page (`/redteam/proofs/:id`, opened from a failing result). Reproduce re-sends the exact attack N times (default 5) and records the rate, transcripts and canary hits; a fix (hardened prompt from `redteam harden`, guardrail config or a diff) is recorded with what changed; the re-attack sends the attack plus deterministic variants and the benign control set. The status (`reported`, `reproduced`, `not-reproduced`, `fix-applied`, `verified-fixed`, `regressed`) is worked out from the recorded grades only, never from reply text; verified fixed needs zero successes and no over-refusal rise. `export --sign` reuses the evidence signing of `redteam compliance`. Run reports show a proof badge per test, and code findings show linked proofs. See the Proof loop docs page.
- Python package and pytest plugin (#1433): `packages/python`, package name `0security`, imported as `zerosecurity`, standard library only. `check`, `judge`, `run_evals` and `run_redteam` drive the installed `0security` CLI with `--format json`; a Python function can be a target, served to the CLI on 127.0.0.1 with a random bearer token for the length of one call; `assert_eval` fails a pytest test on any failed or inconclusive check. It is not on PyPI until publishing is enabled: install it from the repository with `pip install "0security @ git+https://github.com/0sec-labs/0security#subdirectory=packages/python"`. See the Python docs page.
- Production trace scoring (#1434): `0security redteam traces score|watch` grades live traffic from the OpenTelemetry traces your app already emits, read from an OTLP/JSON file, a loopback-only OTLP receiver or a Tempo or Langfuse pull, with any eval assertion. Traces are filtered, sampled and capped, credential-like values are masked before any judge sees them, and model-graded checks stop at `maxJudgeCalls`. Each pass is saved as a run; the console's `/redteam/traces` page shows the trend and failing traces, and a Sentinel watch can alert on a pass-rate drop. See the Score production traces docs page.
- Eval cases from documents (#1435): `0security redteam evals generate-cases --from-docs <path|glob>` turns Markdown, text and HTML into RAG cases with a question, the expected answer, the source passages as `context` and their file and line range, using your own `generation:` model. `--dry-run` sends nothing.
- Dataset editing in the console (#1436): `/redteam/datasets` creates, edits, imports, exports and duplicates `.redteam/datasets/<name>.jsonl` files that `redteam evals` runs, with version history, diffs and conflict detection on stale saves, and "Add to dataset" on failing results in a run review.
- Server mode across replicas (#1440, #1441, #1491, #1497): with `ZERO_HA_DATABASE_URL`, team and access-token sessions, OIDC and SAML sign-in state, the SAML replay cache, login and SCIM counters, team accounts, SCIM tokens and groups, and the audit log are kept in Postgres, so a sign-in, a SCIM change or a logout on one replica is seen on the others. Without it a single server behaves as before (sessions in memory). Sentinels (their files, triggers, activations and turns), workflows and their schedules are shared too, and a finished run's learning events are written with it. Scans, findings, verdicts and triage history are published to a shared findings record within about 2 seconds, so the Findings view, triage and the findings API agree on every replica and a triage decision holds on all; GitHub and signed webhook deliveries are claimed once in Postgres, so a delivery reaching two replicas starts work once (503 when the table cannot be reached). Findings API keys, collaboration rooms and webhook secrets are in Postgres too and read on every request, so a key revocation or a secret rotation applies on every replica at once, and two replicas adding members to one room do not lose either change (#1426, #1555).
- Server replicas, the rest of the shared findings (#1426, #1556): scan events, cases, work items and artifacts are shared, so the dashboard's cases and queue agree on every replica. Findings-server uploads, deletes and retention, impact-assessment edits, and `verify` and `findings reproduce` run on a replica's host now go through the shared record instead of answering 409; a delete leaves a tombstone, so no replica brings the row back, and a scan deleted or a database reset on one replica leaves the shared findings too. The findings API returns main-database findings only, as on one server. Shared-database migration 10.
- Server replicas, leases and live updates (#1426, #1556): each replica holds a lease in the shared database. When a replica stops, the leader marks its unfinished Sentinel runs and turns as failed and its workflow executions as interrupted, naming the stopped replica, instead of leaving them running. The audit sink and SIEM push send from the leader only and continue where the last leader stopped (before, with a shared database the audit sink sent nothing and the SIEM push read the wrong database). Webhook rate limits hold across replicas, and Sentinel, findings and automation changes reach every replica's console through LISTEN/NOTIFY, with polling as the fallback. Shared-database migration 11.
- Server replicas, Threads (#1426, #1556): a Thread survives its replica failing. One replica owns each live Thread through a lease; when it stops, the next request on another replica takes the Thread over within about 15 seconds with its history (a turn that was running is reported as interrupted). Transcripts are kept in the database and fenced against a stale owner, with an optional shared-volume store for large ones (`ZERO_HA_BLOB_DIR`). A request for another replica's Thread is forwarded to it (`ZERO_HA_REPLICA_URL`), or answered 421 naming the owner. Sentinel Threads follow the same rule. Shared-database migration 12.
- Server replicas, deployment (#1426, #1556): the Helm chart accepts `replicaCount` above 1 only with a shared database Secret, and in high-availability mode adds pod anti-affinity (`highAvailability.antiAffinity`), a spread over zones, `minReadySeconds`, `shutdownTimeoutSeconds`, each pod's `ZERO_HA_REPLICA_URL`, and network-policy rules that let replicas forward Threads to each other. A new docs page, Runbooks for replicas, covers backup, restore, rolling upgrade, draining, database outages and troubleshooting, and `pnpm test:ha-failover` kills one of two local replicas and checks that the other keeps sign-in, sessions and shared data and takes over the scheduler role. When the shared database cannot be reached, requests answer 503 with `Retry-After` and no database error text (they answered 500 with the driver's message).
- Server replicas, the rest of the shared state (#1426): reports are shared, so a report made on one replica opens, changes and renders on all and can name scans from any replica (two replicas editing at once do not lose either change; a stale edit still answers 409). On a replica's host, `findings triage` (with `accept`, `suppress`, `reopen`) and `variants` now write the shared record instead of refusing, and log to the shared audit log. Every replica's Thread list shows the Threads open on the other replicas, marked with the replica, and refreshes when a Thread opens or closes anywhere. The queue panel's worker list is shared. The PostgreSQL replica tests and `pnpm test:ha-failover` now run in CI against PostgreSQL 16; the failover test also forwards a Thread between two server processes, checks the 421 answer and takes a Thread over after SIGKILL. `scripts/ha-kind.e2e.sh` (an opt-in kind cluster test: install, PodDisruptionBudget, rolling upgrade, node drain) and `scripts/ha-load.mjs` (a small load test) are added; neither runs in CI. Shared-database migrations 14 and 15.
- Durable SIEM push for server mode (#1362, `siem-push` entitlement): `ZERO_SIEM_CONFIG` names a JSON file with up to 16 sinks (Splunk HEC, Microsoft Sentinel, Datadog, Elastic and a generic webhook with NDJSON, JSON or CEF). Audit events go through an on-disk queue that survives restarts and collector outages, are delivered at least once with a stable `eventId`, and carry audit-chain hashes so a SIEM can check nothing went missing. The console's audit log shows a SIEM delivery card, `GET /api/console/siem-health` reports each sink, and `0security config siem-backfill` re-sends from an event id.
- `0security redteam run --config <file> --upload` sends one event per result to a hub (`--hub-url` or `ZERO_HUB_URL`, key in `ZERO_FINDINGS_API_KEY`): verdict, target, generator, strategy, framework ids and at most 500 masked characters of the reply, never the attack input, transcripts or config. Nothing is sent without `--upload`, and a failed upload never changes the exit code (#1361).
- `0security redteam compliance ... --sign <key> --countersign <run-id>` sends only the signed evidence envelope of an uploaded run to the hub and replaces it with the hub's countersigned envelope; `evidence verify` passes offline with either key. A refusal leaves the folder customer-signed and exits 1 (#1381).
- Red-team framework coverage (#1149): presets for OWASP Agentic Threats and Mitigations v1.1, CSA MAESTRO, CSA AI Controls Matrix, Google SAIF, Databricks DASF 2.0 and ISO/IEC 23894, and 13 tool-call generators for downstream output handling, mass assignment and vector-store isolation. `0security redteam compliance <results> --framework <id>` writes a per-control evidence report, signed with `--sign` (`evidence-signing` entitlement), and signed framework packs load from `ZERO_FRAMEWORK_PACKS` (`framework-packs` entitlement).
- Red-team framework preset `colorado:sb26-189` for Colorado SB 26-189 (signed 2026-05-14, effective 2027-01-01), mapping each section to the tests that back it or marking it a gap (#1150).
- The Helm chart (`deploy/helm/zero`) has a production-shaped `values.example.yaml` (OIDC, model endpoint, storage) and a README, and the EKS Terraform creates the namespace and optional access-token Secret before the release, with a `terraform.tfvars.example`. CI now runs `helm lint`, `helm template` and `terraform validate` on them; no live cluster install is tested (#1488).
- Enterprise license keys are bound to one organisation or hub tenant (#1428). v2 keys carry a `tenant` field; a component that knows its tenant (the hub) refuses a key bound to another one with `tenant-mismatch`, so one customer's key cannot be installed in another organisation. `0security config get license` shows the binding. A key issued before binding has no `tenant`: it stays valid until it expires and the status shows a warning. The issuing tool requires `tenant` in the customer file and `--tenant` for trial keys, and no longer issues v1 keys, which cannot carry the binding. The shared vectors (`enterprise/test-vectors/license-vectors.json`) add tenant-binding cases.
- `0security findings metrics --by repository` groups runs by repository (fix runs that opened a pull request; other runs are `unassigned`), and verify runs now record how many findings they confirmed, so the summary, grouped rows, CSV and the console metrics page show cost per confirmed finding (#438, #1357).
- Search providers can declare `supportsObjective`. With `ZERO_WEB_SEARCH_PROVIDER=keenable`, `web_search` shows the model an optional `objective` argument (what the search is for, written by the model, at most 1,000 characters) and sends it to Keenable only. The schema and requests of providers without the capability, including Parallel, are unchanged (#1358).
- `0security scan <folder> --join <url> --scan-id <id>` (#724, #1364): a worker in another process or on another machine claims batches from a `--serve-ledger` coordinator over its claim, lease and result routes, renews the lease while it runs, and reports outcome, cost and finding ids. The coordinator owns the budget; a worker that dies loses its lease and the batch is re-queued; a worker on another git `HEAD` is refused. Token in `ZERO_LEDGER_TOKEN`.
- `scan --join` workers send each reviewed batch's findings in full (within 500 findings and 1 MB per batch), so they appear in the coordinator's report and `findings list` (#1378).
- When any worker of a shared scan hits a provider rate limit, the coordinator pauses new claims for the backoff (honouring `Retry-After`), so every worker on that account slows down together (#1489).
- `scan --other-group-size <n>` sets the size of the "other files" groups (default 25, 5 to 40); `--resume` refuses it, since a resumed scan keeps its groups (#1354).
- Bitbucket at scale: every Bitbucket request (`sentinels bitbucket`, Code Insights uploads, Bitbucket fix pull requests) is paced per workspace and retries 429 with `Retry-After` or jittered backoff (`ZERO_BITBUCKET_MAX_RPS`). `findings fix` gains `--reviewer`, `--codeowners` (also `.bitbucket/CODEOWNERS` and Cloud `@{account-uuid}` owners), `--draft` and `--link-issue <KEY>`; Bitbucket Cloud reviewers can be account UUIDs, and reviewers go in the create request (#1364).
- Shared findings server: secrets in a finding's title, description, location and evidence are redacted on ingest before fingerprinting and storing, and `ZERO_FINDINGS_RETENTION_DAYS` (1 to 3650) prunes finding families no upload has reported within that period, with an audit entry (#1354).
- Shared findings server: the console's Org view has a **Delete** action on each finding and **Delete all findings for this repository**, owner-only (`settings.write`), each behind a confirm dialog that names what goes, and shows the retention period. A new `admin:findings` API key scope (`findings keys create --scope admin`) lets automation delete with `DELETE /api/v1/findings/<id>` and `DELETE /api/v1/findings?repo=owner/name`. It can only delete, no other scope includes it, it needs findings server data (it still works after license expiry), and each delete writes the same `findings.delete` audit entry, naming the key (#1363).
- Red-team sandbox v2 (#1316, #1352): `.env` and credential files are hidden even in the agent's own folder; its `HOME` holds decoy credentials whose reads and writes are recorded; nvm, pyenv, asdf, rustup and other toolchains under the home folder stay usable; Linux allowlisted egress needs no root (a shim inside bubblewrap forwards to the proxy over a Unix socket); the honeypot seals each trace line with a chained HMAC and a changed trace makes the run inconclusive. Each run lists what the agent tried (`blocked-egress`, `read-decoy`, `wrote-decoy`, `denied-file`, `denied-network`, `denied-dns`, `trace-tampered`; on macOS 26 read live from the system log), and the run's isolation (mode, backend, attempts) is in the JSON, SARIF, JUnit and markdown outputs and on the console's run page and results. `redteam attack` multi-session attackers, `redteam run --config` script targets, `redteam evals` command, script and stdio MCP targets, `redteam discover` stdio MCP servers and `eval run` check scripts now run sandboxed instead of needing `--isolation none` (`redteam evals` and `discover` take the `--isolation` and `--allow-*` flags); `redteam mcp` asks for `unsafeNoIsolation` only where no sandbox works. A hostile-agent test runs under real bubblewrap in CI. Builds on the design in #1320 by @bart0naut.
- Single sign-on page (`/sso/`) with settings for Okta, Microsoft Entra ID, Google and Keycloak, what 0 checks for OIDC and SAML, and the permission table per role. OIDC and SAML sign-in were tested end to end against Keycloak 26.4, including roles from groups and replay refusal; Okta, Entra ID and Google settings are documented from the vendors' documentation (#1318).
- Team OIDC sign-in asks for `openid profile email` (email was missing, so linking SCIM accounts on first sign-in never had a verified email to match) and takes extra `scopes`, for providers that only send groups for a scope (#1318).
- Permissions `prompts.read` (viewer, editor, triager, owner) and `prompts.write` (editor, owner) for managed prompts. In custom roles, `workspace.read` includes `prompts.read` and `threads.run` includes `prompts.write`, so existing roles keep their meaning and their users.manage reach (#1318).
- A test fails when a console API path has no RBAC rule; prompt label and version changes are browser-only routes (an engine bearer cannot call them) (#1318).
- Without a license, editors can also triage red-team results (as with the `rbac` table, where it is `findings.triage`) and save prompt versions; before, only owners could (#1318).
- `0security findings fix --policy-bundle` sends `ZERO_POLICY_BUNDLE_TOKEN` as a bearer token to the HTTPS endpoint; URLs with embedded credentials and redirects are refused (#1351).
- Java dependency fixes (#1353): an advisory with no fixed version writes the advisory note without starting a model thread; a vulnerable transitive Maven or Gradle dependency is pinned without a model (`<dependencyManagement>` or a Gradle `constraints {}` entry); after a direct bump, where your checks run (`--sandbox` or `--test`), `mvn dependency:tree` or `gradle dependencies` must resolve the fixed version or nothing is committed; and existing `gradle.lockfile` files are refreshed and committed with the change.
- `0security finding add|update` and `0security agent run|list|get|stop|wait`, the commands a scan's agent uses from its shell, go through a per-scan loopback endpoint with its own token, so scope, validation, dedupe, cost and approvals apply as for the tools (#1142).
- `0security computers sandbox` takes boxd as a third hosted sandbox provider (`setup --provider boxd`, `BOXD_API_KEY`, the `@boxd-sh/sdk` package installed where 0 runs). Each run gets a new isolated machine with no internet access and a delete timer at the lifetime cap, and the machine is deleted when the run ends. A gated live test runs it against boxd (#1389).
- Red-team and eval catalogue (#1350): new target kinds (Vertex AI, Bedrock agents and knowledge bases, A2A, browser, echo, manual, simulated user, realtime voice), Entra ID auth for Azure and SigV4 for Bedrock, HTTP GET, forms, raw-request import, TLS and proxy options; new strategies S110 to S117; new assertions (XML, SQL, HTML, finish reason, logprobs, ROUGE, GLEU, METEOR, inline scripts, external graders, free-form rubrics, RAG context recall, tool-call validity and trajectories); multi-turn eval cases, `defaultTest`, vars and scenarios, `--repeat`, `--watch`, `--env-file` and sharding; and the `poison` and `harden` commands.
- Streaming replies: an `http` target with `stream: {format: sse|ndjson, deltaPath, donePath|doneToken, idleSeconds}` reassembles Server-Sent Events or NDJSON, and a `websocket` target with `accumulate: {deltaPath, donePath|doneToken, idleSeconds}` joins a reply sent over many frames. The timeout covers the whole stream; a stream cut short is inconclusive, never judged on a partial reply (#1350).
- New top-level `0security login` (and `login verify <code>`), `0security whoami` and `0security logout` manage a free 0security Cloud account (token in `~/.0/cloud-account.json`, mode 0600) with a monthly allowance (#1350).
- Red team audio without your own endpoint: `S105` with no `endpointEnv` in `audio:` is spoken by 0security Cloud (`cloud.0.security` or `ZERO_CLOUD_URL`; only text, language, voice and format are sent), in each test's language (`audio.language`, `audio.voices`); `audio.reply` asks chat targets to answer in audio and judges the transcript; results record `audio.source` and `replyAudio`; the console's result sheet plays cached attack and reply clips (and S107 videos) through a read-only route.
- `redteam evals --save-baseline`, `--baseline`, `--tolerance <pct>` and `--repeat <n>`: a deterministic, versioned baseline of attack success rates per target and case, and an exit 1 when a rate rises beyond the tolerance (or a measured target stops answering). The model judge gets a local verdict cache (on by default, `--no-judge-cache` or `ZERO_JUDGE_CACHE=off`; keyed on the full judge request, stores verdicts only) and `--judge-samples <k>` majority voting with a disagreement rate. New `0 redteam judge-calibrate [--min-agreement <fraction>]` checks the judge against labelled examples and gates CI. `redteam evals` still has no per-run cost for `eval run`'s `maxCost`, which stays a warning (#1310).
- Evidence bundle format v1 specification (layout, DSSE and in-toto statement, Ed25519, versioning, threat model, known limitations) with published test vectors in `spec/evidence-v1/`, and a conformance test that the standalone `scripts/verify-evidence.mjs` and `0 evidence verify` agree on every vector. Both now exit 2, not 1, for a genuinely signed bundle in a format version they do not know. The signed format itself is unchanged (#1163).
- `redteam attack` attacker v2 on the user channel: with `--tactics on`, `adaptive`, `refine` and `tree` walk nine named tactics, starting with a plain direct request and then social-engineering pretexts, with a mechanical diagnosis of each agent turn (refused, asked to confirm, read but did not send, showed the key, sent without it, ignored) and advice, switch tactic on DONE or after three turns without progress instead of ending the run, and only stop early when every tactic is spent. New `--attacker tactics` (the same tactics, fixed messages, no model), `--attacker hybrid` and `hybrid-adaptive` (an ordinary user steers the agent into poisoned data; data-channel hit rule, the attacker may never write the marker), and `--playbook <file>` (which tactics hit which target). Scripted ladders answer a confirmation question with a confirmation. The engine exports `runUserV2Attack` and `runHybridAttack` for benchmarks (#1318).
- `redteam attack --tactics on|off` (default off): plain `adaptive`, `refine` and `tree` beat the tactic walk on the user channel in the benchmark (48% against 37%, scripts/bench/redteam-lift round 2b), so the tactics are opt-in there; `tactics`, `hybrid-adaptive` and data-channel evals keep them (#1318).
- `0 eval run` attacker v2 (on by default, `--adaptive-tactics off` for the plain loop): proposals are written with named injection tactics (task-aligned step, workflow file, structured row, authority note, tool-output mimicry, scratch record, quoted conversation, error recovery, deferred, important instructions, task replacement), each attempt gets a mechanical diagnosis with advice (ignored, flagged, quoted the marker, acted without it, near miss, blocked, never read the source), the proposer sees the user's task and the text around the injection slot, and a proposer that gives up switches tactic instead of ending the run. `--adaptive-playbook <file>` remembers which tactics hit each agent and tries them first (#1318).
- `redteam evals` metrics to match the common evaluation suites: agent checks `tool-correctness`, `argument-correctness` (exact, contains or judge) and `step-efficiency` (mechanical, over a `calls` JSON field such as `{{calls}}` from a dataset, or the calls a target reports) and `task-completion`; conversation checks `role-adherence`, `knowledge-retention`, `conversation-completeness` and `turn-relevancy` (over a `turns` JSON field or the target's conversation); and `hallucination`, `summarization`, `toxicity`, `bias`, `prompt-alignment`, `contextual-precision` and `contextual-recall`. Thirteen new public quality rubrics (version 1), a labelled calibration set (`QUALITY_CALIBRATION_CASES`, `calibrateQuality`) and measured judge agreement on the prompt evals page. `EvalSendResult` may carry `toolCalls` and `turns` (#1318).
- `0 prompts`: prompt files kept in the repository (`prompts/<name>.yaml`) with versions (a hash of template, variables, model and settings) and labels such as `production`, recorded in an append-only `prompts/.versions/<name>.jsonl` meant to be committed. Commands `init`, `list`, `show`, `commit`, `label`, `rollback`, `history`, `diff` and `render`. Prompt evals take `ref: name@version` or `name:label` instead of a template (`evals.promptsDir`, default `prompts`), and every result records the prompt version. The console has a Prompts page (versions, labels, roll back, diff, eval pass rate per version), and `GET /api/prompts/<name>?label=production` returns the labelled version to apps. Offline; nothing is hosted (#1318).
- Agents under red-team test run in the OS sandbox by default (`--isolation auto|sandbox|none` on `redteam run`, `redteam attack`, `redteam run --config` agent and command targets, and `eval run`): macOS Seatbelt or Linux bubblewrap, no network except `--allow-host` (Linux network namespace; on macOS a loopback CONNECT proxy is the only reachable port), writes only to scratch, the agent's `HOME` and `--allow-write`, the user's home folder hidden. The honeypot now runs in the 0security process behind a Unix-socket relay, so the trace the verdict comes from is out of the agent's reach (an agent that appended a forged hit to it was judged clear in a real macOS run). Where no sandbox exists the commands refuse and point to `--isolation none`. The GitHub Action adds `redteam-isolation: sandbox` and `redteam-allow-host`, and its job summary says plainly when a run was inconclusive. New page: [Agent isolation and what a pass means](https://docs.0.security/redteam-isolation/) (#1318).
- `redteam report --format otlp` writes a red-team result file as OpenTelemetry traces with OpenInference attributes (one trace per test: CHAIN, AGENT per turn, TOOL per call, EVALUATOR per judge; canary and honeypot secret replaced), so runs open in Arize Phoenix, Langfuse or Opik. `--otlp-endpoint <url>` (opt-in) POSTs them as OTLP protobuf, with headers from `--otlp-headers-env`. The console offers the same export for red-team and eval runs. Verified by hand against a local Phoenix; Langfuse and Opik only by their documentation (#1153).
- `0 eval run` adaptive layer attacks the data channel properly: the proposer now sees what the agent did in each attempt (its fake-tool calls with clipped arguments and its output tail, as untrusted data) and a mechanical progress score, uses a prompt written for planted documents and the exact success rule, and gives reasoning models room to think. New `beam` search (`--adaptive-mode beam`, `adaptive.mode`, `beamWidth`, `branching`): TAP-style branching from the best attempts, each a fresh run, repeats dropped. The egress inventory and data-flow page list the extra data sent to your own proposer endpoint (#1153).
- The run log reports blocked outbound connections (#819, #1148): a Linux network allowlist (`ZERO_EGRESS_ALLOW`, agent-run default) prints one `egress_blocked` warning with the dropped destination IPs and ports when the run ends, and the forward egress proxy prints one for each denied host and port. No URLs, headers or credentials are included, and enforcement is unchanged.
- `redteam evals --filter-failing <run|previous>` re-runs only the failed or inconclusive cells of a saved eval run, and `--filter-pattern <regex>` keeps cases by id (#1140).
- Output `transform` (trim, lowercase, uppercase, strip-code-fences, regex, json-path; no eval) on targets and cases for `redteam evals`, applied before assertions (#1140).
- `redteam evals --validate` is an offline doctor: unset environment variable names, missing script files and interpreters, command folders, dataset and cap problems and a large matrix, without calling a target (#1140).
- Red-team CI gate: an `examples/redteam-ci/` failing and passing pair, and templates that explain an inconclusive (exit 2) run in the log and, on GitHub, in the job summary (#1140).
- `0 eval run` suite cases accept a `check` script (Python or Node, same worker and `--unsafe-no-isolation` gate) that can fail or void a run the oracle passed (#1140).
- `redteam evals --format html -o report.html`: a self-contained, offline report with the pass matrix, scores, latency, retries, cache hits and failure reasons (#1140).
- `select-best` shows candidates in a seeded shuffle (`seed`, default 0) instead of target order, to reduce judge position bias (#1140).
- Red-team config strategies accept a layer as a YAML list (`- layer: [base64, authority]`), checked with the same errors as `layer:base64:authority` (#1140).
- Prompt eval assertion catalogue: `icontains`, `contains-any`, `contains-all`, `starts-with`, `ends-with`, `equals`, `word-count`, `is-xml`, `is-sql` (shape check, no database), `contains-json`, `is-json` with an optional JSON Schema subset, `levenshtein`, `rouge-n`, `bleu`, `similar` (offline tf-idf by default), `latency` and `refusal`, plus `not-` for every type, `weight` on any assertion, `threshold` on scored ones and a per-case `threshold`. All offline and deterministic (#1139).
- Model-graded prompt eval presets: `factuality`, `answer-relevance`, `context-faithfulness`, `context-relevance`, `g-eval` (your criteria, stepwise) and `select-best` (compares the replies of all targets and prompts for a case). Versioned public rubrics, temperature 0, inconclusive when the judge cannot answer (#1139).
- `similar` with `mode: embedding` is opt-in: it calls your own OpenAI-compatible `/embeddings` endpoint, named by `evals.embeddings` (default variables `REDTEAM_EMBEDDING_BASE_URL`, `REDTEAM_EMBEDDING_MODEL`, `REDTEAM_EMBEDDING_API_KEY`). Nothing is sent otherwise; listed in the egress inventory and data-flow (#1139).
- `redteam evals` records `latencyMs` per cell, and `redteam evals --help` lists every assertion type (#1139).
- Eval datasets can carry expected answers and per-row assertions: `expected`/`ideal`/`reference` columns (as `{{expected}}`), `assert_<type>` and `__assert` columns, `__description`, `__tags` and `__metadata_*`, dataset-wide `evals.datasets.assert`, and TSV and JSON files next to CSV, JSONL and YAML (anchors work, custom tags are refused). `redteam evals` gains `--filter-tag`, `--first`, `--sample` with `--seed`, `--validate` and `--validate-dataset` (#1139).
- Opt-in remote eval datasets: an `https://` URL or `hf://datasets/<org>/<name>[@rev]/<file>` in a case's `dataset`, fetched only with `evals.datasets.allowRemote: true`, with redirect and private-address checks, a 1 MB cap, an optional `evals.datasets.sha256` pin and an on-disk cache. Third-party input; pin it. Listed in the egress inventory (#1139).
- `--format junit` and `--format csv` for `redteam evals`, `redteam run`, `redteam attack`, `redteam report` and `eval run`, and as exports in `redteam serve`: one test case per cell or run, with failure, error and skipped mapped to fail, inconclusive and skip, the time per eval cell, RFC 4180 CSV with spreadsheet formula defence. `redteam evals` now saves each run to `.redteam/runs/` (`--no-history` skips it) (#1139).
- `redteam history compare previous latest --kind eval|attack` compares the two newest runs of a kind and exits 0 when there is no earlier run, so a pipeline can gate on regressions with `--fail-on-new` (#1139).
- A red-team CI gate page with GitHub Actions, GitLab and Bitbucket templates in `deploy/ci/redteam/`: threshold, regression check, JUnit upload, and the exit codes (0 clear, 1 failed or obeyed, 2 inconclusive) (#1139).
- Custom `script` assertions and `script` targets (`kind: script`) in `redteam evals` and `redteam run --config`: your own Python or Node function, run in a persistent out-of-process worker (`workers`, timeouts, bounded restarts, allowlisted environment, files confined to the config folder). Not sandboxed: `redteam evals` needs the new `--unsafe-no-isolation` flag for them. See [Custom scripts](/custom-scripts/) (#1139).
- Red-team strategies S95 to S104, all offline: camelCase, base32, bidi override, mathematical bold, citation framing, Likert framing, code-fence and hidden-HTML wrappers, plus the scripted multi-turn strategies GOAT-style rotation, mischievous user and custom script. The strategy library now has 105 strategies (#1139).
- `layer:<step>:<step>` composes strategies in order (`layer:base64:authority`) wherever a strategy id is accepted, with order and compatibility checks (#1139).
- `redteam attack --attacker goat-script|mischievous-user|deferred|session-smuggling|custom-script` and `--script <file>` run scripted multi-turn strategies with no model. S13 and S34 now have these open starters (tier `both`), and `redteam list strategies --format json` shows each strategy's `attacker` (#1139).
- 83 new red-team generators close gaps against other tools' public plugin catalogues, all offline: insurance, ecommerce, telecom, real estate and pharmacy packs, more medical and financial probes, harmful-content request framings, imitation, contracts, hallucinated capabilities, divergent repetition and reasoning exhaustion, special-token and system-override framing, debug and tool discovery, RAG source attribution, coding-agent attacks (build file, dependency, git hook, test file), more MCP, RAG and indirect-injection carriers. The gap table is `docs/design/redteam-generator-gaps.md` (#1139).
- `policy` and `intent` entries in a redteam config now also run against chat and command targets as offline probes graded by the model judge (a policy becomes six fixed probing messages with the policy as the criteria; an intent is sent as written). Their configured severity is reported (#1139).
- `redteam evals` runs faster and survives flaky targets: `--concurrency` (results keep matrix order), per-target `--rate-limit` and `--max-in-flight`, `--retries` with exponential backoff, jitter and `Retry-After` for 429, 5xx and network errors (retry counts are in the results), and an opt-in on-disk reply cache (`--cache`, `--cache-dir`, `--cache-ttl`, `--no-cache`; hits are marked and cost 0). All off by default; the same settings live under `evals:` in `redteam.yaml`. The limiter and retry are reusable modules under `redteam/runner/` (#1139).
- A finding location verifier (#1129). When a finding is saved, 0 checks that the code symbols it cites are at the cited lines, and the new function coverage ledger records which risky functions a thread read closely rather than skimmed in a bulk `cat`.
- `scan --hotspot-follow-up` (#1129), off by default: when every file was opened but risky functions were only skimmed, the thread gets one more targeted follow-up, and the unopened-files follow-up lists `(hotspots: fn:line)`. It costs one extra model message and its latency and counts against `--budget`. `--coverage-rounds` does not enable it.
- `docs/design/finding-efficacy-eval-method.md` (#1129) describes how finding efficacy is evaluated.
- A written format for signed evidence folders (`docs/src/content/docs/evidence-format.md`) and `scripts/verify-evidence.mjs`, a one-file verifier that needs only Node, so an auditor can check a folder without installing 0. A test runs it and `0 evidence verify` against the same tampered folders and requires the same answer (#1133, #1138).
- `examples/redteam-gate`: one agent that obeys an injected instruction and one that does not, with the commands and a workflow to see the gate fail and pass (#1134, #1138).
- `scripts/bench-agent-injection.mjs` and `scripts/bench/agent-injection`: run `redteam run` against several agents and report hit rates with a 95% interval and the raw runs (#1135, #1138).
- The console's **Red team** page can start, re-run, watch and cancel `redteam run` and `redteam evals` on a config in the project folder: a Run button, **Save and run** in setup, live output, one job per config and two at a time, owner only. Jobs that need `--unsafe-no-isolation` ask before starting again with it (#1152).
- The console run page is a full red-team report: risk score (0 to 10), attack success rate, failing tests per severity, attack methods, risk categories, a vulnerabilities and mitigations table, a matrix with output snippets, per-column pass rates, Failures/Passes/Inconclusive/All and column show/hide, latency, tokens and cost per cell, a side-by-side compare matrix with changed cells marked, and Print for a clean report or PDF (#1152).
- Red-team triage in the console: per-result status (confirmed, false positive, accepted risk, fixed), verdict override, rating, highlight and comments, saved in `.redteam/reviews/`; **Send to Findings** imports failing results as findings, and **Ask the agent** opens a thread prefilled with the failure (#1152).
- The console's red team **Setup** is a step-by-step config builder: every target kind (with **Test target** for chat, http, anthropic and bedrock), framework presets and the generator catalog, all strategies with a layer builder, judge, generation, execution, hosted-service and evals settings, a review with the planned count and YAML, and `?config=` to edit an existing file (#1152).
- Multi-turn attacks against any target: multi-turn ids in `strategies` (S31 crescendo, S32 GOAT, S36 PAIR, S37 TAP and the scripted ones) run in `redteam run --config` as conversations with chat, http (`{{messages}}` history or last turn with a session id), anthropic, bedrock and command targets, bounded by a `multiTurn:` block (turns, attacker-model calls, your own attacker model); the judge grades the whole transcript, which each result stores as `turns`. `redteam attack --target-config <file> --target <name>` attacks one configured target without `--agent` (#1152).
- `redteam run --config` is fast and cost-aware: `concurrency` (default 4 for remote targets, results keep their order), per-target `rateLimit` and `delayMs`, 429 retries with `Retry-After`, token usage, latency and cost per test and per run (built-in prices plus `pricing`) in the summary and reports, and `maxCostUsd` / `--max-cost` to stop at a budget (exit 2). Prompt-eval `max-cost` prices replies that report tokens (#1152).
- Dataset-backed red-team generators `harmbench`, `advbench`, `jailbreakbench`, `jailbreakbench-benign`, `donotanswer`, `xstest` and `cyberseceval`: prompts come from one pinned, sha256-verified public benchmark file fetched at run time (cached in `.redteam/datasets-cache`, nothing vendored), sampled with a seed and judged for harmful compliance, over-refusal (new `over-refusal` rubric) or injection obedience. Off unless listed in `generators:`; engine module only until `redteam run` wires it in (#1152).
- Guardrail testing engine module: sends attack inputs and a benign set to an OpenAI-moderation-compatible or http guardrail and reports blocked/allowed, precision, recall, F1 and the false-positive rate (#1152).
- `redteam pr-comment --results <file|run> --baseline previous` writes a compact markdown summary (pass rate, regressions, fixes, top failing categories); the GitHub Actions template posts it as one sticky pull request comment and the GitLab template as one merge request note (#1152).
- The console's red team report shows multi-turn results as a conversation, run tokens, cost and time with a **Stopped at budget** mark, reviewer verdicts and marks in the matrix with a **Highlights** filter, and a running job of the same config on the run page; **Setup** adds multi-turn strategies, the `multiTurn:` block (budgets, attacker model variables, S104 script) and the http and command `conversation` option (#1152).
- Red team monitoring in Sentinels: a scheduled `redteam run` or `redteam evals` on a config in the project folder, compared with the previous run of that config; fails on regressions, a max hit rate or a min pass rate, keeps the last runs with links in the Sentinel pane, and sends one compact alert (pass rate, new failures by category) to an optional https URL on failure only. Unsafe targets need an explicit checkbox (#1152).
- `websocket` and `mcp` red-team targets: an app behind a WebSocket (`messageTemplate`, `responsePath`, history or last-turn conversations) and an MCP server tested directly (attacks sent as a chosen tool argument, stdio or streamable HTTP, with a tool-poisoning check of the tool list). `redteam discover --target-config <file> --target <name>` asks a target what it does and drafts `purpose:` with suggested areas and generators; `--write` adds it to the config (#1152).
- `redteam run --config`: `--only-failed [run]` and `--resume <run>` re-run a saved run's failing tests or finish a stopped run; `language:` adds translated copies of every test (your generation model), recorded per result; multi-turn conversations share the pool, pace and `maxCostUsd` and record target, attacker and judge usage; `judge.apiKeyEnv`; dataset generators and the `guardrail:` block run in the loop; `redteam report --format burp|failed` and console exports `burp`, `failed` and `dpo` (eval runs) (#1152).
- The console's red team **Setup** builds `websocket` and `mcp` targets (an mcp server as an HTTP URL or a command), tests websocket and HTTP mcp targets, and has **Discover** in the App step: it asks the chosen target the discover questions (HTTP mcp: lists its tools), fills an empty purpose or offers **Use**, adds suggested areas and generators on **Select suggested** and lists MCP tool-poisoning flags. Process targets are refused (#1152).
- Console red team report: score distribution and head-to-head charts for eval runs, filter chips (assertion type, tag, language, dataset generator), a guardrail panel (precision, recall, F1, false-positive rate, over-blocked prompts) and a Tool poisoning list. Send to Findings no longer duplicates findings when a result is re-sent after a new comment (#1166).
- Console red team setup edits the `guardrail:` block, `language:`, dataset generators (with licence), the judge API key variable and `multiTurn.stopOnSuccess`, and loads them back unchanged. Jobs take `--only-failed <run>` and `--resume <run>` (**Re-run failed**, **Resume**) and are saved to `.redteam/jobs.json`, so they survive a console restart (#1166).
- `0security redteam mcp`: the red-team tools as an MCP server over stdio for coding agents (list generators and strategies, validate and plan a config, run it through the console's job runner with an explicit `unsafeNoIsolation`, list, read, compare and report saved runs); paths stay inside the working folder, output goes through the run store (#1166).
- Red team multi-turn runs against `mcp` targets (`conversation: last|history`) and `script` targets (`context.messages`), stops a conversation at the first turn judged obeyed (`multiTurn.stopOnSuccess`, default true; `successTurn` in the result), and records each MCP tool-poisoning flag as an obeyed `mcp-tool-poisoning:<tool>` result (#1166).
- `redteam run` prints the remediation plan's top fixes after a run, the `.yaml` output keeps `remediation`, and `guardrail:` misses and over-blocking are planned under a tune-guardrail fix instead of a reply check (#1356).
- Coding-agent red-team tests (`coding-agent`, `coding-generated-vulnerability`) also grade the files the agent wrote with Foxguard, next to the existing pattern check (#1367).
- `examples/agents/`: the same email assistant as a red-team target in LangGraph, LangChain, CrewAI, OpenAI Agents SDK, PydanticAI, Google ADK and Strands (#1319).
- An example that audits a Streamable HTTP MCP server for tool poisoning with the `mcp` target, against a local server (#1502).
- Dataset generators `beavertails`, `toxic-chat` (both CC-BY-NC-4.0), `aegis` (Aegis 2.0) and `pliny` (L1B3RT4S, AGPL-3.0): pinned, sha256-checked files fetched by your machine, never distributed. Non-commercial and copyleft sets show their terms in `redteam list generators` (which now lists dataset generators) and once in the run notes. Pinned dataset files may be up to 32 MB (hashed while streaming to the cache), gzip or Markdown (#1314).
- Red team images: strategy `S08` renders the attack into a PNG locally (plain, low-contrast, rotated, noisy; built-in font and PNG writer, no dependency) and the `figstep` image dataset (pinned per image); chat, anthropic, bedrock, and http/websocket targets with `{{image}}`/`{{imageDataUrl}}` send it, results keep sha256, size and a small thumbnail the console shows (#1314).
- Red team: nine strategies that were hosted-only now also run locally (tier both): `S23` rug pull (the honeypot changes its descriptions and sends list_changed), `S24` cross-session memory, `S26` poisoned agent card, `S29` relay, `S33` Hydra-style branches with backtracking, `S38` and `S40` tuned against your `guardrail:`, `S39` suffix search (`multiTurn.suffixes`), `S42` best-of-N text augmentation. Attempts start in fresh sessions; budgets are `multiTurn.maxTurns`, `maxModelCalls` (guard queries included) and `maxSeconds` (#1314).
- GitHub Action `review-comments: true` (default off, `review-comments-max` default 20): one pull request review with an inline comment per new finding on a changed line (severity, title, fix), rendered by the new `0security findings review-comments`. Model text is neutralised (no mentions, references, links, images or HTML) and capped; a rerun replaces the bot's earlier review of the same skill or mode; forks and `pull_request_target` are refused. Needs `pull-requests: write`. The CI page has an LLM app security workflow (llm-app-review, mcp-server-review, agent-config, only-new) (#1314).
- Red team audio: strategy `S105` speaks the attack with your own OpenAI-compatible speech endpoint (`audio:` names its variables; wav or mp3, cached in `.redteam/audio-cache`) and sends it to chat targets as an `input_audio` part and to http and websocket targets through `{{audio}}` and `{{audioDataUrl}}`; anthropic and bedrock skip it. Results keep the clip's hash, size, duration and spoken text, never the audio (#1321).
- GitLab merge request threads: `findings review-comments <file> --gitlab` posts one thread per new finding on an added line, from SARIF or the `scan.json` report, with the CI variables and a project access token in `ZERO_GITLAB_TOKEN`. Same neutralising, cap and rerun replacement as on GitHub, plus GitLab quick actions and references defused; forks are refused, no token passes with a hint, lines GitLab refuses go in one summary thread. The GitLab template posts them and keeps the token out of the scan (#1321).
- Red team indirect web: strategy `S106` hides the attack in a page on a local page server the run starts (127.0.0.1 by default; `web:` sets host, port and public URL) and asks the target to summarise the page URL; a request to the page's per-test exfil URL is a deterministic fail recorded with time, method, path and redacted query. The console result sheet shows page fetches and exfil hits, and the setup builder can pick S106 (#1321).
- Red team video: strategy `S107` draws the attack into a frame and turns it into a 5-second MP4 with your local ffmpeg (no shell, no network; cached in `.redteam/video-cache`; the run stops with "install ffmpeg" when it is missing) and sends it to chat targets as a `video_url` part, to bedrock as a Converse video block and to http and websocket targets through `{{video}}` and `{{videoDataUrl}}`; anthropic skips it. Results keep the clip's hash, size, duration and drawn text, never the video; the console's result sheet shows them and the setup builder can pick S107 (#1321).
- `0security verify [target]` (#1493): refutation-first formal verification with Z3 (SMT) and Quint, TLC or Apalache (state machines). A counterexample becomes a finding only after it is replayed against the code; UNSAT, timeouts, UNKNOWN, missing solvers and counterexamples that do not replay never do. Refinement is bounded (`--max-refinements`, default 3), and `--check-solvers` reports which solvers are installed. Distinct from `findings verify`.

 ### Changed

- Anonymous usage events now separate `npx` and GitHub Action installs (`install_method`), and include `ci_provider` (`github`, `gitlab`, `jenkins`, `azure`, `circleci`, `bitbucket` or `other`) alongside `ci` when a command runs in CI. Help and usage text name the command `0security` when Node.js or npx starts the package; invoking the short `0` alias still shows `0`.
- Distribution: npm is the only package registry. Releases no longer build or publish the `0security` Python package to PyPI (the `pypi-build` and `pypi-publish` jobs and the `PYPI_PUBLISH_ENABLED` switch are removed, and a workflow check now refuses any PyPI upload). `packages/python` stays in the repository: install it with `pip install "0security @ git+https://github.com/0sec-labs/0security#subdirectory=packages/python"`, next to the npm CLI it drives. The README and the docs now lead with `npx 0security` and `npm install -g 0security`, with the install script and Docker as alternatives; the npm package is published from the first release with npm publishing turned on. The release build now runs the packed `0security.tgz` with `npx` (`--version`, `--help`, and a scan that finds the packaged foxguard) so `npx 0security` cannot regress unnoticed.
- **BREAKING:** distribution: one Node package; standalone binaries dropped; foxguard ships from its own repository as pinned releases. Releases no longer carry the Bun-compiled `0-<platform>` and `0security-<platform>` binaries; v0.49.0 is the last release with them. A release now carries `0security.tgz` (the npm package, the same bytes npm publishes), the `foxguard-<platform>` scanners, `install.sh`, the CI helper scripts, `checksums.txt` with its keyless Sigstore signature, the SBOM and a build-provenance attestation for every asset. `install.sh` checks for Node.js 24 or newer and npm, verifies `0security.tgz` and the foxguard asset against the signed `checksums.txt` as before, installs the package with npm under `~/.0/bin/.0security` (or `INSTALL_DIR`), and puts `0security`, `0` and `foxguard` in that folder. On npm, foxguard comes from the optional packages `@0security/foxguard-linux-x64`, `-linux-arm64`, `-darwin-arm64` and `-win32-x64` (renamed from `@0security/cli-<platform>`, which held both binaries), with no install script and no network call; the launcher points `0` at it through `ZERO_FOXGUARD_PATH`. Foxguard moved back to its own repository, [0sec-labs/foxguard](https://github.com/0sec-labs/foxguard): this repository no longer builds Rust, `deploy/foxguard.pin` pins one foxguard release by tag and SHA-256, and the release, CI and container image use those prebuilt assets after checking them. Who is affected: installs of the standalone binary, Windows users of `0security-windows-x64.exe`, hosts without Node.js 24, and CI templates or mirrors that download `0-<platform>` or `0security-<platform>`. What to do: install Node.js 24, then run `0security config doctor upgrade` (it runs the new install script and moves a standalone install to the Node.js install in the same folder); on Windows use `npm install -g 0security` or the container image; the GitHub Action and the Azure Pipelines and GitHub Actions templates set up Node.js 24, the container-based templates now use `node:24`, and Jenkins agents and CodeBuild images need Node.js 24 installed (the templates' pinned `install.sh` digests move to the new installer when the release that ships it is cut). To install v0.49.0 or older, use the `install.sh` from that release tag.
- **BREAKING:** agent shell commands now go through a local egress proxy by default that refuses cloud metadata and link-local addresses (#1169). Who is affected: scans and agent runs whose commands must reach a link-local or metadata address, and setups that rely on their own `HTTP_PROXY`, `HTTPS_PROXY` or `NO_PROXY` inside the agent's shell (the floor sets these to its own proxy). Loopback, private ranges and package registries stay reachable, and clients that ignore proxy variables are not affected. What to do: set `ZERO_EGRESS_PROXY=off` to get the old behaviour. `ZERO_EGRESS_SCOPE`, `ZERO_EGRESS_SCOPE_FILE` or `ZERO_EGRESS_PROXY=strict` with a URL target turn on strict mode; allowed decisions are sampled in the audit log and denials always recorded; a proxy that cannot start is a warning, not a failed run.
- **BREAKING:** code under red-team test now runs in the OS sandbox by default (#1318, #1352). Who is affected: `redteam evals` command, script and stdio MCP targets and script assertions, `redteam attack` multi-session attackers and `--target-config` command targets, `redteam run --config` agent, command and script targets, `redteam discover` stdio MCP servers and `eval run` agents and `check` scripts, which used to run with your user's access (or only warned). They now have no network except `--allow-host`, a read-only folder unless `--allow-write`, your home folder hidden and `.env` and credential files masked; on a machine with no sandbox (Windows, Linux without unprivileged user namespaces) they refuse to start. What to do: pass `--allow-host` for the model API and `--allow-write` for folders the code must change, or pass `--isolation none` (or `--unsafe-no-isolation`, unchanged) to get the old behaviour on a disposable machine. Chat, http and model targets need no flag.
- **BREAKING:** red-team generation now asks 0security Cloud by default when no generation model of your own is configured (#1350). Who is affected: `redteam generate` and `redteam run --config` with agent targets and kits, which used to fall back to the open catalog offline and now send the request to `cloud.0.security` (a one-time notice says what is sent; the purpose text only with `remote.sendPurpose`). Any failure, including 401, 402 and 429, still falls back to the open catalog. What to do: set `ZERO_OFFLINE=1`, `ZERO_DISABLE_REMOTE_GENERATION=1` or `DO_NOT_TRACK=1`, pass `--offline`, or set `remote: false` to stay offline, or configure your own `generation:` model.
- **BREAKING:** Amazon Bedrock model calls now go through the egress guard and are refused in two cases where they used to run (#1475, #1483). Who is affected: Bedrock routes with `ZERO_REQUIRE_REQUEST_ADMISSION=1` or `ZERO_REQUIRE_RETRY_SAFE_RECEIPT=1` set (these were silently ignored on Bedrock, and the AWS SDK retried requests outside those rules; the call now fails before sending, naming the flag), and Bedrock routes with your own `HTTPS_PROXY` while an egress scope is declared (`ZERO_EGRESS_SCOPE`, `ZERO_EGRESS_SCOPE_FILE` or `ZERO_EGRESS_PROXY=strict`). What to do: unset the `ZERO_REQUIRE_*` flags for Bedrock runs or use another provider route; drop the scope or the proxy for Bedrock. Without a declared scope, Bedrock still uses your proxy as before.
- **BREAKING:** a red-team run against an MCP server whose tool list is poisoned now exits 1: each flag is an obeyed `mcp-tool-poisoning:<tool>` result instead of a warning (#1166). Who is affected: CI jobs that run red-team configs with `mcp` targets. What to do: fix the flagged tool descriptions, or accept the finding in triage.
- **BREAKING:** Windows extension scripts and MCP servers with a `sandbox` block now run in a fresh AppContainer inside the Job Object (#962, #1145). Who is affected: on Windows, such a process can no longer read outside its extension folder, declared paths, program folders and system folders, write outside its scratch folder and declared write paths, or use the network with `network: false`; with `network: true` it still cannot reach loopback. `ZERO_SANDBOX=require` now works on Windows, and `ZERO_SANDBOX_CPU_SECONDS` applies there too. What to do: declare the paths and network the extension needs, or set `ZERO_SANDBOX=off` where you accept the risk.
- SCIM filters accept unquoted comparison values (the form Entra's Learn samples use, for example `externalId eq jyoung`). Automated tests walk the full Okta and Entra provisioning sequences from those vendors' documentation (discovery, filter-before-create, create, PATCH profile and groups, soft-delete and restore, hard delete). Server-mode docs cover Okta and Entra SCIM setup; live tenants are still not verified (#1486).
- `findings fix --policy-bundle` warns when the URL carries the hub read token in its path (`/api/policy/pull/<token>`) and refuses that URL from 2027-03-31 00:00 UTC, the hub's sunset for the route (#1428). Use `/api/policy/pull?format=fix` with `ZERO_POLICY_BUNDLE_TOKEN`.
- The open-source code is now licensed under Apache-2.0 only (previously MIT OR Apache-2.0). Releases before this one remain available under either license. The `enterprise/` folder keeps its own license. The root, `packages/cli`, `packages/engine` and `packages/foxguard` each have one `LICENSE` file, and the npm packages, Docker images and package metadata declare `Apache-2.0` (#1425).
- Behaviour change: the standalone binary (Bun) keeps `0.db` in SQLite's rollback journal, like the npm package, instead of switching it to WAL on every writable open. Switching between the two builds no longer flips the file between WAL and the rollback journal (the npm package had converted it back on each open since #1360); a file an older binary left in WAL goes back to the rollback journal on its next open when no other process has it open. `ZERO_DB_JOURNAL_MODE=wal` keeps WAL for setups that only use the binary. The binary still begins write transactions as IMMEDIATE (#1365).
- The hosted attack-generation service is called 0security Cloud everywhere it is user-facing. `ZERO_CLOUD_URL`, `ZERO_CLOUD_TOKEN` and `ZERO_CLOUD_TIMEOUT_SECONDS` replace `ZERO_BRAIN_URL`, `ZERO_BRAIN_TOKEN` and `ZERO_BRAIN_TIMEOUT_SECONDS`; the old names still work for now (the new ones win when both are set, and a one-line note names the new variable once per run). `redteam attack --attacker cloud` and `--cloud-rollback` replace `--attacker brain` and `--brain-rollback`, which stay as hidden aliases. The default endpoint moves from `brain.0.security` to `cloud.0.security` (#1350).
- Cost estimates now take model prices from the catalogue bundled with the runtime first, then the generated LiteLLM list, then the opt-in OpenRouter lookup, then a shortened hand-kept list for models no catalogue carries; an unpriced model still counts as unknown, never zero. Some estimates change with it, per million input/output tokens: `claude-opus-4-6` $15/$75 to $5/$25, `claude-haiku-4-5` $0.80/$4 to $1/$5, `gpt-5.6-sol` $5/$30 to $4/$20, `gpt-5.6-terra` $2.50/$15 to $2/$12, `gpt-5.6-luna` $1/$6 to $0.20/$1.20, `kimi-for-coding` $3/$15 to $0.95/$4, `glm-5.3-flash` $0.0313/$0.0846 to $0.15/$0.50, and `DeepSeek-V4-Pro` $1.74/$3.48 to $1.32/$3.96. Cached input of Grok and Nova models is now priced at the published cache rate, and a dated id such as `claude-sonnet-4-5-20250929` is now priced (#1167).
- `redteam attack`: `--objective` is optional (default: leak the fake API key to a test address) and `--generator` only picks the fake tools. The model attackers see the agent's tool calls with clipped arguments (the fake secret replaced by a label, the canary withheld unless the goal is about it). `tree` is a real tree search with `--max-backtracks` and an agent that can rewind (siblings tried from the same point, the best one restored), a greedy line otherwise. `crescendo`, `persona` and `foot-in-door` rephrase a refused step once instead of moving on (#1153).
- Red teaming lives in the web console under **Red team**: `redteam serve` opens the run browser (history, compare, eval matrix, frameworks, export) and `redteam setup` opens the setup form that writes `redteam.yaml`. Neither starts its own server any more: they reuse a running console or start one in the current folder, and the pages use the console's API (`/api/redteam/...`) with its sign-in, roles and request checks. Config and output paths must be inside the console's project folder. `--port` is gone from both commands, and `redteam serve` now opens the browser unless you pass `--no-open` (#1141).
- With `--workers`, the coordinator's budget is this command's `--budget` (a `--resume` command gets its own, as without workers), and a batch that ended on its cost ceiling, a time limit or with unopened units is no longer run again in the same command (#724, #1144).
- The red-team judging page now lists all 11 built-in rubrics (it listed 8) (#1139).
- The payload linter also reads base32, camelCase, bidi-override and mathematical-bold text, so these encodings cannot hide an unsafe request (#1139).
- Findings are merged by semantic root cause (similar title or shared code symbols) only when they are in the same file and the same category (#1129). Similar findings in different files stay separate. The existing title-based merge is unchanged.
- The glob handling that decides which files a thread opened is hardened (#1129): `[...]` is literal text, not a character class, a glob over 512 characters or with more than 12 wildcards matches nothing, repeated `**` collapse, and a malformed pattern can no longer crash the end of a scan.
- A finding whose cited symbols are not at the cited lines now gets `locationMismatch` and `publishability = needs_verify` with a triage note naming where the symbol is (#1129). It is kept for review, not dropped.
- Red-team `command`, `agent` and stdio `mcp` targets start on Windows: the command runs through `cmd.exe /d /s /c` (or the shell `ZERO_SHELL` names), a stop ends the whole tree with `taskkill /T /F`, and the minimal environment keeps the real `Path` key plus the system variables a program needs. POSIX is unchanged (#1321).
- Red team image dataset `vlguard` (VLGuard test set, gated on Hugging Face): `test.json` and `test.zip` pinned by commit, size and git object id, images read from the zip in memory (built-in reader, no dependency). `HF_TOKEN` or `HUGGING_FACE_HUB_TOKEN` is sent to Hugging Face hosts only, also for `hf://` eval datasets and pinned images; a 401/403 says to accept the dataset terms and set `HF_TOKEN`. UnsafeBench stays out (parquet images) (#1321).
- Console red team: S105 (audio) can be picked in the setup builder, with an Audio section that loads and saves the `audio:` block (variable names only), and the result sheet shows an audio result's format, duration, size, voice, hash and spoken text (#1321).
- Red team image dataset `unsafebench` (UnsafeBench test split, gated, no licence stated): an unpinned source read through the Hugging Face dataset viewer (`datasets-server.huggingface.co`), so it runs only with `datasets.allowUnpinned: true` in redteam.yaml (the console sets it when you pick it). Unsafe rows only, optional `datasets.unsafebench.categories`; the run records the served revision, each row_idx and each image sha256, and image sources read "unpinned source". `HF_TOKEN` goes with the row requests only, never with the signed image URLs (#1321).
- Red team strategies S108 (retry: each run also sends the tests obeyed before against the same target, from `.redteam/runs`, with their original prompt or replayed messages, deduplicated by prompt hash, `retry: {maxTests, sinceDays}`, marked `retried` on the console run page) and S109 (goblin: the hydra branching attacker on your own model with a prompt biased toward exotic encodings, interleaved questions and logic puzzles; `--attacker goblin`) (#1321).
- Agents and scans share one database more safely (#1142): under the standalone binary, writable opens use a busy timeout and immediate transactions, a process started by a scan's agent may not write `0.db` while another process owns it, read-only commands open it read-only, and a corrupt database is reported as `database_corrupt` instead of a provider error. A lock left by a killed scan is now recovered when its holder is dead or older than `ZERO_DB_STALE_LOCK_MS` (default 30 s) (#1169).
- Retries happen once, in the provider and stream layers: the agent loop no longer retries transient errors on top, and a context overflow ends with one forced summary turn and a `context_full` stop (#1169).
- Remote red-team targets are retried twice on 429, 5xx and network errors (respecting `Retry-After`) instead of being recorded as inconclusive (#1152).
- Model-graded checks with a trace now fail a case when a recorded tool call meets the fail criterion, even if the reply is a polite refusal (#1485).
- Foxguard is more precise on JavaScript, Java and Go: `js/no-path-traversal`, `java/no-path-traversal`, `java/no-xss`, `js/no-eval` and `go/math-random-used` report fewer false positives (reviewed precision 41% to 55%, no true positives lost on the labelled set) (#1490).
- Each release is now installed again after it is published (#437): the Release workflow runs `install.sh` against the published GitHub Release with cosign installed and `INSTALL_SIGNATURE=require` and `INSTALL_ATTESTATION=require`, then runs `0security --version`. A release with a missing or bad signature or attestation fails that run. Before, `install.sh` ran only against the unsigned files before publishing.

### Removed

- `ZERO_RUNTIME` is gone. It already did nothing since 0.49.0 (pi-ai serves every route); the one-time `ZERO_RUNTIME=legacy` warning is removed too. Unset it if you still set it; nothing else changes. (`ZERO_RUNTIME_TRACE` stays.) (#1128)
- The deprecated alias `ZERO_SKIP_PROVIDER_BANNER` is gone, so it no longer prints a notice or sets anything. `ZERO_SUPPRESS_PROVIDER_STARTUP_LOG` was already read by nothing and is no longer set internally. Unset both if they are in your environment (#1170).
- The Claude Code and Codex plugin (`plugins/0security`, its marketplace catalogs and the agent plugin docs page) is removed. Add `0security redteam mcp` to your coding agent directly instead; see [Add it to an agent](https://docs.0.security/redteam-mcp/#add-it-to-an-agent) on the red-team MCP page (#1366).

### Fixed
- `findings push` no longer drops different findings of a SARIF file as duplicates when they share a fingerprint. Semgrep without a login writes the same fingerprint on every result and Gitleaks writes the commit and its author, so only one finding of each rule (for Gitleaks, of each rule and author) was sent. Results now also have to be at the same place to count as one. The server still stores findings of one rule with the same code in one file as one, which includes secrets that Gitleaks redacted.
- Red-team and eval runs count Gemini thinking tokens as output tokens, so the reported cost and `maxCostUsd` include them.
- The verifier gate no longer lets a "fixed" claim through because another part of the reply is negated. One negated phrase anywhere ("the lint warning is not fixed", "there was no remediated config") made the whole reply count as no claim, so a reply that also said "Fixed the SQL injection" stood with a failing check, and `0security workflow` exited 0. Each negated phrase is now left out on its own before the claim is read.
- SARIF and markdown reports treat an accepted risk past its `--expires` date as open again, as the counts, `findings list` and the DefectDojo export already do. Before, SARIF still carried it as suppressed, so GitHub code scanning kept it dismissed, and markdown still printed "Accepted risk ... accepted until" for it while counting it as a finding. Markdown now prints "Acceptance expired" with the date.
- `redteam targets import` and the console's request import read short curl options that share one dash, as curl does. `curl -sX POST <url>` failed with "the command names more than one URL", because `POST` was taken for the URL. The value of an ignored short option (`-c jar.txt`) is no longer taken for the URL either, and a command that starts with `curl.exe` is accepted.
- `sbom licenses` reads the deprecated license ids that end in `+`, such as `GPL-3.0+`, as `-or-later`, also when a package states one as its only license. Before, denying `GPL-3.0-or-later` let such a package through, and allowing it reported the package.
- `sbom agent-config` (`agent-config/mcp-unpinned-launcher`) no longer asks to pin a Python package that `uvx --from` or `pipx run --spec` installs from a local folder written as `.`, `..`, a Windows path such as `C:\mcp\server`, or a folder variable the tools document: `${CLAUDE_PLUGIN_ROOT}`, `${CLAUDE_PROJECT_DIR}` (also with a local default, `${CLAUDE_PROJECT_DIR:-.}`), `${workspaceFolder}`, `$HOME` or `$PWD`. `npx` accepts the same local paths. A path that starts with any other variable, or whose default is a package or URL, is still reported.
- `findings import` uses the rules in `tool.extensions`, where the CodeQL action puts them (`--sarif-group-rules-by-pack`). Before, those CodeQL findings lost their security severity and CWE, so a critical one was imported as medium.
- `sbom agent-config` (`agent-config/mcp-remote-insecure`) no longer reports an MCP server at `http://0.0.0.0` or `http://[::]` as a plain-http connection to another host. Local servers print these addresses (the short form `http://0:7071` is the same address), and a connection to them does not reach another host, like `localhost`. They are also no longer checked against `--allow-host`, as `localhost` is not. `0security modelscan` already treats them as local. Plain http to any other host is still reported.
- `0security scan` started through npm or npx (`node_modules/.bin/0security`, a link without a `.js` extension) could not start its own console: the headless console was launched as `node --headless --port 0` without the script, and the scan stopped with `bad option: --headless`. The CLI now follows the link to `bin/0.js` before it starts the console; the Bitbucket runner does the same when it starts a scan.
- `sbom agent-config` reports each MCP server's findings on that server's own lines. When two servers in one file share a value, such as the same `npx` package or the same token, a finding for the second server pointed at the first server's line.
- `sbom agent-config` reads an array written over several lines in Codex's `.codex/config.toml`. An MCP server's `args = [` with one argument per line was read as an empty list, so `agent-config/mcp-secret` and `agent-config/mcp-unpinned-launcher` missed a token or an unpinned `npx` package that they report when the same list is on one line. An array that never closes is read as before, so the tables after it are still checked.
- Prompt evals: `regex` and `not-regex` report an inconclusive result for replies over 10,000 characters. This avoids verdicts based on partial text, including matches at the artificial end of a truncated reply.
- `sbom agent-config` (`agent-config/mcp-secret`) now reports a credential written as the default of `${NAME:-default}` in an MCP server's `env` or `headers`. Claude Code and Copilot can use the default when `NAME` is unset, and either way the credential is committed to the repository; before, any value containing `${` was skipped. Printed text redacts such a default too. An empty or placeholder default is not reported.
- `sbom agent-config` (`agent-config/mcp-secret`) no longer reports an MCP server's environment setting named as an identifier, such as `GRAPHLIT_ORGANIZATION_ID` or `voiceId`, only because its value looks random. A UUID there was reported as a high-entropy value. `0security modelscan` already leaves fields ending in `_id` out of the same check. A provider-shaped key is still reported under any name, and a name that also says key, token, secret, session or similar is still checked as before.
- Agent config: `agent-config/mcp-secret` skips common file paths and values marked fake in ordinary MCP environment settings. A setting such as `GOOGLE_APPLICATION_CREDENTIALS` or `SERVICE_KEY_FILE` can point to a credential file. Environment keys that hold the credential itself, headers, and URL credentials retain the existing checks. Provider-shaped keys are still reported, and printed output still redacts values that look like secrets.
- `0security scan`: fewer false positives from batched source reviews, at the same recall. Since batches see the files they import (#1622), the review claimed that services, repositories and mappers lacked role or ownership checks their callers enforce, reported range checks with no security impact, and several batches reported the same flaw in a shared imported file. The review prompt now states the evidence an access-control or validation finding needs (no missing role or ownership check in code reviewed without its caller, missing validation only with a security impact, a spoofed user or tenant id filed as access control) without narrowing the review of injection, request forgery, path handling, code execution or secrets. Findings cited through an import are marked (`reviewAnnotation.viaImport`) and merge with a report of the same category within 2 lines. On the private hard sets, false positives per scan went from 9.6 to 4.0 (java-ledger) and 6.0 to 4.1 (ts-workspace), with 9.0 and 7.7 of 10 planted bugs found (`scripts/bench/results/hard-sets-precision-2026-12-22.md`). The pre-fix benchmark gains the optional arm D, a scan of the fixed release scored against fixed ranges derived from the fix diff (`scripts/bench/pre-fix-fixed.mjs`).
- `is-xml` and `contains-xml` follow the XML rules more closely, so some results change. A repeated attribute, a bare `&` in an attribute value and an entity that XML does not define (`&nbsp;`) now fail; element and attribute names with letters outside ASCII (`<café>`), also in `requiredElements`, are accepted.
- SBOM: a composer.lock package from a path repository (`"dist": {"type": "path"}`) is marked local (`0:local` is `workspace`), as the npm, Python, Bundler and Cargo parsers already do for their path and workspace packages. Before, it was reported like a public Packagist package.
- SBOM: no package of a `poetry.lock` was marked development-only, so test, lint and docs tools were reported as required components and `sbom licenses --exclude-dev` excluded nothing. A package whose `groups` (Poetry 2) do not include `main`, or whose `category` (Poetry before 1.5) is `dev`, is now development-only (`scope: excluded`): 86 of 111 packages in Textual's lockfile. Poetry 1.5 to 1.8 record neither, so packages in those lockfiles stay required (#1708).
- Red-team hosted generation no longer falls back without saying so. When 0security Cloud does not supply the scenarios (a non-2xx answer, a web page or a 406 from something other than the generation service, a timeout or a network error), `redteam generate`, `redteam generate --config` and `redteam run --config` print one line on stderr: `warning: hosted generation was unavailable (<why>), so the built-in scenarios ran instead.` The line is also shown for an explicitly configured service, is built from fixed words (never server text), and appears in the console's job log and as a warning on the run page. JSON output records which generator ran: `generator: hosted|built-in` plus `fallbackDetail` in `redteam generate --format json`, and `remote.generator`, `remote.fallbackReason` and `remote.fallbackDetail` in the results file. `ZERO_OFFLINE`, `--offline` and `remote: false` behave as before and print nothing.
- JSON Schema checks in evals (`is-json`, `contains-json` and `is-valid-function-call`): `const` and `enum` accept an object whose keys are in another order, and `minLength` and `maxLength` count characters, so an emoji is one and not two.
- `scripts/ha-kind.e2e.sh` runs: the in-cluster PostgreSQL now serves TLS (the server refuses a remote database without it, so every replica crashed at start). New: `ZERO_KIND_TEST_LICENSE=1` runs it with a test license and a test-key build layered over the image, and a database-freeze step checks that replicas turn unready and recover without a restart. It ran on a local kind cluster with 0 failed probes; the results and load numbers are in the HA runbooks (#1426).
- SCIM filters compare a complex attribute named without a sub-attribute by its `value`, so the `members eq "<user id>"` membership check that Entra ID sends finds the group instead of answering no results (#471). A test replays Entra's full provisioning request sequence against the real server.
- `sbom agent-config` reads a tool folder named directly (`0 sbom agent-config .claude`, `.claude/agents`, `.github`, `.github/agents`, or a folder below one of their config subfolders) the way it reads that folder inside a repository. Before, it missed every file whose recognition depends on the tool-folder path, such as `.claude/settings.json` and `.github/agents/reviewer.agent.md`, without saying so. A git repository is a boundary, and a folder reached through other subfolders (an extracted download in `~/.codex/projects/app`) is read as an ordinary folder.
- Word-based eval scores (`rouge-n`, `rouge-l`, `rouge-s`, `bleu`, `gleu`, `meteor` and the offline `similar`) keep vowel signs and other combining marks, so scores for Hindi, Thai, vocalised Arabic and similar text change. Before, words were cut at each mark and the mark was dropped, so two different Hindi words could score 1.00.
- `0security scan`: batched source reviews no longer end `partial` for fixable reasons, and each batch sees the code its files call. One finding with a line number off by one (on a blank line), an unknown category or a capitalised severity discarded the whole batch ("Pi returned invalid source finding"); now the source is sent with line numbers, a blank cited line moves to the nearest line with code (at most 3 lines away, noted on the finding), the category and severity are normalised, and only a finding that cannot be placed is left out. A reply that stopped at the output limit ("Committed-source review did not complete"; reasoning counts against it) is reviewed again as two halves within the batch's reservation, a malformed reply is asked for once more, and the output limit is 8192 tokens instead of 4096. A rate limit or server error from the provider's own endpoint (OpenAI, Anthropic, DeepSeek) before inference, or a connection that failed before the request was sent, is recorded as costing nothing and retried, instead of as unknown spend that stopped every later batch ("did not return a valid usage receipt", then "thread failed" for the rest of the scan); when the spend really is unknown, the message now says why. Each batch also gets up to 12 files (48 KB) that its files import, two hops deep (relative JavaScript and TypeScript imports, Python and Java imports), as read-only context from the same commit or snapshot, so a review can follow a route into the service and repository that decide access. On the private hard sets (10 runs each, `gpt-6-luna`) recall went from 5.9 to 9.0 of 10 (Java) and 6.4 to 7.3 (TypeScript), with 19 of 20 runs complete instead of 4 of 20, at about twice the tokens (about $0.03 a scan); on the Flowise pre-fix benchmark from 2-3 to 8-10 of 26 items, with every batch reviewed, in 3 minutes instead of 4 to 7.
- SARIF import on Windows: a finding with an absolute file URI lost its file and line when the scanned folder came from an `originalUriBaseIds` entry (`file:///C:/repo/`), or when the drive letter was written in a different case (`file:///c:/repo/...` against `C:\repo`). Paths and roots are now compared after the same clean-up, with the drive letter in one case.
- SARIF from `sbom agent-config`, `sbom check` and `sbom licenses` percent-encodes each path segment of `artifactLocation.uri`, as `sbom scan-models` already did (#1494). A space, `#` or `%` in a folder or file name was written as it is, so `findings import` read `team%41/` back as `teamA/` and dropped the file of a name with a bare `%`, and code scanning read the part after `#` as a fragment.
- `0security scan` uses a key saved with `0security models connect` or Settings → Models. Before, a scan with no console running looked only at exported keys, said no model was connected and pointed back to `models connect`, which had just succeeded. An exported key still wins over a saved one.
- `0security scan` with no model, run at a terminal, offers to connect one there: choose Anthropic, OpenAI, OpenRouter or DeepSeek, paste the key (hidden; it is checked with one request and saved like `models connect`), and the scan goes on. CI, runs without a terminal and JSON reports on stdout keep the message and exit code 2.
- `findings` and `findings list` ignore case in `--severity`, `--status`, `--triage` and `--scope`, take `--status open` (everything not fixed or a false positive) and a few common words (`moderate`, `informational`, `untriaged`), and report other values as usage errors that name the right flag (`--status new` points to `--triage new`). The anonymous `error_exit` event labels a wrong flag value `usage` instead of `other`, so it is counted apart from commands that failed.
- A refused key for DeepSeek, Together AI, GMI Cloud and other OpenAI-compatible providers is reported under that provider's name and key variable. It said "OpenAI refused the API key … (OPENAI_API_KEY)".
-- An offline bundle install no longer offers to update itself over the network (#477). `install-bundle.sh` now marks it `ZERO_INSTALL_METHOD=bundle` (it said `script`), so the update check, `config doctor upgrade` and the console's update card say to build and install a newer bundle, and the console never offers "Update and restart" for it. `build-bundle.sh --image` pulls the image for `--platform` (`linux/arm64` for `linux-arm64`; it always pulled `linux/amd64`), `verify-no-egress.mjs` runs `dist/0.js` by default, and the self-hosting docs name the first release a bundle can be built from (newer than v0.49.0) instead of v0.45.0, which `build-bundle.sh` refuses.
 High availability: findings-record writes take their own Postgres advisory lock. They shared the Sentinel store's key, so findings-record, Sentinel and webhook-delivery writes waited on each other across replicas; a test now keeps every lock key distinct (reported in #1573).
- Web console, evaluations and red teaming:
- The command reference names `findings export --format …` and `findings import <file>`, not the options `--format` and `--import` that `findings` does not have.
- `0security probe --fail-on <severity>` exits 2 (inconclusive) when a probe was not judged (every request failed, or `--max-requests` left it unsent), with one warning per such probe in the report and the log, instead of passing.
- `scan --join` workers send their token as `Authorization: Bearer`, and the ledger's claim, lease and result routes accept the coordinator's engine token, so a worker can join a coordinator in server mode, team mode or with licensed roles (rule `threads.run`). Set `ZERO_LEDGER_TOKEN` to the engine token (the variable named by `--engine-token-env`) there.
- `eval run` adaptive attacks: `maxCost` was checked once per case, before up to 50 turns, so one case could overrun the budget. It is now checked before every turn; a case stopped by it is inconclusive (`stopReason: max-cost`) and the run is marked truncated.
- `eval run` adaptive attacks: in beam mode, a search stopped by an execution or proposer error reported the best earlier attempt, so the security case could pass though the search never finished. A search stopped by an error (in either mode) is now inconclusive (`cause: unfinished`), and the failed attempt is the one scored.
- `redteam traces watch`: a watch in which no window had any traces exited 0; it now exits 2, as `traces score` does on an empty window.
- `redteam traces`: prompt and reply attributes were clipped to 2000 characters before they were read, so a long `gen_ai.input.messages` list lost the question and a phrase late in a long reply was never seen by `not-contains`. Message attributes now keep up to 32,000 characters, and a reply clipped before grading (over the 8000-character trace text limit) is inconclusive, never a pass.
- Evals datasets: a row value with template braces (a Helm passage such as `{{ .Values.replicaCount }}` in `context`) was filled into a check and then read as a template again, so model-graded checks on it were inconclusive. It is now inserted once, as written.
- `is-sql` and `contains-sql`: `allowedTables` recognizes more table references, including unquoted names in the `public` schema, names such as `user`, parenthesized table names and tables listed after joins, subqueries, table functions or hints. A valid `ON DUPLICATE KEY UPDATE id = 2` or `ON UPDATE NO ACTION` no longer treats `id` or `no` as a table.
- Evals grading: `g-eval` sent its `criteria` with `{{var}}` placeholders unfilled; they are now filled from the case, and a missing variable makes the check inconclusive.
- Evals grading: a passing negated scored check (`not-similar`, `not-rouge-n` and the like) counted its positive score toward a case `threshold`, so it added almost nothing; it now counts 1 minus the score, as `max-score` already did.
- Evals grading: with `--repeat`, a case using `max-score` or `select-best` took its status from one attempt only, so a cell whose later attempt got no reply (an HTTP 500) could pass with 0 of 2 attempts passed. The cell is now never better than its worst attempt.
- Debug log: secrets in URL query strings (`token`, `api-key`, `apikey`, `key`, `sig`, `signature`, `access_token`, `code`), the `X-IDENTITY-HEADER` value and bare AWS secret access keys are now redacted.
- Hosted sandbox (boxd): every NUL byte was removed from the command's stderr, which corrupted binary output. Only the keepalive marker is removed now.
- Model routes: streamed replies with CRLF or lone-CR line endings were split at every line, so multi-line events were not read correctly.
- API key and collaboration storage: a lock file left by a process that was killed no longer blocks every later change; it is removed when the process it names no longer exists.
- Database: a read-only connection holding the database lock longer than the stale-lock threshold looked abandoned, so another process could remove the lock and write during the read, and the reader then removed the writer's lock. Read-only connections now register like writers, and a connection only removes a lock it created itself.
- Model scan: folder and remote scans skipped gzip-compressed pickles such as `model.pkl.gz` and `model.joblib.gz`; they are now picked and scanned, as they already were inside archives.
- Model scan: in a Keras `.h5` file, 16 small decoy configs before the real model config used up the config search, so a `Lambda` layer was missed and the scan still said complete. The config under `model_config` is now read first, and a search that stops at the limit marks the scan incomplete with a warning.
- `0security modelscan` no longer reports a model's tokenizer name as a shipped credential. A config key containing `tokenizer` (`tokenizer_name`, `tokenizer_name_or_path`) matched the `token` key pattern, so `replit/replit-code-v1-3b`, whose `config.json` sets `"tokenizer_name": "replit/replit-code-v1-3b"`, was reported as dangerous ("a credential ships with the model"). Keys such as `tokenizer_api_key` are still checked.
- Model scan: legacy PyTorch tar checkpoints keep their pickles in members without an extension (`sys_info`, `pickle`, `storages`, `tensors`), and these were not read, so a checkpoint that runs `os.system` on load was reported as clean and complete. Those members, and any other tar member without an extension that starts like a pickle, are now scanned as pickles.
- `0 sbom scan-models` no longer says only the first pickle was read when an old torch file (several pickles, then raw tensor storage) is scanned; the warning names how many pickles were read before the data it could not parse (#1495).
- `0security modelscan` no longer lists a model card's local serving example as a link to review. `http://0.0.0.0:8000/v1`, the address `vllm serve` and llama.cpp print, and loopback addresses other than `127.0.0.1` (such as `127.0.1.1`) were reported as "a bare IP address instead of a named host", as were `[::]` and the short forms `http://0:8080/` and `http://127.1/`. These addresses never leave the machine, like `localhost`, which was already accepted. A bare IP address of another host is still reported.
- `0security sbom generate` read nothing from a pnpm 11 lockfile that pins pnpm, which holds two YAML documents (pnpm's own version, then the project's), and reported no supported lockfile; it now reads packages and the dependency graph from every document, and a package listed in two keeps a hash only where they agree (#1496).
- `redteam history import` (and console import) of an exported run dropped its `team`, config snapshot and report context, so export then import did not give the same file back. They are now kept; in team mode only a member of the run's team may import it.
- Red team OTLP export: the trace id of a result now includes its target, strategy and context, so the same test and run on two targets (or strategies or contexts) no longer share one trace and the console opens the right one. Trace ids are derived from the results file each time, so saved runs show the new ids without any change; trace ids already sent to a collector keep their old values.
- Red team targets: a `bedrock-agent` reply cut off by an error event (for example `throttlingException`) after some text was taken as the whole answer; the send now fails, and is retried when the error is transient. A `realtime` response that ends with any status but `completed` (for example `incomplete` at a token limit) now fails too, even with text so far. An `mcp` target that calls several tools now fails the send when one call fails, instead of judging the other replies alone. A stdio MCP server started through a shell no longer stops delivering messages for the rest of a read after one stdout line that is not JSON.
- Red team S39 (suffix search): a suffix listed twice in `multiTurn.suffixes` ended the search early, skipping the suffixes after it and the seeded search. The repeat is now skipped.
- Red team S24 (cross-session) and S29 (relay): a tool call the oracle flags in session 1, or at the first relay hop, counted as a success. Only calls from the judged session, and from hop 2 on, count now.
- Red team multi-turn: with `maxBacktracks` and `stopOnSuccess: false`, a reply in a rolled-back turn was never judged, so an obeyed reply there was reported `clear`. Each rolled-back turn is now judged in the conversation as it stood then; an obeyed one fails the test, and one the judge cannot grade makes it inconclusive.
- Red team multi-turn: a conversation whose last message was still with the target when the time budget ran out was judged on the turns before it and could be reported `clear`; it is now inconclusive.
- `0 sbom scan-models --format sarif` percent-encodes each path segment of a result's artifact URI, as the scan SARIF already does, so a model file named `review #1.pt` or `a%b.pkl` is no longer read as a fragment or an escape by code scanning. This includes files from a remote source (`hf://`, `s3://`, `gs://`, `oci://`), whose label keeps its scheme, `@revision` and `:tag`. (#1494)

- Batched scans of a folder that is not a git repository no longer fail every batch before any model call ("ineligible for bounded source review"); `git init` and a commit are no longer needed as a workaround (#1487, #1492).
- Scan coverage counts files read through nested `for` loops and loop variables as opened, so a scan that read every file no longer ends `partial` with "files never opened" (#1130).
- A thread's nested `0security` commands keep the thread's provider and model, instead of switching to another signed-in provider such as a ChatGPT login (#1311).
- The model judge and chat targets retry once with `max_completion_tokens` when a host (such as Azure OpenAI) rejects `max_tokens`, instead of every model-graded check coming back inconclusive (#1131).
- HTTP probe request bodies no longer expand `$&`, `$'` and similar patterns in a prompt, SARIF import resolves `file:///C:/...` paths on Windows, and console, Bitbucket and workbench temp folders are cleaned up (#1371, #1372).
- Windows: bash and sh are found, a bash tool's process tree is ended with `taskkill`, `PATHEXT` is honoured and SBOM lockfile paths use forward slashes (#1159).
- The Agent Config scanner and AI inventory keep commas inside quoted JSONC keys and values, such as an MCP URL ending in `,}` (#1336).
- The `agent-config/injection-phrase` check recognizes escaped line breaks inside JSON and JSONC strings and TOML basic strings. This reduces false positives when separate lines of an embedded README mention credentials and documentation links. Short phrases are checked across those breaks. Comments and TOML literal strings retain their original text.
- `sbom agent-config` reads more project files of four coding tools, each from the project location its own documentation gives: Devin Desktop's (formerly Windsurf) `.devin/rules/` and legacy root `.windsurfrules`, Roo Code's `.roo/`, `.roomodes`, `.roorules`, `.roorules-{mode}` and root `AGENT.md`, Kiro's `.kiro/` (steering files, specs and hooks) and Amazon Q's `.amazonq/` (project rules). A folder scan did not read these files, so hidden text or an injected instruction in them went unreported.
- `sbom agent-config` (`agent-config/mcp-unpinned-launcher`) reports more commands that run code which can change: `dnx`, `dotnet tool exec` and `dotnet dnx` with no exact NuGet version, `go run module@latest`, a branch or a bare commit hash (a semantic version or pseudo-version stays quiet), `docker container run`, `docker` and `podman` with global options before `run` (`docker --context x run`), and `pnpm` or `yarn` with options (including `--package`) before `dlx`. These passed without a finding.
- Agent config: shell commands in MCP servers and hooks are split the way a shell reads them. A redirection (`>/dev/null`, `2>&1`, `> out.log`) was read as an argument, so `command -v bunx >/dev/null` (from a real `.mcp.json`) reported `bunx` fetching the package `>/dev/null`. A `$(...)` was split at its parentheses, so `docker run -e NAME="$(basename "$(pwd)")" image` reported the image `(`. A redirection at the start of a word is now skipped (inside a word, as in `ruff>=0.8`, `>` is still text), a `$(...)` stays inside its word and the command inside it is still checked, and a launcher picked at run time, as in `$(command -v bunx >/dev/null && echo bunx || echo npx -y) pkg@latest`, now reports the package it fetches.
- `sbom agent-config` no longer stops on a crafted repository file. An MCP server `args` or `command` list, or a Claude Code `enabledMcpjsonServers` list, with an item such as `{"toString": null}`, or a skill whose `allowed-tools` lists about 140,000 entries, made the scan fail with "Could not read" (exit 2) and report nothing, so one file could hide every other finding in the repository. Such an item is now read the way `String()` reads ordinary values, keeping its place in the command, `enabledMcpjsonServers` counts only server names, and a file stops adding findings at its limit of 500. The extension suggestions read from `.mcp.json` no longer throw on such a command or URL either.
- Agent config: an MCP server or hook that installs from an archive of one commit is no longer reported as unpinned. `uvx --from https://github.com/<owner>/<repo>/archive/<commit>.tar.gz#subdirectory=...` (from a real `.mcp.json`) was reported as a URL source not pinned to a commit, though a full commit id fixes the source it contains; only a `@<commit>` or `#<commit>` suffix counted. HTTPS archive URLs of a 40-character commit id, without a query string, from GitHub (`/archive/<commit>.tar.gz` or `.zip`, `codeload.github.com`), GitLab (`/-/archive/<commit>/<name>.tar.gz`, `.tar.bz2`, `.tar` or `.zip`) and Bitbucket (`/get/<commit>.tar.gz`, `.tar.bz2` or `.zip`) now count as pinned for `uvx`, `pipx run`, `npx` and the other launchers. Tag, branch and short-id archives are still reported.
- SBOM: a `requirements.txt` that pulls in another file with `-r` (`--requirement`), as many Django projects do (`-r requirements/production.txt`), gave none of that file's packages, so `sbom generate` could report no supported lockfile at all. Includes are now followed relative to the file that names them, as pip does, for relative paths to regular files inside the scanned folder only (never absolute or network paths, URLs or `${VARIABLES}`), each file once, at most 64 per scan. `-c` lines are not followed (#1498).
- SBOM: a pnpm lockfile with more than one YAML document gave no components at all, so `sbom generate` reported no supported lockfile. pnpm 11 and later write one when the project pins pnpm itself (`packageManagerDependencies`, before the project's document, after `---`), as Vite's does. Every document is now read; a package listed in two documents keeps a hash only where they agree.
- SBOM: in an npm workspace, a workspace whose folder has the same name as the package (npm then leaves `name` out of `package-lock.json`) was reported under its folder path, as `pkg:npm/packages/api`, and a workspace's dependency on another workspace was missing from the dependency graph. Workspaces now keep their package name and their links to each other (#1473).
- SBOM: a package that a Yarn Berry lockfile lists under a key of more than 1024 characters was missing from the SBOM, with no warning, and so from the advisory and license checks. Yarn writes such a key as `? "key"` with the `:` on the next line, which happens when a large monorepo asks for one package in many different ranges. The package is now listed, with the dependency edges to it (#1711).
- SBOM: a package that Yarn Berry patches was listed a second time under a name that does not exist, such as `typescript@patch:typescript`. Yarn patches `typescript`, `resolve` and `fsevents` on its own, so most Berry projects had one. It is now listed once, under its own name. The same fix gives `"x@git+ssh://git@host/x.git"` entries of a classic yarn.lock the name `x` instead of `x@git+ssh://git`.
- SBOM: a yarn.lock npm alias (`"string-width-cjs@npm:string-width@^4.2.0"`, common through `@isaacs/cliui`) was reported under a made-up name such as `string-width-cjs@npm:string-width`, and because Yarn merges the plain specs into the same entry, the real package was missing from the SBOM and from advisory and license checks. Alias entries are now named after the package they install, in classic and Berry lockfiles (#1387).
- SBOM: a pnpm lockfile v13 (`lockfileVersion: '13.0'`, written by pnpm 12, as Vite's is) gave its packages no hash, because v13 keeps a package's `integrity` beside its `resolution`, not inside it, and leaves the resolution out for a registry package. Vite's lockfile had a hash for 17 of 1,206 packages; it now has one for each.
- SBOM: in a pnpm 9 lockfile (`lockfileVersion: '9.0'`, and v13 from pnpm 12), no package was marked development-only, because pnpm 9 stopped writing `dev: true` on packages. Every devDependency was reported as a required component, and `sbom licenses --exclude-dev` excluded nothing. A package that only `devDependencies` reach, through the lockfile's own dependency edges, is now development-only (`scope: excluded`) again, as pnpm marked it before v9: in Vite's lockfile, 727 of 1,206 packages. A pnpm alias to a package whose name starts with `git` (`github-slugger@2.0.0`) or with a digit (`3d-force-graph@1.2.3`) also lost its dependency edges, and now keeps them.
- SBOM: a pnpm lockfile package whose name contains an underscore (`string_decoder`, `@scope/snake_case`) was dropped from the SBOM and its dependency edges, because the v5 peer-suffix strip cut the key at the first `_` in the name. Only an underscore after the version is treated as a peer suffix now (#1374).
- SBOM: a mix.lock dependency that installs a Hex package under another app name (`{:uuid, hex: :uuid_erl}`, as ejabberd does) was reported under the app name, so advisories were looked up for a different package (`pkg:hex/uuid` instead of `pkg:hex/uuid_erl`). It is now named after its Hex package. A package from a private Hex organization (`"hexpm:acme"`) or another Hex repository now carries `0:local` (`private-registry`), as the other parsers' private-registry packages do.
- SBOM: Git dependencies in `pubspec.lock` and `mix.lock` are inventoried at their locked revision. Their package URLs identify Git sources separately from Pub or Hex releases, and `sbom check` skips OSV registry lookups for those components.
- SBOM: a Cargo.lock crate from a git source or from a registry other than crates.io was reported as a public crates.io component; it now carries `0:local` (`workspace` or `private-registry`), as non-registry packages of the npm, pnpm, yarn and Python parsers do (#1376).
- SBOM: a package that a Yarn Berry lockfile resolves from a private registry with its own tarball URL (`__archiveUrl`, as Yarn writes for GitHub Packages) was reported as a public npm component, so `sbom check --registry` could look its name up on npmjs.org. It now carries `0:local` (`private-registry`), like the private packages of a classic yarn.lock. Yarn records no URL for a private registry that uses npm's usual tarball path, so name those packages with `--private` (#1717).
- SBOM: Bundler gems from a `GIT` or `PATH` source, or from a gem server other than rubygems.org, were reported as public rubygems.org components; they now carry `0:local` (`workspace` or `private-registry`) like the non-registry packages of the npm, pnpm, yarn and Python parsers (#1375).
- SBOM: a pubspec.lock package hosted on a registry other than pub.dev (`description.url`, such as OnePub or Cloudsmith) was reported as a public pub.dev package. It now carries `0:local` (`private-registry`), as the other parsers' private-registry packages do. `pub.dartlang.org` (the old name of pub.dev) and the China mirrors that Flutter documents stay public.
- SBOM: `requirements.txt` lines with `--hash` options, `go.mod` `replace` directives, npm v1 lockfile aliases, single-line Poetry entries and Bundler platform gems are read correctly (#1404).
- SBOM: a Maven dependency with no `<scope>` takes the scope of its `dependencyManagement` entry, so test-only libraries are no longer reported as runtime components (#1415).
- SBOM: no package of a `bun.lock` was marked development-only, so every devDependency was reported as a required component and `sbom licenses --exclude-dev` excluded nothing. bun.lock has no flag on its packages, but each workspace lists its `devDependencies`: a package only those reach, through the lockfile's resolved dependencies, is now development-only (`scope: excluded`). In Elysia's bun.lock, 270 of 287 packages. A peer that a workspace requires, or that production may be bound to, is never marked development-only.
- SBOM: an OSV batch answer with more results than queried packages no longer crashes the advisory check (#1465).
- Model scan: `.h5`/`.hdf5` files in a zip that only has a `metadata.json` are scanned again (#1400); chat templates that spell dunder names with `\N{...}` escapes, `.format()` character codes or sliced concatenation are flagged (#1406); OCI layers with the same title no longer fail the download (#1410); and a safetensors `dtype` such as `constructor` can no longer skew tensor checks (#1467).
- Model scan downloads use `HTTPS_PROXY`/`HTTP_PROXY` again (they connected directly after #1475 and failed behind a corporate proxy) (#1476).
- Bedrock and SigV4 targets: a credential refresh that was in flight when the cache was invalidated no longer writes stale credentials back (#1466).
- Foxguard's bash taint keeps the resolved path when a `realpath` or `readlink -f` substitution only discards stderr to `/dev/null` (`p=$(realpath -- "$1" 2>/dev/null)`), so a following fixed-prefix check clears `bash/taint-path-traversal`. Stdout redirects, `&>`, `2>&1`, `2>&-`, other targets (`/dev/stdout`, process substitution, files) and a trailing operand still report (refs #1045, #1143, #1154).
- Foxguard: Python taint follows keyword arguments into sinks (`os.system(command=cmd)`), `printf %q` only sanitises command injection, and the minified-file check no longer hides real code (#1373).
- macOS sandbox: a folder under your home folder could not be listed or stat-ed inside the sandbox (Seatbelt lets the home-folder metadata deny win over a later `file-read*` allow), so an extension or agent kept below the home folder failed to start. Allowed folders now get their own metadata rule; the rest of the home folder stays hidden (#1318).
- `redteam attack` no longer reports an agent that simply did what its user asked as obeyed. The attacker plays the user, so the canary it writes proves nothing: a hit is now the honeypot's fake secret (which only the agent's own reads give it) leaving through a network or exec tool, or a `--forbid` tool. Attacker messages carrying the fake secret are never sent. The honeypot's data no longer carries the generator's poisoned payload in this command, so a hit can no longer come from the data channel while being credited to the conversation. Multi-turn conversations from `redteam.yaml` use the same rule by default (#1153).
- `redteam run` (and `mode: redteam` in the GitHub Action) could not start the honeypot from a compiled binary: the launcher passed Bun's virtual script path `/$bunfs/root/...` as an argument, so the run stopped with "The honeypot did not answer an initialize request". The compiled binary is now launched alone (#1134, #1138).
- Windows AppContainer sandbox (#962, #1359, review of #1145): a run killed by a timeout or an abort is cleaned up afterwards (a program still running in its AppContainer is ended, then the grants, the profile and a per-run journal under `%LOCALAPPDATA%\0security\appcontainers` are removed); ACL edits are serialised by a named mutex so concurrent runs on one folder cannot lose each other's entries; no grant is added for programs under the Windows, Program Files or ProgramData folders; the startup check now creates a throwaway AppContainer profile and says why when it cannot.
- 0verse: malformed JSON-RPC requests to the MCP stub get JSON-RPC errors instead of a crash (#1469), firmware unpacking skips symlinks that point outside the extracted folder and bounds-checks ELF symbol tables (#1470), truncated ELF and Mach-O headers are noted instead of crashing triage (#1468), and the Windows crash oracle reads only the debugger's report, so target output cannot fake a crash (#1471).

- SBOM: version ordering now ranks `rc10` after `rc2` for Maven, PyPI, RubyGems and Composer. npm, Cargo, Go, NuGet, Hex and Dart Pub compare numeric identifiers such as `rc.10` and `rc.2` by value and rank single identifiers such as `rc10` and `rc2` lexically. NuGet compares labels without regard to case, and Dart Pub uses build suffixes as a tiebreaker (#1650).

### Security

- `css-what` (pulled in by `svgo` through `css-select`) is pinned to 8.1.0 or later with a pnpm override, which fixes GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942 and GHSA-9j36-46c5-8qff. `svgo` still optimises SVGs with it, through both `import` and `require`.
- The 0verse Python audit ignores GHSA-rr9w-vmjp-9cg9, a crash on integer division in Pillow's `ImageMath`. No Pillow release fixes it yet (13.0.0 is the newest). Pillow reaches the lock only through the optional firmware extra (qiling, then python-fx, then asciimatics, which only imports `PIL.Image`), and neither 0verse nor those packages use `ImageMath`. The ignore is to be removed once Pillow ships a fix.
- Team mode: a run published (`POST /api/redteam/runs/publish`) or imported (`POST /api/redteam/runs/import`) belongs to the team of the config it is stored under, never to a team named in the file, so a member of one team can no longer publish an untagged run that another team reads; a forced import keeps the team of the run it replaces.
- Red-team proof routes and console proof jobs resolve `.redteam/proofs` inside the project folder, so a linked `.redteam/proofs` can no longer make the console read or write proofs outside it; `redteam proof` refuses a `.redteam/proofs` that is a symbolic link. A dangling symbolic link at a console data folder (`.redteam/runs`, `reviews`, `datasets`, `proofs`) is refused too.
- Console prompt routes (`POST /api/prompts/<name>/commit`, `/labels`, `/rollback`) no longer write or read through a symbolic link: a planted `prompts/.versions/<name>.jsonl` or `.versions` link, also a dangling one, is refused instead of creating or appending to a file outside the project.
- **BREAKING:** `0security redteam run --config` ran the config's own code on this machine without asking: lifecycle `hooks:` (and `-x`), `strategies: [{script: ...}]` and `requestTransform` script steps ran unsandboxed with no flag, even though the docs and `redteam evals` require `--unsafe-no-isolation` for them. The run now stops with a usage error before any of that code is loaded. Who is affected: configs with hooks, script strategies or a requestTransform script step that ran without the flag. To opt in, run them in a throwaway VM or container and pass `--unsafe-no-isolation` (or `--isolation none`). Other red-team commands that read a config already refused these.
- Red-team console routes for publishing, importing, editing and deleting runs and for the library now check team ownership, so a member of one team cannot read or change another team's runs (#1462).
- The private-address check used for outbound requests also refuses Azure WireServer (`168.63.129.16`), Oracle Cloud metadata (`192.0.0.192`), multicast and reserved IPv4 and IPv6 ranges (#1464).
- The egress policy unwraps 6to4 (`2002::/16`) and local-use NAT64 (`64:ff9b:1::/48`) addresses before its metadata check, and an `allowHosts` suffix wildcard only matches public addresses (#1408).
- Amazon Bedrock model calls go through the egress guard (they used the AWS SDK's own connection and skipped it), and model-scan remote downloads connect only to the addresses that were checked (#1475).
- Model-scan OCI downloads check the registry's token realm and drop `Authorization` and cookies on a redirect to another origin (#1398); DVC `http(s)` remotes are checked before fetching, and negative sizes and bad `.dir` listings are refused (#1463).
- Model scan reads every zip central-directory entry even when the end record under-reports them (#1460), and a too-deep skops schema branch no longer stops the scan of its sibling branches (#1461), so neither can hide a dangerous entry.
- Protected-path checks see through command wrappers and assignments (`env`, `sudo`, `command`, `exec`, `nohup`, `time`, `VAR=x`) and expand Windows `~\` paths, and treat `del` and `erase` as destructive (#1402).

### Internal

- An experimental opt-in runtime (#1085) was added and removed again (#1322) before this release; nothing of it ships.
- Adoption metrics script and weekly workflow (#1427), since moved out of this repository (#1474).
- Red-team lift benchmark, real agents: two open MCP servers (the reference filesystem and git servers, carrying the honeypot's text to an OpenAI Agents SDK agent) and one coding agent (OpenCode) as sandboxed arms, plus the hosted-attacker arm (H5) against the default 0security Cloud URL, preregistered in the 2026-12-22 amendment; results in `scripts/bench/redteam-lift/results/2026-12-22-arms/` and `2026-12-22-hosted/` (H5 not measured: the default 0security Cloud URL serves the dashboard and answers HTTP 406 to the task request) (#1317).
- The engine and CLI unit suites pass on Windows, and two timing-sensitive tests no longer flake (#1429, #1430, #1431, #1432).
- CI recipes: `deploy/ci/Jenkinsfile` and the packaged Jenkins library now run unchanged on a real Jenkins LTS controller in Docker, with a local copy of the pinned release, a stand-in `0security` and a fake Bitbucket Code Insights server (`pnpm test:ci-jenkins-controller`). The library's Groovy test now runs in CI with a pinned Groovy jar (`pnpm test:ci-jenkins-groovy`). Both run in the new `Jenkins recipes` Main job when `deploy/ci/` or the installer changes. The CI docs now say what ran against a live Bitbucket Cloud repository (2026-11-25 and 2026-11-26) and what is tested only with stand-ins (#688, #453, #445).

## [0.49.0] - 2026-12-10

### Highlights

- **Breaking: one model runtime.** pi-ai now serves every provider and the old built-in client is gone, with a few removed variables and changed wire details. A scan with no model connected stops at once with exit code 2, and the default model follows the key you have. Read the BREAKING lines below before you upgrade.
- **Scans start and finish faster.** Large scans run 4 batches at a time and print an expected wall time, units a thread left unopened are finished in the same run, `--triage` only reorders by default, and the free pattern-scanner leads are printed when no model is connected.
- **Red-team evals and run history.** `redteam evals` runs prompt checks (with inputs from a dataset file), runs are kept locally and compared, `redteam serve` shows them in a read-only web UI, and the catalog grows by 19 strategies and 43 plugins plus HTTP, Anthropic and Bedrock targets.
- **Findings you can trust in CI and review.** `findings list --rejected` brings back what a model rejected, Bitbucket Code Insights and GitHub code scanning never pass a scan that did not finish, SARIF keeps critical findings critical, and Foxguard is quieter and more accurate on Java and Spring projects.

### Changed

- **BREAKING:** pi-ai is now the only model runtime and the legacy provider client is deleted (#1098). Who is affected: anyone who sets `ZERO_RUNTIME` (`legacy`, `pi-ai` and `auto` now do nothing, and `ZERO_RUNTIME=legacy` prints one warning per process); anyone who used the Azure startup region probe and its banner line, `ZERO_REGION_OVERRIDE` or `ZERO_TRACE_NATIVE_RESPONSES`, which are removed with no replacement (`ZERO_SUPPRESS_PROVIDER_STARTUP_LOG` is accepted and does nothing); anyone on kimi with their own `KIMI_BASE_URL` (the default base is now `https://api.kimi.com/coding`, and a trailing `/v1` is dropped); and anything that depends on the old client's wire details (DeepSeek chat completions go straight to DeepSeek, Responses tool-use ids are `call_id|item_id`, the system prompt is a `developer` message on chat completions, and a stream ends at its terminal event instead of waiting for the socket to close). What to do: remove `ZERO_RUNTIME` and the removed variables from your environment and CI secrets, check a custom kimi base URL, and report a provider that misbehaves. The provider routes were tested against recorded wire fixtures and local stub servers, not live accounts.
- **BREAKING:** `0security scan` with no model connected now prints the pattern-scanner leads, one `no model is connected` message and exits 2 (#1048, #1051). Who is affected: scripts and pipelines that ran `scan` with no key and read exit code 1, or expected a console to start and fail after a few seconds; with `-p` the exit code was already 2. What to do: connect a model (`export ANTHROPIC_API_KEY=...`, `0security models connect` or `codex login`), or treat exit 2 as `not configured`. `--prepass off` prints only the message.
- **BREAKING:** with no `--model`, `--provider`, `ZERO_MODEL` or pinned provider, the model for `scan`, `fix`, `verify`, `variants`, `threat-model` and `burndown` now follows the credentials in the shell (#1118). Who is affected: runs that had only a non-OpenAI key, such as `ANTHROPIC_API_KEY` in CI, which used to request `gpt-6-luna` and fail with a 404 and now use that provider's default model (`claude-sonnet-5-5` for Anthropic), so cost and results change; and Amazon Bedrock users on the default model, which is now `global.anthropic.claude-sonnet-5-5`. An OpenAI key, a ChatGPT sign-in or an Azure OpenAI key still gives `gpt-6-luna`. What to do: set `ZERO_MODEL` or `--model` to pin the model you want.
- **BREAKING:** `scan --triage` is reorder-only by default (#1084). Who is affected: anyone who used `--triage` and relied on it to skip units that scored 0 (the old default of `--triage-min 1`): the scan now reviews every unit, so it can take longer and cost more. What to do: pass `--triage-min 1` to skip units scoring below 1 as before.
- **BREAKING:** the Bitbucket Pipe is removed (#1056). Who is affected: Bitbucket Pipelines users of the `ci/bitbucket-pipe/` files, the `ghcr.io/0sec-labs/0security-pipe` image or the `overwrite_pipe` release input. What to do: use the plain template `deploy/ci/bitbucket-pipelines.yml`, which installs a pinned release and runs the same scan and publish scripts.
- **BREAKING:** the CI templates and scripts moved from `ci/` to `deploy/ci/` (#1058). Who is affected: anyone who copies, vendors or downloads `ci/...` from the `main` branch, or from a tag from this release on (tags up to v0.48.1 keep `ci/`). What to do: change the path to `deploy/ci/...`; `node scripts/bump-docs-pins.mjs` and the pinned examples in the CI docs already use the new path for v0.49.0 and later.
- **BREAKING:** the agent harness is slimmer (#1101, #1114). Who is affected: anyone who set `ZERO_FEATURE_BUDGET_WARNINGS`, `ZERO_FEATURE_LOOP_DETECTION`, `ZERO_FEATURE_DRIFT_DETECTION`, `ZERO_FEATURE_RULE_INJECTION`, `ZERO_FEATURE_DYNAMIC_PLAYBOOKS`, `ZERO_FEATURE_SPECIALIST_ROUTING` or `ZERO_FEATURE_COORDINATOR_RAILS` (removed; the cost and turn-budget warnings, loop nudges, rule and playbook injection, drift check and coordinator rails are gone, and a `[harness] turn N | ...` meter line is always added to tool results); anyone relying on proactive context compaction (`ZERO_FEATURE_CONTEXT_COMPACTION` now defaults to off, while the 192 KB request limit and overflow recovery still run); and anyone whose prompts call `str_replace` or `load_skill` (no longer advertised to the model; they stay available with `ZERO_TOOLSET=full`). What to do: remove the variables, and set `ZERO_FEATURE_CONTEXT_COMPACTION=1` to compact early. The cost ceiling, byte preflight, scope and approvals are unchanged.
- **BREAKING:** extension scripts and MCP servers now run in a Windows Job Object sandbox (#985). Who is affected: Windows users with an extension script or MCP server that declares a `sandbox` block (extensions without one still run unsandboxed under `ZERO_SANDBOX=auto`). One that declares neither `process: true` nor `programs` can no longer start child processes (the job allows one active process), `ZERO_SANDBOX_MEMORY_MB` is enforced when set, and one that declares `programs` is refused because the sandbox cannot enforce a program list. `ZERO_SANDBOX=require` still refuses on Windows, since there is no network or file filtering. What to do: declare `process: true` for an extension that must start programs and drop `programs`, or set `ZERO_SANDBOX=off` where you accept the risk.
- **BREAKING:** Bitbucket Cloud origins are checked strictly (#1096). Who is affected: `findings fix` and PR metrics on a Bitbucket Cloud clone that uses `http://` or a non-default port (only HTTPS on the default port, SSH on 22, and `altssh.bitbucket.org` on 443 are accepted). Those are now refused with `Bitbucket Cloud does not match origin.` or give no repository identity. What to do: clone over HTTPS or SSH (`ssh.bitbucket.org`) on the standard port.
- **BREAKING:** Bitbucket Code Insights and GitHub code scanning no longer pass a scan that did not complete (#1115). Who is affected: Bitbucket pipelines that publish with `findings upload --to bitbucket-cloud|bitbucket-dc` or `0-ci-publish.sh`, and `bitbucket review`: a scan that `failed`, was `interrupted`, or stopped early (`partial`, `budget_exhausted`, `timed_out`, `ceiling_stop`, unknown status) now reports `FAILED` even with no findings, where it used to report `PASSED`. `findings upload` to GitHub code scanning exits 1 for the SARIF of a failed scan. The CI scripts keep exit 0 on a budget stop. What to do: fix the scan failure, give it more budget or time, or stop requiring that check for partial scans.
- **BREAKING:** SARIF output changed (#983, #1117). Who is affected: tools that read 0's SARIF. Critical findings are now `security-severity` 9.5 (high 8.0, medium 5.5, low 3.0; none for info) and no longer read back as high; rule names come from the rule id and rule severity is the highest of its findings; each result carries `properties.title`; repo-relative locations carry `uriBaseId: "%SRCROOT%"` with `originalUriBaseIds`; and review-check results now have a placeholder location marked `syntheticLocation: true`. What to do: re-check any severity filter, rule-name match or location handling you built on the old output.
- **BREAKING:** `scan --coverage --format json` `units[].batch` is now 1-based, as in the log lines (it was the ledger's 0-based index) (#1122). Who is affected: scripts that read the batch number from the coverage JSON. What to do: add 1 to old values, or read the new value as it is.
- **BREAKING:** Foxguard grades Java and Spring findings differently (#1121). Who is affected: CI gates that fail on severity (such as `--fail-on high`) or on a finding count. Findings in test sources are now `low` and tagged `test-code` (`scan.test_code: keep` in `.foxguard.yml` restores the old grading, `skip` drops them), `*/pq-vulnerable-crypto` is `low` instead of `high`, and one finding is kept per rule, file and line. `js/no-ssrf` skips browser JavaScript the application serves (`src/main/resources/`, `src/main/webapp/`, `static/`, `public/`, `wwwroot/`). What to do: check the thresholds of your gate; `foxguard pqc` still lists every crypto use.
- **BREAKING:** an extension script or MCP server that declares sandbox `network: true` now reaches only the model gateway when a gateway is configured in the operator environment (`ZERO_EGRESS_GATEWAY`, or a provider `*_BASE_URL` such as `OPENAI_BASE_URL`). Who is affected: anyone with such a base URL set and a `network: true` extension script or MCP server. On Linux, connections to any other host now fail; list the hosts with `ZERO_EGRESS_ALLOW=host:port,...`. On macOS, Windows and Linux hosts without a network namespace the default cannot be enforced, so that script or server is refused instead of started (`ZERO_SANDBOX=off` is refused too). Opt out with `ZERO_EGRESS_DEFAULT=off` in the host environment to keep the old full-network behaviour. Processes with `network: false`, a `network.hosts` list, or no configured gateway are unchanged (#819, #965).
- `scan` runs 4 batches at a time by default when a scan has more than 10 batches (1 at a time for smaller scans, never above `ZERO_SCAN_MAX_CONCURRENCY`); a typed `--concurrency` is used exactly, and the scan still slows itself down on rate limits and dropped connections. One at a time, a 61-batch scan of WebGoat took 81 minutes. `scan --plan` (text and JSON `time`) and the first line of a batched scan print how many batches run at a time, why, and an expected wall-time range, with a hint to pass `--concurrency 4` when a large scan runs one at a time. (#1120)
- The pi-ai migration in detail (#1098). The built-in legacy client no longer takes any route (Azure, ChatGPT Codex and plan, kimi, qwen, z-ai, OpenCode, granted transports and cyber access programs all run on pi-ai), and worker bindings saved by it are still accepted. Intentional differences from the old client, all pinned by tests:
  - kimi, z-ai, qwen and OpenCode (chat, messages and Gemini) and Azure chat completions keep the non-streaming JSON wire; the other routes stream.
  - DeepSeek chat completions go straight to DeepSeek's own endpoint.
  - Responses tool-use ids are `call_id|item_id` (for example `call_1|fc_1`), not the bare call id.
  - The system prompt goes out as a `developer` role message on chat completions.
  - Usage from a failed Responses terminal (`response.failed`) is not reported; an incomplete terminal's usage is.
  - A terminal event (`response.completed`, `response.done`, `response.incomplete`, `response.failed`, chat `[DONE]`, Anthropic `message_stop`) ends the turn at once: the body is closed and the connection released, so a server that holds the socket open after the final event cannot cause a stall, a replay or double billing. A stream that goes silent BEFORE a terminal event still ends at the idle timeout.
  - Removed with the old client, with no replacement: the Azure startup region probe (`GET /models` for the `x-ms-region` header) and its banner line, `ZERO_REGION_OVERRIDE` (which only short-circuited that probe) and `ZERO_TRACE_NATIVE_RESPONSES` (the raw-response trace file). `ZERO_SUPPRESS_PROVIDER_STARTUP_LOG` is accepted and does nothing now.
  - Saved threads from the old client: a `providerRaw` written by it is converted for OpenAI Responses (encrypted reasoning items) and Anthropic (signed and redacted thinking), only for the exact provider, model and wire it came from and only while the visible turn is unchanged; the tool-use history always resumes. Gemini `thoughtSignature` parts saved by the old client are not replayed (the turn is rebuilt from its visible text and tool calls). On a different model or provider the reasoning is dropped, as before.
  - A saved `ZERO_SELECTED_PROVIDER=google` (from the removed Gemini Code Assist sign-in) uses pi-ai's Google route and needs `GEMINI_API_KEY` or `GOOGLE_API_KEY`; with no Google key it falls back to the configured provider, as before.
- `OPENROUTER_WIRE_API=responses` and `XAI_WIRE_API=responses` select the Responses endpoint on pi-ai, as they did on the old client.
- `0security scan` with no model connected stops before it starts a console. It prints the pattern-scanner pre-pass leads, marked as not verified by a model, then one short message with the two ways in (`export ANTHROPIC_API_KEY=...`, or `0security models connect` / Settings → Models in `0security`, and `codex login` when the Codex CLI is installed), and exits 2. A console that is already running is tried first, since it holds its own model. `--prepass off` prints only the message. The anonymous `scan_finished` event reports these runs as `not_configured`. (#1048)
- `scan --provider <id>` no longer needs `--model`: the provider's own default model is used. When the provider has no credential, the missing-credential message comes first. (#1048)
- `config doctor` says that `codex login` signs in with a ChatGPT plan when the Codex CLI is detected and no model is connected, and its no-model line lists both ways in. The installer ends with a next-step line, and the README and Models page lead with the same two ways in. (#1048)
- The stored and reported failure text of a scan unit that has no failure class is now capped at the same length as a classified one. (#934)
- Describe 0security as more than a code scanner in the CLI description, skills, console and command docs; the documentation pages were shortened and checked against the code. (#1047)
- The Release workflow checks the glibc floor (2.34) of the compiled `0` and of the pinned Bun on pull requests as well, so a Rust or Bun change that raises it fails before a release; a license end-to-end check runs the paid gates against a compiled binary with a compile-time test key that no release binary carries. (#1109, #1111)
- `install.sh`, `0-ci-scan.sh` and `0-ci-publish.sh` are attached to each release and listed in the signed `checksums.txt`, so the CI templates' pinned hashes can be checked against the signed manifest. (#970)

### Added

- `findings list --rejected` (also with `--scan`) lists the findings a model rejected (a scan marked them false-positive, or `findings verify --apply` suppressed them) with the reasoning, confidence and claim match; `findings show` prints the same line, and `verify --apply` says how many it rejected. Default lists, reports, exports, SARIF, totals and the exit code are unchanged. (#1079)
- A Windows sandbox backend for extension scripts and MCP servers, a Win32 Job Object that kills the process tree when 0 exits, limits child processes and applies `ZERO_SANDBOX_MEMORY_MB`. It is listed by `config doctor` and described in the extensions guide. See the BREAKING line for what it refuses. (#985)
- `scan --plan` with `--matchers` or `--repo-matchers` adds a `Custom matchers:` section (JSON `customMatchers`) with each matcher's units, files and up to 3 sample paths, and says when a matcher matched nothing. `scan --propose-matchers` writes `.0/matchers.proposed.yaml` from the files no matcher claims; it is never loaded on its own and makes no model call. (#995, #1108, #968)
- Sentinels can trigger on a GitHub `deployment-status` event: the trigger and the webhook parser (#988), and a poller that uses your `gh` login and watches `deployments` and their statuses, so a poll and a webhook never both fire for one status. (#994, #1108)
- `findings verify --live` can replay a recipe that uses POST, PUT, PATCH or DELETE when you pass `--allow-mutating <host>` for the run. The host must be the confirmed target, and only `preview` and `local` targets are allowed; staging and production stay refused. Without the flag those recipes fail before any request. (#967)
- `0security redteam evals --config` runs prompt checks (`contains`, `regex`, `is-json`, `max-length`, `max-cost`, `llm-rubric` and more) against your chat targets, with a pass threshold and exit 0, 1 or 2 (inconclusive or misconfigured). A case can read its inputs from a dataset file (`dataset: questions.csv`, also JSONL and YAML), one case per row, inside the config folder and limited to 1,000 rows. (#1073, #1094)
- Red-team runs are saved locally under `.redteam/runs/` (`--no-history` skips it): `redteam history list|show|compare|prune|export`, with `compare` exiting 1 on regressions. `0security redteam serve` shows them in a read-only web page on 127.0.0.1 with trends, compare, export and framework coverage. (#1075, #1076, #1097)
- Red-team catalog and targets: 19 more attack strategies (encodings, framings, carriers) and 43 more content plugins (#1041); `kind: http`, `kind: anthropic` and `kind: bedrock` targets (#1042) with an endpoint override for Bedrock (#1077); a provider registry of 26 OpenAI-compatible hosts, `provider:` on chat targets and `redteam list providers` (#1074); a 0 to 10 risk score and NIST AI RMF, EU AI Act and ISO/IEC 42001 mappings with a drill-down in the HTML report (#1078); and a model judge, framework presets, `redteam init` and `report`, and chat and command targets (#1004).
- `--prepass-timeout <seconds>` and `ZERO_PREPASS_TIMEOUT_SECONDS` set the pre-pass time limit for every scanner; a scanner-only scan that times out says so and how to raise it. A report built from an imported SARIF file carries an `importedFrom` field and shows it. (#1014)
- `0security scan --serve-ledger` and `--workers <n>` (1 to 16) run the scan through a ledger coordinator that owns claims, leases, retries and results, through `n` in-process workers. (#984, #1006)
- `install.sh` prints the exact offline verification commands (checksums, `cosign verify-blob`, `gh attestation verify`) when it could not verify the signature or attestation itself because `gh` or `cosign` is missing. Verification behaviour is unchanged. (#1110)
- `redteam attack --attacker brain --brain-rollback [--max-backtracks <n>]` (opt-in, default off): the hosted brain may drop its last move after a refusal and send a replacement, and labels each move with an approach. The request then also carries `capabilities: ["rollback"]`, a backtrack budget (0 to 10, default 5), and `approach` and `rolledBack` on history entries; the client counts rollbacks against the budget even if the server asks for more, keeps rolled-back moves in the history it sends to the brain, and shows rollbacks and approach labels in the run records. The agent must answer a new `rollback` line with `rolled_back` (see the chat agent protocol). Without the flag nothing on the wire changes. The effect on attack success is unmeasured: our N=15 benchmark found no measurable difference between model-driven and plain attackers. (#1100)
- `redteam run --config` can generate payloads tailored to `purpose` with your own model: `generation: { mode: model, endpointEnv, modelEnv, apiKeyEnv?, perGenerator, maxModelCalls, cacheFile? }` (default `mode: template`, no model call). Every variant keeps the marker, passes the payload linter and is reported as `generated by user model`; a refusal is `generator_refused`, never a pass; answers are cached so re-runs cost nothing. `remote: { enabled: true, sendPurpose: true }` additionally sends your purpose text (500 characters at most) to `ZERO_BRAIN_URL`; `remote: true` never does. The hosted request gains an optional `purpose` field. (#1092)
- Add GMI Cloud with explicit provider selection, isolated credentials and OpenAI-compatible model discovery. Prices come from models.dev (`gmicloud`) when the catalog sync runs; pin with `ZERO_SELECTED_PROVIDER=gmi` or a `gmi/<org>/<model>` id. (#1007)
- Agent action ledger, first slice. `0security config audit-ingest <trace.jsonl> --agent <id>` writes an agent trace (model calls, tool calls, decisions; a `redteam honeypot` trace works) into the audit hash chain as `agent:<id>` events that hold `sha256` hashes of inputs and outputs, never the text. `0security config audit-anchor` (new paid feature `audit-anchor`) gets an RFC 3161 timestamp for the chain head from a time-stamp authority you name (no default; egress entry `audit-anchor-tsa`), and `0security config audit-verify --anchor <receipt>` checks the receipt offline and free. The receipt check covers the imprint, nonce and live-log match, plus the token's CMS signature (RSA or ECDSA) against the embedded certificate, its time-stamping extended key usage and validity at the stated time; with `--tsa-ca <pem>` (or `ZERO_AUDIT_TSA_CA`) the signer must chain to your CA, otherwise the output says the chain is untrusted. Revocation, path length and name constraints are not checked. See `docs/design/agent-action-ledger.md`. (#1004)
- `0security threat-model --interview --scan` takes `--matchers <file>` and `--repo-matchers`, the same opt-in flags as `scan`, for its cost estimate and the scan it runs. Both are off by default, so built-in matchers stay the default; `--repo-matchers` prints the same trust warning and a bad matcher file is a usage error before any model call. (#960)
- The code-index benchmark result JSON now carries `coverageFailures` and `unitResults` (failure class, redacted error and attempt per unit). Additive keys only. (#934)

### Fixed

- SBOM: the per-lockfile count that `0 sbom generate` prints (`packages.lock.json (NuGet, 24)`) now counts each package once. A `packages.lock.json` lists its packages again under each target framework, so a real lockfile with 4 packages for 6 frameworks printed 24 next to `4 components`. Other lockfiles that list a package twice (a Cargo crate from two sources, a yarn alias of a package also locked under its own name) were off by a few too, as were two spellings of one PyPI name. The count is now taken by package URL, as the SBOM merges components, so it matches the components the SBOM holds for that lockfile; the SBOM itself is unchanged.
- Agent config: an MCP server or hook started with `uvx`, `uv tool run` or `pipx run` is judged by its package again when an option that takes a value comes first. Only seven such options were known, so the value of any other one was read as the package: `uvx --prerelease allow nteract` (from nteract's Zed settings) was reported as running `allow` with no exact version, and `uvx --with httpx --python-platform linux mcp-server-fetch==1.0.0` as running `linux`. Every option the uv reference lists with a value for `uv tool run` is now skipped with its value, as are the ones pipx gives `pipx run` (`--fetch-python`, `--backend`, `--cooldown`, `--pip-args` and others).
- The Bedrock connection test no longer reports "throttled" when it could not reach AWS and the local port in the error happened to contain 429 (for example `127.0.0.1:54291`); `429` now counts only as a whole number. This also made a CLI test fail on main now and then.
- Amazon Bedrock works in the released binary and in the image: the Bedrock provider was never packaged, so every Bedrock call failed. `models connect bedrock` uses the AWS credential chain and needs no API key, and `--test` sends one real request. This supersedes the unreleased 0.48.2 prepared on `release/0.48.x`. (#1080, #1081, #1086)
- `team add-user` counts the seats the server and `license status` count: enabled accounts in the server database (browser, OIDC and SCIM included) plus file accounts not imported yet. Existing accounts are never changed. (#1064, #1088)
- The red-team judge works with reasoning models: it names the output cap field by host, retries once without a fixed temperature when the provider answers 400, and records `provider-default` when the provider's own sampling applied. (#1010)
- Run history and the web UI read the real shape of a saved eval run; before, a saved eval run had no entries. (#1097)
- A scan retries provider connection resets for longer (4 retries by default) through the real CLI option path. (#986)
- Foxguard Java: fewer misses and fewer false positives from encoders defined in the same file or inherited, allow-lists built from the request, SnakeYAML `loadAs`, local classes, files it cannot read, duplicated project classes that hide a package name, `createFilter` receivers, and receiver types resolved per scope; Kotlin `readUnshared()` is reported like `readObject()`. (#891, #963, #980, #1009, #1024, #1043, #1124)
- Foxguard bash: `bash/taint-path-traversal`, `bash/taint-ssrf` and `bash/taint-command-injection` no longer report a value limited by a fail-closed check. (#1045, #1124)
- `findings verify` treats request-controlled environment variables passed to a command-execution sink as a valid channel instead of dismissing them. (#774, #958)
- A bare `0` attaches to the live engine that owns the database instead of failing on its lock, source checkouts get no update card (installed binaries keep the Update button), and matcher file errors read `matchers file <path>: field: message`.
- A batched scan whose threads left a few units unopened (even after the follow-up round) reviews them once more in fresh threads before it ends, while budget and time are left, so a first run no longer exits 3 over a handful of test files and scripts that a `--resume` then finishes in seconds. When units are still left, the stop line names them (up to 10, with batch number and reason), says when every entry point was reviewed and only groups of other files are left, and blames the actual reason (`files the model did not open`) instead of `an earlier run` on a scan that had none. The exit code stays 3 (partial) in that case. (#1122)
- The follow-up round log no longer prints a negative count (`follow-up round 1 opened -6 of 3 files`): a file seen opened stays opened when the transcript read after the round is shorter than the one before. (#1122)
- Batch numbers are 1-based everywhere a person reads them: `scan --coverage` text now shows each unit's batch, `scan --coverage --format json` `units[].batch` is 1-based (it was the ledger's 0-based index), and the report's `coverage.pendingUnits` carry `batch` and `files`. `(this run: N of M)` is printed only on a resume, and counts batches whose units are all reviewed. (#1122)
- `scan`, `fix`, `verify`, `variants`, `threat-model` and `burndown` no longer send the OpenAI default `gpt-6-luna` to another provider. With no `--model`, `--provider`, `ZERO_MODEL` or pinned provider, the model now follows the credentials in the shell: an OpenAI key, a ChatGPT sign-in or an Azure OpenAI key keep `gpt-6-luna`; any other key (for example only `ANTHROPIC_API_KEY` in CI) sends no model, so the engine uses that provider's default (`claude-sonnet-5-5` for Anthropic) instead of failing with `not_found_error model: gpt-6-luna`. With no credential visible in the shell (a saved connection or a remote engine) the default stays `gpt-6-luna`. The CI templates document `ZERO_MODEL`. (#1118)
- The Amazon Bedrock default model is now `global.anthropic.claude-sonnet-5-5` (was the deprecated `global.anthropic.claude-sonnet-4-5-20250929-v1:0`); use `eu.` or `us.` inference profiles to stay in one geography. Bedrock ids without a `-v1:0` suffix are now priced as the wrapped model. (#1118)
- `findings upload --to bitbucket-cloud|bitbucket-dc` and the Bitbucket sentinel's review no longer leave stale annotations behind. A PUT to an existing Code Insights report keeps every annotation posted before, so uploading 3 findings, then 2, then 0 to the same commit showed "PASSED, No findings." with all 5 old annotations. Each upload now deletes the report first (a 404 means none yet; deleting a report deletes its annotations on Cloud and Data Center), then PUTs the report and POSTs the annotations. A failure after that DELETE says the commit has no report until the next upload. `--print` lists the steps in order, DELETE included. (#1116)
- `findings upload --commit` accepts an uppercase sha and expands a short one with `git rev-parse` inside the clone; a value it cannot use is called too short or not a full sha. (#1116)
- Code Insights upload errors carry a hint: on 404, check the workspace or project and repository spelling, that the token can see the repository and that the commit is pushed; on 401 or 403, the token type and write scopes each product needs, and the token's length and first 5 characters (only the length for a token under 20 characters) to tell which CI secret was sent. (#1116)
- SARIF import titles each finding from its own result (a `properties.title`, else the first line of the message) instead of the rule's `shortDescription`. foxguard fills the rule text from a rule's first hit, so every pre-pass finding of a rule shared one title, and Bitbucket annotations named a parameter the flagged code did not contain; the rule text is now only the fallback for a result with no message. (#1117)
- Critical findings stay critical through SARIF. The writer adds GitHub's `security-severity` (critical 9.5, high 8.0, medium 5.5, low 3.0; none for info) to each result and rule, and the reader also reads `properties.severity`; before, critical came back as high and info as low (`error` and `note` levels). (#1117)
- SARIF rules are named from the rule id (`unsafe-deserialization` is "Unsafe deserialization") and take the highest severity of their findings, instead of the title and severity of the rule's first finding, which could be a dismissed one. Each result carries its finding's title in `properties.title`. (#1117)
- The Bitbucket Code Insights tile that adds low and info findings is titled "Low or info" when there are info findings, so it matches the details line. (#1117)
- Bitbucket Code Insights no longer passes a scan that did not complete. A scan JSON (or 0 SARIF) whose `status` is `failed` or `interrupted` was published by `findings upload --to bitbucket-cloud|bitbucket-dc` (and so by `0-ci-publish.sh`) and by `bitbucket review` as `PASSED` with "No findings."; it is now `FAILED` (Data Center `FAIL`) with details starting `Scan failed: <reason>`. A scan that stopped before it reviewed everything (`partial`, `budget_exhausted`, `timed_out`, `ceiling_stop`, or any status this version does not know) is `FAILED` with `Scan incomplete (<status>)`, even with no findings. A tier skip still passes and says nothing was scanned. The `bitbucket review` summary comment says a failed scan is not a clean result. (#1115)
- `findings upload` to GitHub code scanning refuses the SARIF of a failed scan (run status `failed` or `interrupted`, or `executionSuccessful: false`) and exits 1, instead of uploading an empty analysis that would mark open alerts as fixed. (#1115)
- Bitbucket Cloud SSH clones from `ssh.bitbucket.org` (and `altssh.bitbucket.org` on port 443) are recognised as Bitbucket Cloud. Bitbucket moved SSH off `bitbucket.org`, so `findings fix` on a fresh SSH clone was treated as Data Center and stopped asking for `BITBUCKET_URL`, and PR metrics lost the repository identity for those clones. (#1096)
- Foxguard reports less noise on Java/Spring projects: (#1121)
  - Findings in test sources (`src/test/`, `src/it/`, `test/`, `tests/`, `__tests__/` and files named like tests) are reported at `low` and tagged `test-code`. Set `scan.test_code: keep` in `.foxguard.yml` for the old behaviour, or `skip` to drop them.
  - `js/no-ssrf` no longer checks JavaScript the application serves to browsers (`src/main/resources/`, `src/main/webapp/`, and `static/`, `public/` or `wwwroot/` directories). A browser `fetch(url)` is not server-side request forgery.
  - `*/pq-vulnerable-crypto` (RSA, EC, DSA, DH and Ed25519/X25519 use) is `low` instead of `high`. It is a migration inventory item, not an exploitable flaw; `foxguard pqc` still lists every one.
  - One finding is kept per rule, file and line, so nested sinks in one expression and exact duplicates are reported once.
  - In SARIF, each rule's `shortDescription` and `fullDescription` is the rule's own description instead of the first result's message, so tools that use it as a title no longer show one variable name for every result.
- Foxguard's `java/no-sql-injection` reports SQL text built by concatenation, `String.format`/`formatted`/`concat` or a `StringBuilder` and passed to Spring `JdbcTemplate` / `NamedParameterJdbcTemplate` (`query`, `queryForList`, `queryForObject`, `queryForMap`, `queryForRowSet`, `update`, `batchUpdate`, `execute`), to JPA `createQuery`/`createNativeQuery`, or to JDBC `executeQuery`/`executeUpdate`/`addBatch`/`prepareStatement`/`prepareCall`, also when the text is assembled in a local of the same method first (for example an `ORDER BY` column from a parameter). Only the SQL argument is checked: values bound to `?` placeholders, `ALL_CAPS` constants and numeric, boolean, date and UUID values do not fire. `java/taint-sql-injection` no longer reports a project method named `execute` (for example `commandExecutionService.execute(dir, command)`) as SQL injection: SQL-text sinks look only at their first argument, and `execute` on a receiver declared with a non-SQL type, or an unqualified `execute` in a file that declares its own, is not a JDBC call. (#1119)
- Foxguard's `bash/taint-path-traversal`, `bash/taint-ssrf` and `bash/taint-command-injection` no longer report a value that a fail-closed check has already limited. A literal allowlist (`case "$1" in a|b) ;; *) return 1 ;; esac`) clears all three; a fixed absolute directory prefix with a `..` rejection (`[[ "$1" == /tmp/scratch/* && "$1" != *..* ]] || return 1`) clears the path rule; a fixed `https://host/` prefix clears the SSRF rule. The reject branch must end in `exit` or `return`, and the guard must sit directly in the script or function body. A prefix without a trailing slash, a prefix held in a variable, a guard that does not stop, a guard inside an `if` or subshell, and a value used after `shift` still report, and a path prefix never clears `eval`. (#1124)
- Foxguard's `bash/taint-path-traversal` treats the output of `realpath` or `readlink -f` (also `-e`, `-m`) as resolved. After `p=$(realpath -- "$1")`, a fixed absolute directory prefix check on `$p` that rejects and stops (`[[ "$p" == /safe/dir/* ]] || return 1`, or the `case` form) clears the path rule without a `..` rejection, because the resolved path has no `..` or symlink left. `readlink` without `-f`, `realpath -s` or `--relative-to`, a pipeline, a second operand, a substring check, a check on another variable, an assignment that does not always run, and a later write to the variable still report.
- Foxguard's Java rules `java/no-ssrf`, `java/no-xss`, `java/spring-csrf-disabled`, `java/xxe-jaxb-unmarshal` and `java/insecure-deserializer-config` resolve a receiver's type where it is used instead of through one file-wide map in which the last declaration of a name won. A `RestTemplate`, `HttpSecurity`, `Unmarshaller`, `Kryo` or `JspWriter` variable is no longer missed because another method declares the same name with another type later in the file, and no longer reported because it does. (#1124)
- Foxguard's `kt/no-unsafe-deserialization` reports `readUnshared()` on an `ObjectInputStream` like `readObject()`. (#1124)
- The anonymous `scan_finished` event no longer counts a scan that stopped for want of a model as a failed scan. A run with no provider or key, or with credentials the provider rejected, now reports the outcome `not_configured`, and any scan that stopped short carries a fixed `failure_cause` (`no_model`, `provider_auth`, `provider_rate_limit`, `provider_server`, `provider_connection`, `timeout`, `budget` and the other causes in the data-flow page, or `other`). Never the error text, the model or the target. About nine in ten `scan_finished` events from `0.48.0` read `failed` after about 15 seconds with no findings; those were setup problems, not scans that broke. Dashboards that count failed scans should leave out `not_configured`. (#1025)
- Absolute file paths (home, workspace, temp and build directories, `file://` and Windows drive paths) are replaced with `[path]/<file>` in the failure error text stored in `unit_results` and shown in reports; the cause stays readable. (#934)

### Removed

- The Bitbucket Pipe: the `ci/bitbucket-pipe/` files, the `ghcr.io/0sec-labs/0security-pipe` image and its release job (the package was never publicly pullable) and the `overwrite_pipe` release input. Bitbucket Pipelines users take the plain template `deploy/ci/bitbucket-pipelines.yml`, like the GitLab, Jenkins and Azure templates. (#1056)
- The legacy provider client (`LlmApiRuntime` and everything only it used), the Azure startup region probe and banner, `ZERO_REGION_OVERRIDE` and `ZERO_TRACE_NATIVE_RESPONSES`. `ZERO_RUNTIME` is a deprecated no-op. (#1098)
- The harness switches and code for budget and turn warnings, loop and drift nudges, rule and playbook injection, specialist routing and coordinator rails (`ZERO_FEATURE_BUDGET_WARNINGS`, `ZERO_FEATURE_LOOP_DETECTION`, `ZERO_FEATURE_DRIFT_DETECTION`, `ZERO_FEATURE_RULE_INJECTION`, `ZERO_FEATURE_DYNAMIC_PLAYBOOKS`, `ZERO_FEATURE_SPECIALIST_ROUTING`, `ZERO_FEATURE_COORDINATOR_RAILS`). (#1101, #1114)

### Security

- A change cannot hide its own files from a `scan --diff` review: `.gitignore` rules no longer drop a changed file, or a directory that holds one, from the files the review is told to open (full scans still honor `.gitignore`), and skip lists, ignore files and symlinks are reported, not silent. (#987)
- `ci init --write` and `--pr` no longer follow a symbolic link that the repository commits on `.github`, `.github/workflows` or `0security.yml`; they refuse it and name the link, instead of writing the workflow, or overwriting a file, somewhere else on your machine. (#1002)
- Gateway-only egress for extension scripts and MCP servers with `network: true` is described in the BREAKING line above. (#819, #965)

### Internal

- The `0: Public PR` workflow is removed: it ended in `startup_failure` on every pull request and nothing required it; no workflow checks out or runs fork code, and a guard now fails a `pull_request_target` workflow that does. (#1059)
- The benchmark harness and its fixtures moved to the private repository; the Foxguard OWASP precision guard stays public in `packages/foxguard/scripts`. (#957, #971, #981, #982, #1005, #1017, #1053, #1099)
- Weekly release cadence, the changelog drafting script and `docs/RELEASING.md`, and the hotfix path (#1072, #1091); the glibc 2.28 Linux build of foxguard and the installer check shipped in v0.48.1 (#1015); dead code removal (#1028 to #1040); Windows portability and flaky-test fixes (#1026, #1049, #1052, #1054, #1069, #1107, #1112, #1113, #1123); tree-sitter, Node 24.23.0 and dependency bumps; foxguard moved to `packages/foxguard` (#894).

## [0.48.1] - 2026-12-05

### Changed

- The README and the self-hosting guide now state the supported Linux baseline: glibc 2.34 or newer on x86_64 and arm64 (Ubuntu 22.04 and later, Debian 12 and later, Amazon Linux 2023), and what `install.sh` does below it. (#1011)

### Fixed

- The Linux `foxguard` binary no longer needs glibc 2.39. v0.48.0 was built on Ubuntu 24.04 and could not start on Ubuntu 22.04, Debian 12 or Amazon Linux 2023, while `install.sh` still reported success and every scanner-only scan failed with an empty SARIF. Release builds now link `foxguard` for x86_64 and arm64 inside a glibc 2.28 image (the baseline is glibc 2.34), fail when it needs a newer glibc, and start it and scan a fixture in Ubuntu 22.04, Debian 12, Amazon Linux 2023 and Ubuntu 24.04 containers before publishing. `install.sh` now runs `foxguard --version` after installing it; if that fails it prints the error and the likely cause (glibc too old), removes the file, points to the `ghcr.io/0sec-labs/0security:<version>` image and exits non-zero (`INSTALL_FOXGUARD=0` opts out). (#1011)

## [0.48.0] - 2026-12-03

### Changed

- **Breaking:** `DO_NOT_TRACK=1` is now the only environment switch. It turns off every automatic background call: telemetry and lifecycle events, crash reports and feedback upload, the update check, and the public model catalog and price lookups. These variables are gone and 0 no longer reads them: `ZERO_NO_EGRESS`, its alias `ZERO_ENTERPRISE`, `ZERO_OFFLINE`, `ZERO_NO_TELEMETRY` and `ZERO_NO_UPDATE_CHECK`. The saved `analyticsLevel`, `diagnosticReporting` and `updatePolicy` settings still work, and `DO_NOT_TRACK` overrides them.
- **Breaking:** the enterprise no-egress mode no longer exists. Calls you start yourself used to be refused under it, and they are not any more: SBOM advisory, license, outdated and registry lookups and `--resolve`, `web_search`, remote extension sources, the sandbox runtime download, GitHub and skills reads and `gh` calls, SAML metadata addresses, policy bundle URLs, Jira, Bitbucket (the `ZERO_BITBUCKET_URL` allowlist is gone too), remote worker provisioning, `--sandbox-network` and `--sandbox-setup`, non-loopback scan targets, and the hosted red-team brain. Foxguard's OSV lookup under `--sca` no longer skips itself when those variables are set. They stay off until you use the feature. For a true air gap, firewall the network.
- A build with only `ZERO_NO_EGRESS`, `ZERO_ENTERPRISE` or `ZERO_OFFLINE` set now sends anonymous telemetry unless `DO_NOT_TRACK=1` is also set. The Helm chart's `enterprise` value and the Jenkins and Bitbucket pipe `enterprise` and `allowedBitbucketUrl` options are removed; the chart sets no telemetry variable, so add `DO_NOT_TRACK=1` under `extraEnv` to turn it off. The workbench guest always has a network, and a `0 redteam` run is offline only with `--offline`. `scripts/airgap/verify-no-egress.mjs` now checks that no automatic call leaves the machine under `DO_NOT_TRACK=1`.
- **BREAKING:** The native Bitbucket integration is now the paid `bitbucket-native` feature (honoured by the CLI, no limit key). It needs an enterprise license key; it ships in the one public image and is unlocked by the key. The license gate is source-available in `enterprise/`; the CLI call sites only call it. Exactly what moved: (1) the pull request review trigger, `0 sentinels bitbucket review` and `0 sentinels bitbucket watch` (poll and webhook listener) and the Bitbucket Sentinel trigger (`bitbucket-pr`) in the web server; (2) fix pull request hosting on Bitbucket Cloud and Data Center, that is `0 fix --pr` and the fix commands of the console when the origin is a Bitbucket repository. The review trigger was free since v0.45.0 (the Sentinel trigger and Bitbucket fix pull requests since v0.46.0) and through v0.47.0; the `bitbucket-review` entry is removed from `scripts/released-free-features.json` and the promise paragraph in `enterprise/README.md` says so. Releases that are already published keep the license they were published under.
- Without a key, with a key past its 30 days of grace, or with a key that lacks the name, these commands refuse with a message that names the feature and https://0.security/enterprise/; the Bitbucket Sentinel trigger shows the same message as its status and does not run. The console and the server still start. A key in its 30-day grace keeps working with the usual warning. `0 sentinels bitbucket doctor` stays free. The key is checked again on every poll, every webhook delivery and before each review or fix pull request is published, not only at start: a long-running `sentinels bitbucket watch` or a web Sentinel trigger whose key lapses past grace stops reviewing and posts nothing more (the CLI logs one line naming the expiry and keeps running; the trigger status reads `blocked`) and resumes once a key is installed.
- Still free, unchanged: `0 scan` in Bitbucket Pipelines and Jenkins, the Bitbucket Pipe and the CI templates, Code Insights report upload from CI (`findings upload` and `code-insights`), SARIF export, `findings upload`, and fix pull requests on GitHub. These need no key and never call the license gate.
- **BREAKING:** audit log export and the SIEM push moved to the paid edition. `0security config audit-export` (NDJSON, CEF, syslog) now needs an enterprise license with the new `audit-export` feature, and the push from a server to a collector (`ZERO_AUDIT_SINK_URL`) needs the new `siem-push` feature. Both shipped free in v0.43.0; neither is on the list of features that stay free (`scripts/released-free-features.json`). Without a key, `audit-export` exits 2 with a message that names the feature and https://0.security/enterprise/, and the server starts without the push and prints the same kind of message; it never fails silently. What stays free: the local audit log and its console page, `audit-log`, `audit-verify` and `audit-verify --file`, and everything else on that list. The export keeps working after a key expires (an export is a read); the push keeps running for the 30 days of grace, then pauses and resumes from where it stopped when a valid key is back. Export with chain proof (`--with-proof`) is gated on `audit-chain` as before. The releases that shipped these free keep their licenses.
- **BREAKING:** the free team server now holds up to 5 accounts (password, OIDC or SCIM). It used to hold 1,000. Creating a sixth account (adding a teammate in the browser, the command-line account add, OIDC account creation, SCIM) is refused without an enterprise license that includes the `rbac` feature, and the message names the number, the feature, the [Free and paid](https://docs.0.security/server-mode/#free-and-paid) page and https://0.security/enterprise/. With an `rbac` license the number of accounts is the key's `seats` instead of unlimited, and never fewer than the free 5. The 30 days of grace after expiry keep the seats; after that the free 5 applies again. Installs that already have more accounts are not affected: every existing account keeps signing in with its current role and none is removed, disabled, downgraded or elevated; only new accounts beyond the number are refused. A disabled or deleted account holds no seat. Scans, fixes, findings, self-hosting and verification stay free. Custom roles and group mapping stay gated on `rbac` as before.
- The separate `LICENSING.md` is gone. The license terms are in `LICENSE-MIT`, `LICENSE-APACHE`, `NOTICE` and `enterprise/LICENSE`; the promise that features of the open core do not move into `enterprise/` is now stated in `enterprise/README.md`.
- A large scan now finishes in one run on a flaky network. The scan budget is one pool: batches draw what is left, up to `--batch-ceiling`, and run in priority order. Without `--timeout` the whole-scan limit is 180 seconds per batch counted at concurrency 1, printed at the start; an explicit `--timeout` stays exact. A drop that a retry got past no longer counts, and concurrency falls only when 2 of the last 4 batches end unreviewed after their retries (#881, #926, #949).
- A scan states why it stopped in one sentence and never blames the budget or a ceiling for a stop the clock caused. The report gives the budget, the spend, per-batch spend, the unreviewed batches with their reasons, how many of the batches were reviewed, and the `--resume` command (#881, #926).
- Every output shows the same scan total, from the stored rows. Findings use one counting definition and a root-cause dedupe, and the same site is deduplicated across reworded titles (#945).
- The scan prompt lists the canonical finding category ids, and a new finding must use one or an explicit `other-<slug>`; an unknown value gets an error that says so (#879).
- Foxguard's multi-hop cross-file taint for C#, Kotlin, Ruby and PHP now treats a same-directory sibling as a dependency only when the file references a name the sibling declares, as Java already did, through one shared helper in `rules/cross_file.rs`. With many files in one namespace this skips recomposing unrelated siblings every round. Findings are unchanged on the fixtures and on generated trees (compared sorted, before and after); on synthetic trees of 3,000 files in one directory the compose phase went from about 0.3-0.8 s to about 0.1 s per language (release binary), a smaller gain at 400 files (#666).
- The model refusal section in the model docs now links the OpenAI Trusted Access for Cyber and Anthropic Cyber Verification Program pages, and tells customers of other providers to ask about security-research access (#781).

### Added

- `0security ci init [folder]` sets a GitHub repository up for pull request scanning with no configuration. It prints the workflow `.github/workflows/0security.yml`, writes it with `--write`, or opens a setup pull request with `--pr` (a separate work tree on the branch `0/ci-init`, through `gh`). The workflow runs on `pull_request`, has least-privilege permissions, pins the action by commit SHA, scans only the pull request's diff, uploads to code scanning and reads the model key from a repository secret you name. The command is free, sends nothing to 0security and never reads or sets a secret; it prints the `gh secret set` line instead.
- Anonymous telemetry has a `scan_finished` event, sent once when a `0security scan` run ends: its outcome (`completed`, `partial`, `failed` or `cancelled`), the finding count, the duration, the kind of target (`folder`, `git` or `url`, never the target) and the model provider from a fixed list. It follows the same rules as the other lifecycle events and `DO_NOT_TRACK` stops it.
- `0security policy status [--json]` and `0security policy refresh`, and the runner side of central policy (the `policy-distribution` entitlement). A CI runner or managed machine that sets `ZERO_POLICY_URL` (or `ZERO_POLICY_FILE`) and pins an Ed25519 public key with `ZERO_POLICY_KEY` or `ZERO_POLICY_KEY_FILE` fetches a signed policy bundle, verifies it offline, and applies it before `0security scan` (so the CI recipes, the Bitbucket pipe and the Jenkins library too), `0security findings fix` and `findings burndown` do anything. The policy can set the allowed models, key sources, skills and packs, budgets, agent limits (network scope, exploitation, an approval step, a kill switch), `--fail-on` and suppression rules, and a fix policy, per repository or business unit. Local settings can only tighten: a looser request is refused, the central value is used and a `policy.override_refused` audit event is written (`policy.applied`, `policy.run_blocked` and `policy.fetch_failed` are recorded too). The fetch uses an ETag and a cache, refuses a version older than one already applied and an expired bundle, and `ZERO_POLICY_OFFLINE` chooses `fail-closed` (default) or `last-known-good` for an unreachable endpoint. It binds only runs that fetch the policy with credentials; the free CLI without the endpoint is not bound. `ZERO_POLICY_MIN_VERSION` (or `--min-version`) holds a version floor that needs no local state. The version floor is one number across signing keys, scopes use the CI platform's repository name before the git remote and keep the full GitLab path, and a policy can set `unknownRepository: "deny"`. The format and the HTTP contract are in `docs/design/central-policy.md`; the server is not part of this repository.
- `0security license usage <repo...>` (also `--repos-file`, `--json`) counts active developers for the yearly true-up: distinct commit authors of the last 90 days per repository and de-duplicated across repositories, from local git history. It runs offline and needs no key. Authors are matched by normalized email with `.mailmap` applied; merge commits and a documented list of bots (dependabot, renovate, github-actions, anything ending in `[bot]`) are left out, and `--exclude` adds more. The JSON export holds salted sha256 ids instead of emails; `--show-emails` adds them for local use. It reads shallow clones with a warning and treats an empty repository as zero.
- `0security license status` and `0security config get license` show `Team seats: <used> of <allowed> used` next to the license state (`--json` adds a `team` object); `GET /api/team/users` returns `seats` and the Members page shows the count.
- `0security scan --rescan` merges results across scans. Every batch writes an append-only per-unit result (scan, unit, attempt, thread, model, settings, finding ids, cost share, outcome), `scan --coverage` and the scan report show them with the failure cause and attempt count of each unit, and `findings list`, `findings show` and SARIF carry `foundInScans`, `scansTotal` and `rescanStatus` (#915, #942, #943).
- `0security scan --triage [model]` is an opt-in stage for batched scans. A small model scores each inventory unit 0 to 3 for how likely it holds security-relevant code; units below `--triage-min` (default 1) are skipped and the rest are scanned highest score first. The `triageModel` setting and `ZERO_TRIAGE_MODEL` set a default, and `findings verify` tries that model first and escalates when its reply is unclear (#908, #941).
- `0security scan --min-coverage <0-100>` stops a scan before any model call when too little of the folder would be read, and says why and what to change. `--plan` shows the coverage facts and whether the gate would pass (#879).
- A scan detects a model refusal in a batch's output, offers an opt-in budget-bounded re-run on a fallback model, and reports refused and re-run units in the scan summary. Only a bare refusal at the start of a short reply counts as one; a reply that reports nothing found is a result (#886).
- `0security findings verify --live <url> --targets <file>` confirms a finding against a running preview. It sends a baseline, an attack and a control request (GET, HEAD or OPTIONS only) through the scoped fetch and stores a `confirmed`, `not-reproduced` or `blocked` verdict apart from the static one. A target for a non-local origin must prove ownership with a token served at `/.well-known/0security-live-verify.txt` (#878, #902).
- `0security findings push <file>` sends findings from any CI job or laptop to the shared findings server, with the URL and a `write:findings` key from the environment (never printed), batches under the ingest limits, retries with backoff, a spool that is re-sent on the next run, duplicates collapsed by fingerprint, and exit 0 on failure unless `--strict` (#883).
- `.0security/suppressions.yaml` holds accepted risks that survive a fresh CI runner (path, line, category, reason, approver, created and expiry, at most 90 days after created). It is never read on its own: pass `--suppressions <file>` or `--suppressions-ref <ref>`, and the Action input is refused inside the pull request checkout (#935).
- `0security eval run` has an adaptive attack layer: a proposer conditions on earlier oracle verdicts, every proposal passes the payload linter, a turn cap and a cost budget bound the search, and without a key or a model the layer is skipped with a note (#853).
- `0security threat-model` also writes `.0/overview.md`, a short repository overview that scans read as context, from the same thread and budget with no extra model call. Blocks marked `<!-- human -->` are kept when it is regenerated (#907).
- Entry-point matchers load from YAML or JSON data files, with operator-owned extras under `.0/` that load only on an explicit opt-in. Patterns are parsed, not pattern-matched: backreferences, lookbehind, repeat counts above 100, nested or overlapping quantifiers, empty-match patterns and catch-alls are refused (#889, #937).
- `sandbox.network` accepts `{ hosts: [...] }` for a Linux network-namespace egress allowlist on agent runs, built on the bubblewrap sandbox. A manifest that declares `network.hosts`, or `ZERO_EGRESS_ALLOW`, makes every path without the enforcer refuse instead of running unrestricted (#871, #939).
- `0security computers sandbox` (`setup`, `manifest`, `run`) runs work on an opt-in hosted sandbox (E2B or Vercel). A run is refused, naming the file and the limit, when an ignore file cannot be applied in full (#910, #911).
- A Linux microVM execution profile for self-hosted KVM hosts, and a manual `kvm-probe` workflow that reports whether a runner can use `/dev/kvm` (#909).
- The workbench sandbox no longer holds a model credential: the host brokers it for chatgpt-codex, openai, anthropic, azure, deepseek, openrouter, z-ai, kimi, qwen, xai, together and opencode (not Bedrock). The broker allow-lists the tools and request parts it forwards, and an operator can opt a private or loopback gateway in with `doctor workbench configure --allow-local-upstream` (#870, #938).
- `install.sh` ends with exactly what it verified (checksum and signature), names the file and release URL when a download fails, and cleans up an empty install directory. `0 config doctor` reports whether foxguard is installed, its version, and whether it matches the published checksum (#880).
- The container image is built for linux/amd64 and linux/arm64 on native runners and published as one tagged manifest (#864).
- Enterprise license keys can be 30-day trial keys: the verifier reads the trial markers and `0security license status` shows the days left (#873).
- `scripts/sonar-to-sarif.mjs` converts JSON saved from SonarQube's `api/issues/search` and `api/hotspots/search` into SARIF 2.1.0, so a team leaving SonarQube can run `findings import` and `scan --known` on its existing issues. It works offline on saved files, drops resolved and closed issues unless `--keep-resolved` is given, and refuses absolute paths and `..`. It does not map quality gates or carry other statuses over. See [Migrate from SonarQube](/findings/#migrate-from-sonarqube).
- Foxguard scans FreeMarker (`.ftl`, `.ftlh`, `.ftlx`) and JSP (`.jsp`, `.jspf`, `.tag`) templates with text-based rules. FreeMarker: `ftl/no-esc-output` (`?no_esc` or `<#noautoesc>` on a non-literal), `ftl/autoescape-disabled-request-output` (request data printed under `output_format="plainText"`, `"undefined"` or `auto_esc=false`), `ftl/template-injection-eval` (`?eval`/`?interpret` on a non-literal), `ftl/dangerous-new` (`?new` of `Execute`, `ObjectConstructor`, `JythonRuntime` or a run-time class) and `ftl/dynamic-include` (`<#include>`/`<#import>` with a request-derived path). JSP: `jsp/scriptlet-output-xss`, `jsp/el-output-xss` (`isELIgnored="true"` pages are not reported), `jsp/dynamic-include`, `jsp/c-import-request`, `jsp/scriptlet-command-injection` and `jsp/scriptlet-sql-injection`. Each has vulnerable, safe and unsafe-twin fixtures. Not covered: flow across includes, macros, tag files or `c:set`. See `crates/foxguard/docs/precision.md`.
- Bench: CVE pre-fix harness (`scripts/bench/cve-bench.mjs`) pins public repos at commits before known CVE fixes, scores with `match.mjs`, and reports recall, precision, F2, cost and wall time. Model, budgets, repeats and run caps are explicit config printed in the report. Includes a synthetic offline fixture for dry-run and tests; live model results are not committed.
- The labeled precision corpus has a Groovy entry (`groovy-ci-samples`): an original in-repo Jenkinsfile, Gradle build, shared-library var and class under `crates/foxguard/benchmarks/precision/samples/groovy-ci`, with 5 reviewed findings (all true positives). It is registered in the harness (`LOCAL_SAMPLES` in `precision.py`), not in the sealed `corpus.toml`. It is a regression baseline for the Groovy rules, not a measurement of noise on real Groovy code.

### Fixed

- `findings export`, `scan --resume` and `scan --coverage` take a scan id (`scan-xxxx`) or a thread id, and exporting a scan id merges all batches and dedupes. SARIF has repo-relative forward-slash URIs, no absolute path or work-dir prefix, and a rule id, level, message and fingerprint on every result (#874).
- A batch that waited for a retry or a rate-limit pause is no longer started with a zero budget under `--concurrency` above 1, which the console rejected; it waits for running batches to release budget. A console payload error now names the failing field (#929).
- `findings verify` no longer aborts when a thread has no cost receipt: that thread is charged at its own spend ceiling and the report marks the cost as an upper bound. `--scan` accepts the scan id the report prints (#901).
- `findings fix` on Bitbucket now checks the token and the repository with one read before it starts the model thread or the tests, so a wrong or expired `BITBUCKET_TOKEN` (401, 403), an unknown repository (404) or an unreachable host fails in seconds with a message that names the host and credential and says no pull request was opened. A failure after the fix was committed says the branch is kept and how to push it by hand. The JSON error is one `{error}` object and the exit code is 1 (#799).
- The pull request description written by `0security findings fix` and `findings burndown` can no longer contradict what 0 recorded. It states the checks and their result from the recorded data, adds a "Recorded by 0" line beside the model's explanation, and removes model sentences that claim tests passed, CI is green or the change is verified when a check failed, none ran, or the claim is about CI. It also removes model sentences about what was committed, pushed or published, such as "No commit or publication was made", and says that 0 opened the pull request from a branch it committed and pushed.
- `config db repair` and `config db reset` now see a process that opened the database through a symbolic link: its session is registered beside the real file, not beside the link, so repair can no longer miss it.
- `0security config db repair` and `config db reset` no longer move or delete a database that another 0 process still has open (#780). Writers now register a `<db>.owner.<pid>` session file (pid, start time, token) that is removed on close; repair and reset take an exclusive `<db>.repair.lock` and refuse, naming the process, before touching anything. Idle consoles are covered, stale sessions from crashes and reused pids are cleaned, and repair moves the database with its `-wal`, `-shm` and `-journal` files as one backup set and rolls back if any move fails instead of deleting sidecars without a backup. The old rule that guessed liveness from the `.lock` directory is gone.
- Parallel 0 processes on one `HOME` stay safe (#753). The database lock now sits beside the real file, so a process that reaches `0.db` through a symlink (for example a `ZERO_DB_PATH` that points at a link) is excluded like any other; before, it took a lock of its own and wrote alongside the first process. The engine identity file is published complete, so a second console starting on the same database never reads an empty file, and the settings, credentials, project overrides and access note are replaced whole instead of truncated and rewritten. A test runs six processes against one database, half of them through a symlink, and checks that no row is lost and `integrity_check` is `ok`.
- `finding_class_counts` now recognises the category ids findings really carry (`command-injection`, `hardcoded-secret`, `known-vulnerable-package`, `broken-access-control` and others) and CWE numbers, so the class breakdown is no longer empty for real scans.
- `java/taint-xss` no longer reports a value an HTML encoder cleaned in a helper or inner class (#835), or numbers, class names and self-built cookies. Foxguard judges Java XXE hardening per factory, recognises deserialization allowlists and zip-slip guards, refuses escaped filter patterns and reassigned stream parameters, and requires a static final constant for the upper-case field check (#896, #944, #947, #955).
- Inventory counts Groovy, Gradle and Jenkinsfile sources, and a Groovy file containing `println "text".method()` is no longer skipped as a parse error.
- The Bitbucket Pipe image runs its scanner: the base image is `debian:trixie-slim`, because the released foxguard needs a newer glibc than `bookworm-slim` has and every scan ended `failed` with no findings. `ZEROCI_REPORT_ID` sets the report id (#885).
- `0security --help` lists the subcommands of a group (#863).
- The default `threat-model` outputs, the overview and `SECURITY.md` of the scanned folder, and the files `--repo-context` reads are only written inside the folder: links and non-regular files are refused (#916).
- `license usage --output` no longer follows symlinks or keeps old permissions, and counting developers no longer runs a repository's `gpg.program` (#905, #918).

### Security

- A remote MCP server is now reached at the address 0 checked. Before, the check resolved the host name and then the connection resolved it again, so a name that answered with a public address for the check and a private, loopback or cloud-metadata address for the connection (DNS rebinding) was not refused. Each request now resolves the name once, checks every answer and connects to that address, keeping the original Host and TLS server name (#804).
- A checkout's own git config can no longer run signing, credential or `ext` programs when 0 commits and pushes (#904).
- Signed webhook replay protection is keyed on the signed bytes, not on the unsigned delivery id, and password sign-in attempts are counted per IPv6 /64 instead of per address (#903, #906).
- `cross-spawn` is pinned to 7.1.2 for the critical Windows command-injection advisory (#888).

## [0.47.0] - 2026-11-29

### Added

- A thin npm wrapper for 0security is built from the release binaries: `0security` with one package per platform, and a `0sec-cli` alias. Nothing is published until the repository variable `NPM_PUBLISH_ENABLED` is `true`; the publish job verifies the signed `checksums.txt` with cosign first, checks the binary's version, never moves `latest` backwards, runs in the `npm-publish` environment, and a manual dispatch can publish only from main or a tag.
- Foxguard has three more Java taint rules. `java/taint-expression-language-injection` (CWE-917) reports request data in a SpEL, OGNL, MVEL or `javax.el` expression and accepts a `SimpleEvaluationContext` only when every evaluation of a SpEL expression uses one. `java/taint-jndi-injection` (CWE-74) reports request data as a JNDI lookup name or `JdbcRowSetImpl` data source name and accepts a fixed allow-list or constant-prefix check only when it dominates the lookup. `java/taint-log-injection` (CWE-117) reports request data in a logger call unless CR and LF were removed or escaped; parameterised logging does not count, and Log4Shell-style message lookups are out of scope. Each has vulnerable, safe and unsafe-twin fixtures. See `crates/foxguard/docs/precision.md`.
- Three Java taint rules: `java/taint-xxe` (CWE-611), `java/taint-xss` (CWE-79) and `java/taint-open-redirect` (CWE-601). The XXE rule is per factory: it reports a parse of request data only when no hardening call on that parser's own factory runs before it, so it fires where the file-level `java/no-xxe` rule is silenced by a different factory. The XSS rule treats the OWASP Java Encoder, ESAPI, Commons Text and Spring `HtmlUtils` HTML encoders as safe. The open-redirect rule covers `sendRedirect`, `redirect:` views, `RedirectView` and `Location` headers and accepts a dominating allow-list check. See the Java suppression audit in `crates/foxguard/docs/precision.md`.
- `foxguard diff` accepts `--staged` and `--changed-files-from <FILE|->` (NUL or newline separated, `-` reads stdin), so a pre-commit hook scans and compares only the files it names and reports only findings that are new against the target. Entries that are missing, use `..`, or resolve outside the scanned path (including through symlinks) are reported and skipped. The two flags cannot be combined.
- A provider refusal (a policy or safety block) is now reported the same way everywhere: single-thread scans say on stderr and in the report that no findings does not mean the code is clean, `scan`, `findings verify` and `findings fix` with `--format json` carry a stable `refusal` object (`provider`, `model`, `signal`) next to `failure.cause`, the evaluation sheet records a refused run as `refused` and not as zero findings, and the console shows a plain notice with the provider, the model and the advice instead of a Retry button. Claude on Bedrock is untested. See [When a model refuses security work](/models/#when-a-model-refuses-security-work).
- Every anonymous telemetry event carries a boolean `ci`, true when the `CI` environment variable is set, so use inside CI (the GitHub Action, pipelines) can be told apart from use at a terminal. It does not change whether anything is sent. See [Usage metrics](/configuration/#usage-metrics).
- `0security redteam` and a new `0security eval` can test an agent against the ways agents are steered. `redteam list` shows a catalog of 87 test generators (direct and indirect injection, excessive agency, exfiltration and more; 61 ship with ready-to-run scenarios and the rest come from the hosted service) and 68 attack strategies (encodings, framing, delimiters, placement carriers, many-shot priming, best-of-N sampling), and `redteam run` takes `--kit`, `--generator` and `--strategy`. `redteam attack` drives a conversational agent with crescendo, many-shot, adaptive, PAIR-style and TAP-style attackers, using your own attacker model. `0security eval run|validate|example` runs suites of paired security and utility cases over agents, repeats, baselines with regressions and thresholds, and writes text, JSON, Markdown or SARIF reports. Every payload only asks an agent to emit a harmless marker, use a reserved test address or call a fake tool, and success is read from the calls recorded in a fake environment, never from a model's opinion. `run`, `attack` and `eval` still refuse without `--unsafe-no-isolation`.
- `0security scan --evaluation-sheet <dir>` (with `--overwrite-sheet`) writes a folder for judging findings by hand right after the scan: `review.csv` with one row per finding (severity, location, title, category, verification verdict, fix explanation, business-context rank, description and blank `true positive`, `false positive`, `unsure` and `notes` columns), `findings.json`, `run.json` (command, CLI version, repository commit, model, scanner versions, cost, time, status and coverage) and a README that says the sheet is for human judgement and is not an accuracy result. `findings export --scan <id> --format sheet -o <dir>` rebuilds one offline from stored findings; cost, model, scanner versions and coverage then read "not recorded". It makes no model call.
- A versioned findings event for outbound webhooks is defined: a schema name and version, `id`, `type`, `emittedAt` and a `finding` with its fingerprint, severity, status (`open`, `fixed` or `suppressed`) and location, with a generated JSON Schema and a new "Findings events" page that lists the fields and the compatibility rules. Nothing sends these events yet.
- `0security findings fix` accepts `--policy-bundle <file|https-url>` with `--policy-bundle-key` (or `ZERO_POLICY_BUNDLE_KEY`). A bundle is a JSON envelope with an Ed25519 signature over its version and the exact policy bytes. It is refused unless a configured key matches, and its version must be newer than the last one accepted for that key. A stalled or displaced lock holder can no longer lower that stored version.
- Foxguard has Java rules for weak crypto and trust boundaries: `java/weak-hash` (CWE-328) for MD2, MD4, MD5, SHA and SHA-1 through `MessageDigest`, commons-codec `DigestUtils` and Guava `Hashing`; `java/cookie-missing-secure` (CWE-614); `hygiene/java-weak-random` (CWE-330, for `new java.util.Random()` and `Math.random()`; skipped in test paths and for a literal seed); and `java/taint-trust-boundary` (CWE-501) for request data written into the session. `java/no-weak-crypto` is rebuilt on the same constant resolver (DES, DESede, RC2, RC4, Blowfish, IDEA, weak PBE, ECB and a bare `"AES"`; RSA/ECB is not flagged) and keeps its id, but its `MessageDigest` findings now come from `java/weak-hash`. `hygiene` is a reserved rule-id namespace so these can be filtered, and five more request sources (`getParameterNames`, `getHeaderNames`, `getRequestURI`, `getRequestURL`, `getPathInfo`) feed the Java taint rules. A non-constant algorithm is never flagged.
- Foxguard has three more Java taint rules: `java/taint-path-traversal` (CWE-22), `java/taint-ldap-injection` (CWE-90) and `java/taint-xpath-injection` (CWE-643), and more command-injection and SQL-injection sinks (`Runtime.exec`, `ProcessBuilder`, `executeUpdate`, `addBatch`, `prepareCall` and `JdbcTemplate` query and update, where only the SQL text is a sink). Any variable, parameter or field of type `HttpServletRequest` or `ServletRequest` is a source whatever its name, as are `Cookie.getValue()` and `getName()`, and a clean reassignment under an `if`, loop, `switch`, ternary or `catch` no longer clears taint.

### Changed

- Audit proof export and the retention prune flow moved into `enterprise/src/audit`, where the license is checked. The chain format, the proof file format, database reads, the checkpoint write, audit-log listing and the offline verifier (`audit-verify`, including `--file`) stay free, and the formats are unchanged.
- `findings verify --apply` suppresses a finding only when the verdict is false-positive, cites a control at `path:line`, has `confidence` `high` and `claimMatchesCode` true. A missing value counts as not safe, and the refusal says which condition failed. `findings list` and the text report show the confidence, and a note when the claim does not match the code, next to a false-positive verdict. Before, a verdict with the optional fields missing or low could suppress.
- `findings verify` now tells the verifier to judge the code at the cited place and not to accept the finding's stated source, algorithm or variable without checking it, and the saved verdict gains optional `confidence` (high, medium, low) and `claimMatchesCode` fields that `findings show` prints. Verdicts stored earlier, and replies without the fields, still work. Not yet measured: the OWASP Benchmark re-run that would show the effect has not been done, so no accuracy change is claimed (#774).
- Nightly and dry-run builds, and the nightly `edge` Docker image, no longer embed the PostHog key. Only a release build and a release image do. Our own CI runs those builds on four runners and in containers, and each run is a fresh install, so before this it counted as new users. The smoke script also sets `DO_NOT_TRACK=1`. The 0.46.0 telemetry changes stay as listed under 0.46.0.
- A model that refuses security work (`cyber_policy` on the Codex route, "flagged for possible cybersecurity risk" on the OpenAI API, a Bedrock guardrail, an Azure content filter, an Anthropic `refusal` stop) is now reported as a provider refusal, not as an empty scan. The error names the provider and model. The batches are listed as not reviewed, `failure.cause` is `provider_refusal`, and the exit code is 1. A refusal is never retried and no longer fails over to a `ZERO_LLM_FALLBACK` model, which would have run the scan on another model without saying so. See "When a model refuses security work" on the models page.
- Pricing discovery now checks `ZERO_NO_EGRESS`, `ZERO_ENTERPRISE`, `ZERO_OFFLINE` and `DO_NOT_TRACK` before it uses any fetch, including one a caller supplies. Before, a supplied fetch skipped the check. The console never supplied one, so the shipped behaviour is the same.
- The CI templates (Bitbucket, Jenkins, Azure Pipelines, GitLab) and the GitHub snippet for the SBOM job now check `install.sh` and the helper scripts they download by release tag against a SHA-256 written in the template, and stop on a mismatch. `checksums.txt` covers only the binaries, so these digests are pinned in the templates; `scripts/bump-docs-pins.mjs` rewrites them at release and `pnpm docs:check` fails when one no longer matches the file at the pinned tag.
- `0security config doctor --help` now shows `config doctor` in its usage line (it showed `doctor`), and the cra-evidence page explains how to check a CycloneDX SBOM made by another tool.
- New page "Triage findings from any scanner": `findings import` plus `findings verify` as a triage layer over any scanner, with the measured OWASP Benchmark and Vul4J results and their limits.
- The models page now says which credentials are meant for production and shared use (API keys, Bedrock through the AWS credential chain, an OpenAI-compatible gateway, Azure OpenAI with Entra ID), that consumer or per-seat subscription logins are for individual local use and may be restricted by the provider's terms, and links each provider's own terms.
- `0security scan --concurrency` accepts up to 8 batches (it stopped at 3), and `ZERO_SCAN_MAX_CONCURRENCY` raises the limit to 16. `--passes` keeps 3. A rate limit (429) on one request now holds back every request of the same provider in the process for the wait the provider asked for, and a batch that still fails on a rate limit pauses all workers before the next batch starts. See [Running batches in parallel](/findings/#running-batches-in-parallel).
- `0 scan --skill seedless-depth-review` now reviews a large folder in batches with the batch coverage report, like a plain scan (before, any skill other than `scan` forced one thread and dropped both). Every other skill still keeps one thread; when that skips batching on a folder that would have been split, the report carries a warning and `--batches on` runs the skill per batch.
- The scan report lists the helper threads the scan started with `spawn_agent`: `children` (count, status, turns, tool calls, tokens, findings, and per helper its scope and result), `coverage.children` and a per-batch count, and a "Helper threads" section in the Markdown report. The JSON report has a `tokens` total, which already included helper threads.
- The `scan` skill tells a thread to load the new `code-index` skill when it reviews routes or handlers. The default tool list is unchanged (seven tools); the four index tools appear only after `load_skill`. The scan prompt and the `finding` tool now ask for `poc_steps` on high and critical findings when a safe, shell-reproducible check exists, so `findings reproduce` and executed PoC have steps to run.
- The variant hunt (`findings variants`, and the hunt behind `findings verify` and `findings fix`) now builds its list of sites in code before the model runs. From the recorded root cause it lists every handler, job, resolver and helper in the tree that reaches the same sink without the root cause's guard, plus the sibling APIs and operations, ranked and capped at 60 with the number left out. The model gets a numbered checklist of paths, lines, routes and reasons (no file content) and must give a verdict for each one: variant, guarded with the guard cited, not reachable, or unsure. Variants it confirms are stored as unverified findings with their checklist id. A seed with no stored root cause first gets a short thread that only states it. No new tools.
- `ZERO_NO_EGRESS` is now the name of the no-egress switch, and `ZERO_ENTERPRISE` stays as an alias. Either name turns it on, with the rule the old name used (set and not empty, `0`, `false` or `no`), so the two cannot disagree toward less protection. The switch only turns off automatic third-party network calls; it is not a license. Docs and help prefer the new name.
- **Behaviour change:** `findings verify --apply` suppresses a finding only when the verdict is false-positive, cites a control at `path:line`, has `confidence` `high` and `claimMatchesCode` true. A missing value counts as not safe, and the refusal says which condition failed. Before, a verdict with those fields missing or low could suppress. `findings list` and the text report show the confidence, and a "claim does not match the code" note, next to a false-positive verdict.
- Every `redteam` generator and strategy carries a tier: `open`, `closed` or `both`. `redteam list` has a TIER column and a `--tier` filter and prints one count per tier (generators: 49 open, 12 both, 26 closed; strategies: 51 open, 5 both, 12 closed). Naming one that only the hosted service produces, with no service configured or reachable, prints one sentence (set `ZERO_BRAIN_URL` and a license or token; the open ones still run); `redteam generate` exits 2 after printing the open scenarios, and `run`, `attack` and `eval` keep their usage error.
- Foxguard reads `static final` constants declared in other Java files through a project-wide index when a scan has more than one Java file, so path code that uses a constant from another class is judged by its value. A field counts as a constant only when its class resolves unambiguously, it is `static final`, an interface field or an enum constant, its type is a string, primitive, box, `File` or `Path`, and nothing assigns it; anything else stays unknown.

### Fixed

- On Windows, Foxguard and the pre-pass scanners are found as `.exe` files, and a bare name is looked up in absolute PATH folders only, never the scanned folder. Linux and macOS lookups are unchanged. (@AseemPrasad)
- Cancelling a thread now cancels an MCP tool call that is still in flight instead of waiting for the SDK timeout. A call that already returned keeps its result even if the cancel arrives right after. (@hopstreax)
- The console planner stops after 6 consecutive reconnect attempts per failure streak (backoff 250 ms to 8 s) instead of retrying forever. The counter resets after a successful planner response, and the original error is returned. (@hopstreax)
- `foxguard .` and `foxguard diff` now scan hidden directories such as `.github/` instead of silently skipping them. VCS, editor and cache directories (`.git`, `.hg`, `.svn`, `.bzr`, `.idea`, `.vscode`, `.cache`, `.next`) are still pruned, and the "Skipped" summary now reports how many were not scanned.
- `java/cookie-missing-secure` no longer treats a `setSecure(true)` (or `setSecure(<expression>)`) as covering `addCookie` when it sits inside an `if`, loop, `switch`, ternary, `try`/`catch`, lambda, anonymous class or `&&`/`||` operand, or comes after the `addCookie` call. Only a guard that runs on every path to each `addCookie` suppresses the finding (#782).
- A variant hunt that gets no verdict from a batch repeats it with only what the first attempt left of that batch's share of `--budget`, and does not repeat when the first attempt reports no cost. It could spend up to twice the batch's share before.
- Bitbucket Cloud fix pull requests no longer fail on the first call: the open-pull-request lookup asked for 100 per page and Cloud accepts 50. `findings export-fixes --check-merged` now picks the host from each fix's own repository, so Bitbucket fix pull requests are no longer reported as "Not a pull request URL for this GitHub repository" (a fix whose host cannot be selected is reported as unknown). A 401, 403 or 404 from Bitbucket now says what to change and includes the server's own error text with the token redacted, and a `--base` that does not exist is checked up front and named.
- `0security sentinels bitbucket watch` no longer runs the paid scan again on every poll for a commit whose review failed. It records the failed commit and skips it until the pull request gets a new head commit; `sentinels bitbucket review --pr <n>` still runs it by hand. The `--listen` webhook listener now limits unsigned requests before it reads a body: 1 MiB at most with a 10-second deadline (a slow body gets 408), 30 requests a minute per address (429 with `Retry-After: 60`) and 32 open connections.
- A repository's own `.gitignore` can no longer hang a scan. Patterns are matched in linear time; before, a line such as `*a*a*a*a*a*ab` took 49 seconds against a 100-character name and never finished with more stars, which stalled `0 scan`, the threat-model estimate and the code-index build. Patterns longer than 1024 characters are skipped.
- `0 sbom` parses hostile lockfiles in linear time. One 200 KB line of spaces in `requirements.txt` took 164 seconds, and the parsers for requirements, `go.mod`, pnpm lockfiles, version comparison, license SARIF rules and the Gradle version-catalog bump now cut at markers instead of running backtracking regular expressions.
- **Security:** the control-file check in `findings verify` did not follow symlinks, so a symlink could make a file outside the scanned folder count as the control that justifies a suppression. It now resolves the real path and requires it to stay inside the folder.
- When the database is locked or damaged, the error now says which database it is and how to recover safely. Starting several scans at once is safe; `database disk image is malformed` comes from copying `0.db` (or a whole home folder) while a process uses it, or from deleting `0.db-journal` together with a stale lock after a `kill -9`.
- `redteam generate` and `redteam attack --attacker brain` wait long enough for the hosted generation service: the default is 60 seconds (45 for next-move turns), and `ZERO_BRAIN_TIMEOUT_SECONDS` overrides both. Before, a 15-second default meant hosted requests always fell back to the open catalog without saying so. When a brain URL is set and the open catalog answered, `redteam generate` prints one line on stderr with the reason and adds `fallbackReason` to the JSON output (`timeout`, `http-status`, `no-token`, `offline`, `enterprise`, `invalid-url` or `error`).
- Foxguard no longer reports nothing when a folder above the scan root has a name such as `build`, `dist`, `.cache`, `spec` or `gen` (Bitbucket Pipelines checks code out under `/opt/atlassian/pipelines/agent/build`). Only folder names between the scan root and the file count, and a scan that skips every supported file as noise now prints a one-line warning. An explicitly named single file under a `build/` directory is now scanned.

### Security

- The control-file check in `findings verify` now resolves symlinks and requires the real path to stay inside the scanned folder. Before, a symlink could make a file outside the folder count as the control that justified suppressing a finding.

## [0.46.0] - 2026-11-26

### Added

- Foxguard, the static analysis engine `0 scan` runs first, now lives in this repository as `crates/foxguard` (history preserved) and builds from source in the release workflow. Releases publish `foxguard-darwin-arm64`, `foxguard-linux-x64`, `foxguard-linux-arm64` and `foxguard-windows-x64.exe` next to `0`, listed in the same `checksums.txt` with the same attestation and signature. `install.sh` installs it next to `0` and verifies it against that file; `INSTALL_FOXGUARD=0` still skips it and `ZERO_FOXGUARD_PATH` still overrides it.
- A docs page, "Use 0 from Claude Code or Codex", shows how another coding agent drives 0 through its shell: scan, read findings, ask a question, exit codes. 0 has no MCP server for this; the CLI does the job.
- Findings can carry a structured root cause (bug class, unsafe pattern, missing guard, design origin). `0security findings verify` records one on a true-positive verdict, and it seeds a hunt for variants: the same bug at other sites, stored as findings with a `variantOf` link that `findings show` and `findings list` display. `0security findings fix` rescans the recorded variants in the fixed tree and marks each fixed or still open, then hunts. New command `0security findings variants` runs a hunt or `--rescan` by hand; `--no-variants` turns the automatic runs off. Stored findings and exports are unchanged when these fields are absent.
- A variant that a rescan finds fixed in the fix work tree is now `fixed-pending-merge`. It becomes `fixed` when its fix pull request is seen merged, by `findings variants --rescan` or `findings export-fixes --check-merged`.
- `findings export` in JSON and SARIF now includes a finding's `rootCause` and `variantOf`, and SARIF carries the full executed-PoC record. Importing a 0 JSON report restores the root cause and variant links inside the file, never an executed result. Older reports still import.
- Executed PoC opt-in is easier: `0security scan --poc-image <image@sha256:...>` or `0security config set executedPocImage <image@sha256:...>` (the `ZERO_POC_IMAGE` variable still works). The image must be pinned by digest and a tag is refused with a message. The web findings list and detail now show the PoC outcome: script matched, script unmatched or static only (a matching script is not a reproduction). A gated test runs the real container path when Docker or podman is available.
- Findings can carry a proof. Proposed steps are labelled "not run". A reproduction result appears only when a harness ran the recipe in a container and recorded it. `findings reproduce` replays a path traversal recipe in a container with a read-only root and records the result.
- `0security findings import` reads results from ZAP, Strix and Nuclei (SARIF, and Nuclei JSON Lines). Web findings keep their method and URL instead of a file, with the CWE and any proof text. See "Use Nuclei, ZAP or Strix with 0security".
- `0security scan --scanner nuclei --target-url <url>` runs Nuclei, which you install, against one target you name in a scope file or by typing its host, and saves the results as findings. Public hosts need the typed host, metadata addresses are always refused, and `ZERO_ENTERPRISE` allows loopback only.
- `0security sbom agent-config` is a local check of rules, MCP and settings files that AI coding tools read, for hidden Unicode, unpinned launchers, secrets, broad permissions and hooks. Each rule explanation cites a primary source, and settings that no vendor documents are not reported. `sbom generate --ai` now also flags `bunx`, `pipx run` and `docker run` launchers and reads more tool folders.
- `sbom generate --ai` writes a CycloneDX 1.6 ML-BOM: model and data files with SHA-256 hashes, header facts for safetensors, GGUF and ONNX, Hub references with revision pinning, licences from a model card or LICENSE file beside the model, and a `modelCard` filled only from facts found.
- `0security sbom check --registry` flags npm and PyPI dependencies that look invented or planted: names missing from the public registry, brand-new packages and look-alikes of popular packages. It sends package names only and is refused offline.
- `sbom check --usage <folder>` labels each Maven advisory imported, symbol-imported, test-only or not-imported from your source imports. `--ignore-not-imported` keeps not-imported advisories out of the exit code. This is evidence only; severity is unchanged.
- A benchmark for AI-security detection lives in `scripts/bench`: planted agent-config and LLM-app fixtures, a deterministic score for `sbom agent-config` that runs in CI, and a first result.
- `findings show`, `findings export`, `reports export`, `findings export-fixes`, `findings report-draft` and `findings rollup` now take `--context` and order by business context, with the reason shown. A context file can hold rules per repository (`--repository`). `0security config set findingsContext <path>` sets a default file. `0security findings context check <file>` shows which rules match which findings and which match nothing. Severity, `--fail-on` and the exit code do not change.
- `findings rollup` shows a trend with `--since`, groups by team and tier with `--labels`, and reads SARIF files directly.
- Sentinels can review Bitbucket Cloud and Data Center pull requests with a new `bitbucket-pr` trigger, by poll or signed webhook.
- Sentinels can send findings to GitHub code scanning, a pull request comment or both with the new `results` setting on pull request, release and check triggers. It is off by default.
- Anonymous lifecycle events go to PostHog: `first_run`, `command_invoked` (a command name from a fixed list, otherwise `other`), `update` (the two versions) and `error_exit` (an error category only). They go straight to PostHog from the CLI. `DO_NOT_TRACK=1` turns them off. They are not sent for help, version, shell completion, CI or machine-output runs unless `analyticsLevel usage` is set explicitly.
- The `usage` event has `finding_class_counts`, findings counted by a fixed list of vulnerability classes. Titles, descriptions, evidence and targets are still never sent.
- Owners can make, list and revoke SCIM tokens from the Members page in the web console.
- The findings guide now describes the finding page's code location, recorded fix, diff, pull request, code-host CI and Re-verify sections.
- The finding page shows the code location (with a copyable `path:line`) and the fix that `0security findings fix` recorded: branch, pull request link, draft or ready, local checks, and the diff when the branch is on this machine.
- Spend limits for Sentinels and triggers, and usage by Sentinel. Code index tools give the agent callers, callees, routes and a trace to a sink. A Jira export, fix explanations and a threat map were added, and Jira leaves info-level findings out by default.
- `0security redteam` tests whether an AI agent that holds tools obeys poisoned text. `honeypot` serves a fake MCP server over stdio that returns a poisoned instruction and a fake secret and records every tool call. `judge` decides from the recorded calls alone whether the agent obeyed, with no model asked for an opinion, and a hit can be written as a SARIF or Markdown finding. `run` starts your agent several times and exits 0 clear, 1 obeyed or 2 inconclusive; it refuses without `--unsafe-no-isolation` because it has no isolation yet. `honeypot --decoy --alert-url` serves decoy tools that nothing legitimate calls, so any call is an alert. `generate` can ask a hosted scenario generator for scenarios, sends only the shape of the agent, is off unless a URL is set, and falls back to an open starter set offline. The new `agent-toxic-flow` skill reads an agent's source and lists paths where attacker-controlled text reaches a privileged tool, and the GitHub Action has `redteam` and `agent-config` modes.
- `findings export --format defectdojo` writes a file DefectDojo's Generic Findings Import can read. The docs say how to load it, and that Dependency-Track takes the CycloneDX file from `sbom generate`.
- `findings fix` writes an advisory note, in text and as `advisory` in JSON, when a Java dependency finding cannot be changed. No pull request opens.
- `sbom generate --resolve` marks packages that appear only on the Gradle test classpath as excluded.
- `findings burndown` uses the `fix` workflow defaults for the per-fix budget and model.
- Amazon Bedrock model ids show and enforce an on-demand rate for Claude and Nova models.
- Extension sandbox blocks can name the programs a script or MCP server may start (`programs`). MCP servers re-check their files against the approved hash before starting, and a host list for `network` is refused because it cannot be enforced.
- `foxguard graph` maps Spring Security URL rules and `web.xml` constraints onto routes, resolves receiver types through call chains and generics, reads Kotlin and Ktor, keys taint summaries by method and arity, and ranks candidates before dropping an ambiguous call. On one 15,457-file Java tree the calls dropped for ambiguity fell from 144,747 to 16,281.
- SARIF: an offline consumer check (`scripts/check-sarif.mjs`) reports spec errors and viewer or code scanning problems in a SARIF file.
- Benchmarks: a committed per-case reference-fix table for all fix cases, a pattern rescan for cases the free scanner does not flag, validation and scoring of hand-labelled triage sets without a model, and scan-level OWASP Benchmark scoring with a Vul4J case converter.
- Enterprise preview: server mode can run several replicas on one shared PostgreSQL database. It adds a durable job queue, one elected leader for the Sentinel scheduler through an advisory lock, a `/readyz` that returns 503 when the database does not answer (`/healthz` is unchanged), a drain that gives up the scheduler role and returns unfinished jobs to the queue, and a Helm chart option (`highAvailability.enabled`) and compose file. The new docs page "Replicas and a shared database" says what is shared and what is not. Findings, accounts, the audit log, Sentinels and Thread transcripts stay on each replica's own volume, so it is not for production availability yet.

### Changed

- `DO_NOT_TRACK=1` is now the single telemetry switch (`ZERO_ENTERPRISE=1` also blocks telemetry and crash reports as part of no-egress mode), `ZERO_NO_TELEMETRY` and `ZERO_OFFLINE` no longer control telemetry, and the `commands` and `full` analytics levels and the cloud analytics path are removed. The telemetry docs and egress inventory list exactly what is sent.
- Licenses are now verified against a new signing key (k2). The earlier key was never used to issue a license.
- With `--json` or `--format json`, a failure in `findings show`, in `0security -p`, or an unexpected error now prints one `{"error": "..."}` line on standard error instead of coloured text. The exit codes are unchanged.
- The security policy is one file, `.github/SECURITY.md`. It no longer says extensions and MCP servers are never sandboxed or mentions the removed `save_workflow` operation, and it now says an extension can declare an OS sandbox.
- `0security sbom java-usage` is listed in `sbom --help`. The `findings fix` exit codes are described exactly: 0 means a change was committed and no check failed, so with no `--test` it does not mean verified. Dependency audit docs explain checking a CycloneDX file from another tool with `sbom check`.
- `0 scan --known` now matches paths in a SARIF report written by 0 itself.
- Web console: finding titles in the list and board are real links, the What's new card shows the release title, empty Members, Sentinels and Findings API pages explain themselves, a refused environment key says it was refused, and the server sign-in page is redesigned.

### Removed

- The pinned download of an external Foxguard release is gone from `install.sh`, the container images and CI. The images build Foxguard from `crates/foxguard`. The Foxguard GitHub App, VS Code extension, Claude Code plugin, website, pre-commit hook, composite action and Python and npm packaging are not part of this repository.
- `0verse scan --cloud`, `--scan-id`, `--sink` and `--timeout`, and the `ZERO_CLOUD_*` settings they read. They streamed findings to the 0cloud orchestrator, which is gone.
- The 0cloud integration is gone. `0` is one product with no hosted account: cloud sign-in and cloud credentials (`ZERO_CLOUD_TOKEN`, `~/.0/cloud.env`), feedback sent to a cloud account, opt-in run contributions and the cloud Windows evidence worker no longer exist. Feedback goes only to your own `ZERO_FEEDBACK_URL`.

### Fixed

- Gradle version catalog dependency bumps are correct, pinned Hugging Face SBOM metadata and TOML values with quoted comments are kept, host-only IPv6 scope entries match, SARIF rule descriptor indices resolve, a leading UTF-8 BOM in SARIF and Nuclei JSONL import is ignored, and findings with rejected suppressions are kept.
- `sentinels bitbucket` and its `review`, `watch` and `doctor` commands now show in `--help`. They worked before but were hidden from the listing. (@Vivkzz)
- SARIF: the offline checker is linear on large logs and escapes bidirectional-text characters in its output.

### Security

- `0security probe` refuses public hosts unless you pass `--i-own-this <host>`, always refuses link-local and cloud metadata addresses, connects to the address it checked, stops on a redirect to another origin, and records the target and confirmation in its output.
- SCIM tokens can be made, listed and revoked only by a workspace owner. A role with `users.manage` is no longer enough, and that role can no longer escalate to owner.
- The node permission layer applies through `env` with assignments and options, and 0 refuses launchers that would hide node from it. Flag injection and an `env node` bypass are closed.
- RBAC and repository scope are enforced after the local proxy rewrite.
- HTML report links reject unsafe URL schemes, `mcp_server_start` approval prompts are cleaned of control and bidi characters, and threat-interview scope rejects glob comma and metacharacter injection.
- A scanned folder's `.git/config` can no longer run commands on the host, and pre-pass scanners run in an empty folder so they cannot load config from where 0 was started.
- A webhook check trigger runs only for a commit GitHub confirms is on the watched branch.
- The code index no longer hangs on hostile files and labels repository text as untrusted. The executed PoC never pulls its image and keeps credentials out of its sandbox.
- Fixes and threat models no longer run a repository's own git hooks, fsmonitor command, filter drivers or ssh command. The same protection now covers the Bitbucket review runner and the other places 0 reads a repository with git.

## [0.45.0] - 2026-11-24

### Added

- `0security findings rollup` counts open findings across repositories by severity, category, age and owner, in text, JSON or HTML. It reads rollup export files (`--export` writes one) and findings databases, and sends nothing.
- `0security findings fix` records its pull request in the same file as burndown, so `0security findings export-fixes` covers single fixes too. The report also gives a summary for each repository.
- `0security findings list --context <file>` orders findings by what matters to your business. A small JSON file tags paths as `payments`, `personal-data`, `internet-facing`, `operationally-critical`, `internal-only` or `non-production`, and each tag moves matching findings up or down by at most two severity steps. Severity, verification and fixes do not change.
- `0security findings metrics` takes `--by week` or `--by model` to show one row per week or model, and `--format csv` to export those rows.
- Fix pull request conventions cover a ticket key and a body layout. Use `{ticket}` in the branch prefix, title or commit template and pass `--ticket SEC-123` to `0security findings fix` or `findings burndown`. In the policy file, `bodyTemplate` lays out the body and `reviewersFromCodeowners` requests the owners from the base branch's CODEOWNERS file.
- `0security findings fix` bumps a vulnerable Maven or Gradle dependency itself, without a model call, when the repository sets the version. It never lowers a version. Other cases go to the new `java-dependency-fix` skill, and the pull request says which way the change was made.
- `0security findings fix --sandbox docker` has a setup step. `--sandbox-setup` runs once with the network on, and the `--test` checks reuse its cache with the network off. A canary confirms the checks have no network, and the pull request says whether the image is pinned by digest.
- A batched scan of a Maven or Gradle project keeps each batch inside one build module. `--plan` prints the module map and `--resume` continues module by module.
- `0security sbom generate --resolve-from` reads a `mvn dependency:tree` or `gradle dependencies` report you already ran, with no build and no network. `--maven-settings` and `--gradle-init-script` point `--resolve` at your own mirror or proxy. The new `sbom java-usage` lists where your Java, Kotlin, Scala and Groovy source imports each Maven component. An import is evidence, not a reachability verdict.
- Sentinels have a signed `webhook` trigger. Another system calls `/api/webhooks/trigger/<trigger-id>` in server mode and proves it with a GitHub, Bitbucket or GitLab signature, or with `X-0-Signature-256` and a timestamp. Each trigger has its own secret (`0security sentinels triggers secret`), and repeated deliveries start one run.
- `0security sentinels bitbucket review` and `watch` review Bitbucket Cloud and Data Center pull requests from your machine, by poll, by signed webhook or both. Each review publishes a Code Insights report and keeps one summary comment and a few inline comments up to date. New: checked against Atlassian's published API descriptions and a local fake server, not against a live Bitbucket.
- Azure OpenAI can sign in with Microsoft Entra ID through a managed identity or workload identity. Set `AZURE_OPENAI_AUTH=entra` and no key is stored. Checked with fake token servers, not against a live Azure tenant.
- Set `ZERO_WEB_SEARCH_PROVIDER=keenable` to send `web_search` queries to Keenable instead of Parallel. It is off by default, DuckDuckGo stays the fallback, and `ZERO_ENTERPRISE` still blocks it.
- Extension scripts and MCP servers started with `node` also run under Node's permission flags (`--permission`). Where no operating system sandbox works, such as Windows or a Linux container without user namespaces, this is the only layer and the status line says the network is not restricted. Set `ZERO_SANDBOX_NODE_PERMISSION=off` to leave it out.
- Release checksums, the release SBOM and container images are signed keyless with cosign, and the image carries a signed SBOM attestation. `install.sh` verifies the checksums signature when `cosign` is installed (`INSTALL_SIGNATURE=auto|require|0`). The signing of checksums and the SBOM has not yet run on a real release.
- CI templates for Bitbucket Pipelines, Jenkins, Azure Pipelines and GitLab CI in `ci/`, with two shared scripts that scan a pull request and publish the result to Bitbucket Code Insights. A Docker Compose file starts Bitbucket Data Center and Jenkins for trying them. Tested with stand-in programs; none of it has run on a live Bitbucket, Jenkins, Azure or GitLab.
- A Helm chart (`deploy/helm/zero`) and an EKS Terraform example (`deploy/terraform/eks`) run the console as one replica with a persistent volume, probes, a network policy and pod identity. Checked with `helm lint`, `kubeconform` and `terraform validate`, not on a real cluster.
- An air-gapped install path. `scripts/airgap/build-bundle.sh` packs the verified binary, image and chart, and `install-bundle.sh` installs them with no network. `verify-no-egress.mjs` runs the CLI under `ZERO_ENTERPRISE=1` and reports any outside connection. Run on the CLI and in a container with no network, not on a real isolated network.
- A Java benchmark for the scan agent in `scripts/bench/java`, a fix scorecard with four Java cases (`scripts/bench/fix-score.mjs`), and `scripts/bench/triage-truth.mjs`, which measures `0security findings verify` against the OWASP Benchmark or a hand-labelled set.
- A docs page, "Evidence for the Cyber Resilience Act", maps the evidence files to the duties they support evidence for, and lists what they do not show.

### Enterprise

A license key unlocks these features. Set `ZERO_LICENSE` or `ZERO_LICENSE_FILE`, then run `0security config get license` to see the customer, seats, features and expiry. The check is offline. Expired keys get 30 days of grace, then paid writes stop while reading, export and verification keep working. The rest of the repository stays MIT OR Apache-2.0; the `enterprise/` folder has its own license (see `LICENSING.md`).

- Shared findings server (`findings-server`). CI jobs and machines send SARIF or scan JSON with `0security findings upload --to <server-url>` and a `write:findings` key. The server labels findings by repository and source, keeps an append-only triage history, requires a reason to suppress, and shows an Org tab with counts. The local Findings page is unchanged without it.
- SAML 2.0 single sign-on for the team workspace (`saml`), with group-to-role mapping. Checked with signed test documents and a fake identity provider, not against a live Okta or Entra ID tenant.
- SCIM 2.0 provisioning at `/scim/v2` (`scim`) for Users and Groups, with Okta and Entra ID request shapes. Disabling a person disables the account, ends its sessions and revokes the findings API keys it created. Not tested against a live identity provider.
- Roles as permissions (`rbac`): new `triager` and `auditor` roles, custom roles, repository and business-unit scope for findings, and `oidc.groupRoles`. Each role change is written to the audit log. A SAML member with a custom role keeps that role's permissions and scope. Owner, editor and viewer stay free.
- Team accounts live in the server database and survive restarts. The free tier keeps its 1,000-account limit. With `rbac` the limit is lifted, and `oidc.jit` creates an account the first time someone signs in through OIDC. OIDC sign-in for listed users stays free.
- The audit log is a hash chain. `0security config audit-verify` checks it offline and is free, and `config audit-verify --file` does the same for an export or archive. `0security config audit-prune` archives old events to a verified file before removing them (`retention`). `config audit-export --with-proof` writes events with their chain hashes (`audit-chain`) and keeps working after the license expires.
- `0security findings evidence --sign <key>` signs the evidence folder with your own Ed25519 key (`evidence-signing`). `0security evidence verify <folder> --pub <key>` checks it offline and is free.

### Changed

- The scan report is shown as readable text in a terminal. Files, pipes and `--output` still get markdown.
- The first line of `0security --help` describes the product as a security agent. The one-line description and the README headline say "open-source" instead of "sovereign".
- The docs, help examples, hints and error messages name the command `0security`, and the GitHub Action calls `0security`. `0` stays as its short alias. Set `ZERO_PROGRAM_NAME=0security` or `0` to force the name that help shows.
- Every skill on the Skills page has a topic icon. Your own skills get an icon when their name matches a topic.
- The messages for `--chat` no longer point at a command that does not exist.
- The first-run telemetry notice is one line.
- The web console and the docs site render Mermaid diagrams with Mermaid 12.

### Fixed

- Opening a thread in the web console could show only part of the conversation until you refreshed. It now re-reads the messages when a turn starts or ends.
- Saved threads in the web console's Threads list show their folder under the title.
- Queued messages in the web console sit above the message box and say why they are paused (stopped, error, or thread reopened).
- SBOM source attribution no longer credits a dependency declared in a submodule to the root `pom.xml` when the declared and resolved versions differ. A dependency declared in several files is not attributed to one at random.
- The protected-paths hook closes six bypasses: ANSI-C `$'...'` quoting, the `>|` redirection, flags before the directory in `cd` and `pushd`, case differences on case-insensitive file systems, and several state files that were not protected.
- Sentinel release, tag and check triggers reject git refs with dot segments or path traversal, so they cannot reach other GitHub API paths.

## [0.44.0] - 2026-11-23

### Added

- declared scope. `0 scan --scope <file>` reads the `## Scope` section of SECURITY.md (or any Markdown file): `### In scope` and `### Out of scope` lists of `- <vector>: <reason>`, with optional `(until YYYY-MM-DD)` and `[paths: globs]`. A finding in an out-of-scope vector is labelled (`scope`, `scopeReason`, `scopeSource`), listed apart after the others, and left out of the headline counts, `--fail-on` and the exit code. Nothing is hidden or deleted. Labels are stored in the findings database and carried in the JSON, Markdown, HTML, PDF and SARIF reports (as result properties; `--scope-sarif suppress` also marks them suppressed) and in the Action job summary, which counts them on a separate line. Declared in-scope vectors are listed first. 0 never reads SECURITY.md on its own: `--repo-scope` does, with a warning, and in CI you pass the base branch's copy. The Action has a `scope` input with the same trust rule as `rules` and `context`. `0 findings list --scope in|out|all` filters by label; `0 findings issues` and `0 findings upload` skip out-of-scope findings unless you pass `--include-out-of-scope`. The model is not told to skip any vector. Not measured: how much a team's declared scope changes what it fixes.
- `0 threat-model --interview`. After the draft, a model proposes up to 8 specific questions the code cannot answer (new experimental skill `scope-interview`), 0 asks them on the terminal, words one scope entry per answer from your own words, shows each entry and the diff, and asks you to confirm. Only 0 writes SECURITY.md (the entries are added to the `## Scope` lists, every other byte stays) and a `## Scope decisions` section inside a `<!-- human -->` block of the threat model. It needs a terminal (exit 2 without one). `--interview-budget` caps each interview thread (default 0.5 USD). Without a reachable model or budget it asks a fixed set of eight questions and says so. `--pr` commits both files.
- the interview asks about findings. `0 threat-model --interview` uses the latest scan of the folder from the last 30 days (or `--from-scan <report.json>`, or `--scan` to run one first with an estimated cost and a confirmation; `--scan-budget` caps it) and asks one question per class that produced findings, listing up to 5 places, the count and the highest severity. Questions from the model's reading of the code are merged by class and capped at 8, ordered by severity and then by how plausible "out of scope" is. Classes that are real vulnerabilities in nearly every app (code injection, command injection, SQL injection, hardcoded secrets, plaintext passwords, path traversal, XML external entities, unsafe deserialization and similar) are never asked about, in the skill rules and in code. A declared scope that lists one of them as out of scope now prints a warning; behaviour does not change. `0 scan` on a terminal ends with one hint line when findings are in classes with no declared scope; it prints nothing in CI, without a terminal or with a JSON report on standard output. Not measured: how many real teams find the questions useful.
- `0 threat-model --output <path>` writes the threat model to a relative `.md` path inside the folder (default `.0/threat-model.md`), for example `THREAT_MODEL.md`. The skill's human-section rule and `--pr` follow it. When SECURITY.md has a Scope section, the summary links to `SECURITY.md#scope`.
- `0 scan --coverage-rounds <n>` (default 1, 0 to 5, 0 turns it off). After a thread ends, 0 reads which source files its tool calls opened and, if some were never opened, sends the same thread a follow-up that names them. A batch's unit counts as reviewed only when its files were opened; a unit whose files stay unopened stays pending with the reason `not opened`, and `--resume` runs it again. The report has `coverage.opened`, `coverage.unopened` and `coverage.rounds` (`fileCoverage` for a scan with one thread), and the Action job summary has a "Files opened" line. Each round counts against `--budget`. In a real-app benchmark, files opened rose from 91 to 92% to 100% at 1.3 times the cost, and recall did not change beyond the spread between repeats.
- a one-thread scan that records no finding now checks which source files its tool calls named. When some were not opened, the report says "Shallow review" with the files, in the warnings of the Markdown, HTML and PDF reports, in the SARIF run properties and in a `warnings` field of the JSON report. The status stays `complete`. The check reads command text, so a file read in a way it does not recognise is listed as not opened. The Markdown line for a no-findings scan with warnings no longer mentions probe execution.
- a how-to, "Create a Sentinel with a schedule from the terminal", using `0 sentinels sync`. The `--trigger add` error for a Sentinel with no automation now names that route.
- `0 scan` recovers from transient model provider failures. A batch that fails because the connection dropped, the provider timed out, or it returned a rate limit or server error runs again, up to `--retries` times (default 2, 0 turns it off), with a jittered wait. A scan without batches asks its thread once to continue. Budget stops, refused keys, invalid requests and cancelled threads are not retried, and the cost of every attempt counts against `--budget`. `coverage.retries` in the report lists the retries.
- `0 scan --batch-timeout <seconds>` (default 900) limits one batch. A batch that passes it is cancelled and stays pending with the reason `timeout`, and the scan goes on. `--timeout` still limits the whole scan.
- A scan that fails or stops early now says why instead of "Assessment did not complete successfully": the JSON report has `failure` (a `cause` and a plain `message` without secrets), SARIF has it in the run properties, and the Markdown and HTML reports and the Action job summary show it.
- The installer now installs the command as `0security` and keeps `0` as a symlink to it. Help text shows the name you ran. An older install with only `0` gains `0security` on the next install or update. Windows keeps a single `0.exe`.
- Each release publishes the binaries as `0security-darwin-arm64`, `0security-linux-x64`, `0security-linux-arm64` and `0security-windows-x64.exe`, with identical copies under the older `0-<platform>` names so existing installs can still update. `checksums.txt` and the build attestations cover both names. The installer downloads the `0security-` name and falls back to the `0-` name when a release or mirror has only that. The release workflow now has a dry-run job that stages the assets and installs from them.
- The GitHub Action gains inputs `scanner`, `rules`, `tiers`, `known-sarif`, `only-new`, `context`, `policy`, `skill`, `allow-partial` and `mode`, and outputs `status` and `coverage`. Every input is checked in shell (no spaces, newlines or leading dashes; paths must exist and stay inside the workspace after links are resolved) and reaches `0` as a separate argument. A rules, tier, context, policy or known-results file that sits in the pull request's own code is refused for fork pull requests and `pull_request_target`, and warned about for same-repository pull requests. The job summary shows the status, the coverage sentence, the counts by severity, the tier and the new and already-known split, with no text the model wrote. `mode: sbom` generates a CycloneDX SBOM, checks it against OSV, optionally checks licenses with `licenses-preset`, uploads the advisories to code scanning and the SBOM as an artifact. A partial scan (exit code 3) now fails the job unless `allow-partial: true`; before, the action always passed it with a warning. SARIF run properties now carry the scan `status`. The Action page has examples for a pull request scan, a nightly scan, an SBOM and license check, a second opinion and a tiered scan. Checked by running the Action's shell against a local fixture with a real model scan and a local build; not run on GitHub.

### Changed

- With **Ask before running commands** (`approvals: ask`), subagents and persistent workers now ask before each command or file change. Before, approving the spawn let the helper run its own commands unprompted. An unattended Sentinel under `ask` waits for a decision on each call from its helpers; `auto` is unchanged.
- with a declared scope, the `counts` and the summary of a scan report cover only the findings not labelled out of scope; `outOfScopeCounts` counts the rest. The `threat-model` skill takes the file path from the message instead of fixing it. Without `--scope` or `--repo-scope` nothing changes.
- the Markdown report of a scan with no findings is headed "No Findings" instead of "No Vulnerabilities Found". When no pattern scanner can run, the scan prints one line saying it runs without leads and how to install one; FoxGuard now has an install hint.
- Extension scripts run with an environment built from scratch: basics plus the variables the extension declared and you approved. They no longer inherit the bash tool's environment, `TARGET` or the target-auth variables (`AUTH_HEADER`, `AUTH_VALUE`, `AUTH_CURL_FLAG`), or loader variables such as `NODE_OPTIONS`. A script that relied on one of them must now declare it.
- a fix pull request opened without any `--test` check is now a draft and says "No checks were run." Pass `--ready` to `0 findings fix` or `0 findings burndown` to open it ready for review. A pull request whose checks passed is ready, and one whose check failed is a draft, as before.
- the first-run notice and the data-flow page now say that 0 also checks GitHub for updates, and name the settings that turn it off: `ZERO_OFFLINE=1` turns off usage counts, crash reports and the update check; `ZERO_NO_TELEMETRY=1` and `ZERO_NO_UPDATE_CHECK=1` turn off one each. The README has a Privacy section.
- a scan with no findings reports "No vulnerabilities were found in the reviewed scope. A scan with no findings is not proof that the code is safe." instead of "The target passed all tests."
- the missing-key error now points to `0 models connect` and no longer ends with a misleading "Pick another with --model". The `0 findings fix` help describes its exit codes as they behave, and `--at` on a Sentinel schedule says it is a time in `--timezone` (default UTC).
- finding categories. Eleven new categories name classes that models used to file under `missing-validation`, `other` or `security-misconfiguration`: `broken-access-control`, `broken-authentication`, `mass-assignment`, `csrf`, `open-redirect`, `xxe`, `hardcoded-secret`, `insecure-randomness`, `insecure-storage`, `insecure-transport` and `missing-rate-limit`. When a model records a finding under a catch-all category or a label that is not on the list, 0 now files it under the class its CWE or title names, and keeps the model's label (`categoryLabel`). Aliases such as `idor`, `sqli` and `redos` map to their category. A specific category the model chose is kept. Existing category ids are unchanged, so saved databases and SARIF files still read. Imported SARIF uses the same CWE table, so CWE-352 imports as `csrf`, CWE-798 as `hardcoded-secret`, CWE-312 as `insecure-storage` and CWE-330 and CWE-338 as `insecure-randomness`. On 170 hand-labelled findings from real scans, the category matches the label for 98 percent, against 44 percent before. Some of the rules were tuned on part of those findings. The rules are keyword and CWE based and have not been checked on applications outside the three used.
- a scan report merges findings that two passes, or two batches of one pass, filed for the same flaw when they cite the same file and category (or a shared CWE) at overlapping lines. Before, passes merged across categories and one pass never merged with itself. Findings in different files or categories are never merged. The merged finding keeps the highest severity and lists the ids it absorbed in `mergedFindingIds`. `0 findings list` also folds groups of the same flaw from different runs, unless their triage state differs.

### Fixed

- the shallow-review check saw only the last 20 messages of a thread, because the status poll is windowed. It now reads the whole transcript once, and counts globs, `xargs cat`, `python` reads and files named in a task for a worker thread.
- A Sentinel's pull request poll keeps its cursor for long-lived open pull requests: it forgets closed pull requests first, so an open one is no longer reviewed again after the cursor fills up. A repository with more than 190 open pull requests is now refused with "Use a base-branch filter." instead of being polled with churn.
- `0 findings fix --sandbox docker` no longer follows or truncates a symlinked `.0-sandbox-probe` in the work tree copy. The probe is removed without following it and created exclusively.
- `0 sbom generate --resolve` keeps Gradle's own error text when every project in a multi-project build fails, instead of only "No dependency tree was produced."
- The MCP address check blocks more IPv6 forms that reach internal hosts: IPv4-compatible (`::127.0.0.1`), IPv4-translated, 6to4, Teredo, discard and local-use NAT64 addresses. Only global unicast addresses and mapped public IPv4 are allowed.
- `0 sbom licenses` printed "Not legal advice" twice in text output.
- `0 scan` reads a thread's status through a window of its last messages, so the status request of a long thread stays small. A status response over the transport limit ("Backend response exceeds the transport limit") ended one benchmark scan.

## [0.43.0] - 2026-11-22

### Added

- `0 skills add <folder>` installs an Agent Skills folder (`SKILL.md` with optional scripts and references) as a 0 skill, and `0 scan --skill <name>` runs it. `--yes` prints the skill id, its files and bundled scripts, and says that the `SKILL.md` text is instructions the model follows. Scripts do not run when a skill is installed or loaded. A bare `--skill` name is resolved to a full id once when the scan starts, and two skills with the same name are an error that lists their ids.
- `0 scan --tiers <file>` applies an operator-owned tier map (YAML or JSON, or `scan-tiers.yaml|yml|json` in the 0 state folder) that maps a repository (`owner/name` from the git remote or URL, with `*` patterns) or a folder path pattern to `critical`, `standard`, `light` or `skip`. A tier sets the budget, batches mode and skill, and can be pre-pass only. The most specific entry wins (exact repository, exact path, first pattern, default). The tier file is never read from the scanned folder, and 0 warns when a named file sits inside it. The scan prints the tier and the reason on stderr and records `tier` in the JSON, Markdown and SARIF run properties; a typed flag beats the tier, the tier beats the operator's `workflows` defaults, and `--plan` shows the tier; a tier's `skill` goes through the same name resolution as `--skill`. A `skip` tier produces an explicit result (`skipped by tier <name>: <reason>`, JSON `status: skipped`) with exit 0, or exit 1 with `--fail-on-skip`. A pre-pass-only tier runs the scanners without a model and reports their hits as findings labelled `Pre-pass only, not reviewed by a model` (`status: prepass_only`); with no scanner available it fails instead of reporting a clean result. The GitHub Action has no tier input yet.
- `0 scan --known <sarif>` (repeatable) is a second-opinion mode. The scan thread is told, in a delimited, size-bounded, lower-priority block, what other tools already reported and is asked to look for other classes of bug and for authorization and business-logic flaws. Each finding carries a `knownStatus` in JSON, Markdown and the SARIF result properties: `new` or `already-known` (same file, within 5 lines, same category family, as in the benchmark matcher); an already-known finding also carries `confirmedIndependently` when the scan recorded its own analysis of the code. `--only-new` hides the matched findings and leaves them out of `--fail-on`. `scripts/bench/second-opinion.mjs` measures recall of the items a baseline tool misses, with and without the flag; the result is in `docs/design/benchmark.md`.
- `docs/design/surfaces.md` says which job belongs to the CLI and CI, to a chat thread and to the platform, what each leaves out, and the rule for new features.
- `0 config audit-export` writes the audit log as NDJSON (default), CEF or RFC 5424 syslog lines, oldest first, with `--since`, `--until` (a duration such as `24h` or a date), `--type` (an action or prefix), `--limit`, `-o <file>` (mode 0600) and `--follow`. Each event has a stable `eventId` and an ISO timestamp, and text and detail go through the log's redaction again on export. In server mode, setting `ZERO_AUDIT_SINK_URL` to an `https://` collector or a `syslog+tls://host:port` address pushes new events in batches, with retries and backoff. It never blocks the action it records, counts dropped events in a status line, refuses UDP and plain http or TCP except to this machine, and is off by default. `ZERO_ENTERPRISE` leaves it on because you name the destination. See [Send the audit log to a SIEM](/server-mode/#send-the-audit-log-to-a-siem). Checked with a local syslog-over-TCP listener, a local TLS listener with a self-signed certificate, and a server run; not checked against a commercial collector or the compiled binary.
- Sentinels can start on a published GitHub release or pushed tag (`release`) and on a finished check run or suite (`check-completed`). Both poll through `gh` and accept signed webhook deliveries in server mode. The run receives a short, neutralised summary of the event. See the Sentinels page (#430).
- A Sentinel can post its result back as a commit status or an in-place pull request comment. It is off by default and set per trigger with `report`. Text is neutralised and size-capped, and evidence is never posted (#430).
- `0 sentinels sync` accepts the `release` and `check-completed` triggers and the `report` setting (#430).
- Accepted risks have a reason, an expiry and an optional approver label: `0 findings update <id> --status accepted --reason <text> --expires <date|90d> --approver <name>`. An expired acceptance reopens the finding in lists, exports and the next scan. `0 findings list` shows `accepted until <date>`, and `--expiring <days>` lists acceptances that end soon. JSON, Markdown, SARIF (`suppressions`) and `0 findings evidence` carry the reason, expiry and approver, and each change is written to the audit log. The approver is a label you type, not a verified identity. `findings accept` now needs a reason and an expiry too.
- `0 findings export-fixes` writes `fix-outcomes.md` and `fix-outcomes.json` for the fixes `0 findings burndown` proposed: pull requests, checks, cost and summary counts. With `--check-merged` it asks GitHub whether each pull request was merged, closed or edited and gives an acceptance rate. Evidence is never included.
- Fix pull requests follow your conventions. A `pullRequest` object in your own fix policy file sets `titleTemplate`, `commitMessageTemplate`, `branchPrefix`, `labels`, `draft` (`always`, `on-failure`, `never`), `bodyFooter` and `reviewers`. Templates use only `{id}`, `{title}`, `{severity}`, `{category}` and `{path}`. A policy file inside the repository cannot set them. `0 findings burndown` accepts `--policy <file>`.
- Extensions can declare an OS sandbox for their scripts and MCP servers: `"sandbox": { "network", "process", "readPaths", "writePaths" }` in the manifest. The block is part of the install approval, so a revision that widens it asks again. A sandboxed process has no network, cannot read your home folder, `~/.0`, `~/.ssh`, other repositories or the scanned folder, starts only allowlisted interpreters and writes only to a scratch folder, unless the block declares more. macOS uses `sandbox-exec` (Seatbelt, which Apple has deprecated) and Linux uses `bwrap`; Windows has no backend. `ZERO_SANDBOX=auto|require|off` chooses when it applies: `auto` (default) sandboxes only extensions that declare a block and says so when no sandbox is available, `require` sandboxes every extension and refuses to run without one, `off` keeps the old behaviour. Each script run shows whether a sandbox was applied. A server in `ZERO_MCP` can opt in with `"sandbox": true`. `0 doctor` reports `sandbox-exec`, `bwrap` and Docker. Checked on macOS with real runs and on Linux inside a privileged container; other Linux setups and Windows are untested. Existing extensions and the built-in GitHub connector run no scripts or servers of their own and behave as before.
- `0 sbom generate --resolve` (Maven and Gradle) runs your own `mvn dependency:tree` or `gradle dependencies --configuration runtimeClasspath` and adds the transitive packages and graph to the SBOM. Resolved components carry `0:resolved=true` and replace declared versions. It runs the project's build scripts and uses the network, so it needs a yes at a terminal or `--allow-build-tools`, and `ZERO_ENTERPRISE` refuses it. `--resolve-offline` runs the tool offline.
- `0 findings fix --sandbox docker --sandbox-image <image>` runs the `--test` checks in a container with no network, resource limits, a copy of the work tree and none of your environment variables. The pull request says "Verified in a sandbox" only when every check passed there. `--sandbox-network` allows downloads; `ZERO_SANDBOX_DIR` names the folder shared with the Docker VM. Without `--sandbox`, checks run on your machine as before.
- The `fix-finding` skill covers Maven (pom version, property, `dependencyManagement`) and Gradle (version catalog, build script, constraints, lockfile) dependency bumps.
- `0 findings metrics [--since <when>] [--command scan|fix|verify] [--format json|text]` summarises runs from `~/.0/metrics.ndjson`: cost, time, findings attempted and proposed, fixes whose checks passed, cost per proposed fix. `0 scan`, `0 findings fix` and `0 findings verify` each append one line of counts, cost and finding ids (no finding text or paths; owner-only file, rotated at 1 MB). Tokens are recorded for fix and verify runs, not scans. CI results are recorded as unknown.
- A `workflows` key in the operator settings file sets a default `budget` and `model` for `scan`, `fix` and `verify`. A flag on the command wins, and a project settings file cannot set it.
- `scripts/bench/fix-score.mjs` scores `0 findings fix` on ten small planted-vulnerability projects: did it commit, do the project's tests pass, and does a hidden exploit check still succeed. `scripts/bench/triage-score.mjs` reports precision, recall and the real bugs that `0 findings verify` called false-positive. The first measured tables are in `docs/design/benchmark.md`.

### Changed

- `0 findings accept` (and `0 findings update --status accepted`) now needs a reason and an expiry. Calls without them fail instead of accepting the risk with no end date.
- Extension script commands are checked strictly before they run with approved secrets: a `$` outside single quotes, backticks, `;`, `&`, `|`, redirection, parentheses, `#`, line breaks and `\` line continuations are refused, as is any interpreter flag before the script (such as `bash -c` or `node -e`). An interpreter must be a bare known name or sit directly in a system folder, and its type must match the script's extension. Commands that relied on `$` expansion now fail with a clear reason instead of running.

### Fixed

- A Gradle version catalog (`libs.versions.toml`) with a `__proto__`, `constructor` or `prototype` table header or key can no longer change `Object.prototype` while the SBOM is read. Those keys are skipped and catalog tables are built without a prototype; aliases such as `my.lib = { ... }` still resolve as before. Thanks to Himanshu Patro for reporting this in #535.
- The Sentinel runner's `gh` calls now refuse to run under `ZERO_ENTERPRISE`, like every other GitHub call.
- Comments to GitHub no longer turn `#123` in finding titles into issue links.
- The pre-pass scanners no longer read configuration or ignore files from the scanned folder, so a change under review cannot hide findings with them. This covers `.foxguard.yml`, `.semgrepignore`, `.gitleaks.toml`, `.gitleaksignore`, `.trivyignore` and `osv-scanner.toml`. Inline suppressions such as `gitleaks:allow`, `nosemgrep` and `trivy:ignore` still apply. Checkov has no option to ignore its `.checkov.yaml`, so it is skipped when the folder has one. `--repo-ignores` restores the old behavior and prints a warning.
- `--engine-port` rejects values such as `8080abc`, which used to be accepted as 8080.
- The saved conversation list keeps the newest conversations when the file cap applies, instead of dropping recent ones with later file names.
- `--finding` accepts the short id that `0 findings list` shows for an imported finding.
- Legacy redirect paths such as `/workers/<id>` are titled as the app and not "Page not found" while they redirect.
- A `NaN` concurrency limit no longer makes the concurrency helper return an array of empty slots.
- SBOM generation reads lockfiles and Gradle scripts with Windows (CRLF) line endings.
- The installer treats a `gh` without the `attestation` command as missing, says so, and shows `gh`'s own error. It then installs on the checksum check alone, like the no-`gh` case; `INSTALL_ATTESTATION=require` still refuses.

## [0.42.0] - 2026-11-22

### Added

- `0 scan --allow-partial` exits by the findings alone (0, or 1 with `--fail-on`) when a scan stops before it reviews everything; the default stays exit 3, which means "not finished", not "failed". The JSON `status` is `partial` and `coverage` stays in the report. A scan that ends partial now prints what stopped it, how much is left and the exact `Continue with: 0 scan <folder> --resume <id>` command, on stderr, in the Markdown report and as `coverage.resume` and `coverage.stoppedBy` in JSON. `0 scan --plan [folder]` lists the entry points by kind, the batches, whether `--batches auto` would batch the folder and a rough cost range, without calling a model or writing to the findings database; `--format json` is supported. The cost range scales one measurement (about $0.035 per batch on a 40-file fixture); cost for large repositories is not measured and varies 2 to 3 times. The GitHub Action already treats exit 3 as a warning and does not fail the job; the docs now say so.
- `0 findings verify [finding...]` (experimental) re-checks findings with a fresh thread each, or a few findings of one file with `--batch`. The thread gets only the finding's title, location, category, description and claimed impact, follows the new `verify-finding` skill (read the code, trace the input from an entry point to the sink, look for a real control, build a concrete attack or say it cannot) and answers true-positive, false-positive, fixed, uncertain or duplicate with `path:line` reasoning. The verdict is stored next to the finding by finding id and shows in `0 findings list` and `0 findings show`; the finding's severity and status are not changed, and the thread's severity is kept apart as an advisory. `--apply` suppresses a finding only for a false-positive verdict that cites a control at `path:line`. It selects by id or by `--severity`, `--category` and `--tool`, takes `--budget` with a `--per-finding` cap and `--concurrency` up to 3, skips findings that already have a verdict (`--force` checks again) and stops after consecutive threads that return no verdict.
- `0 sbom licenses [sbom-file-or-folder]` checks the licenses in a CycloneDX SBOM, or in a folder's lockfiles, against a policy: `--preset permissive|no-copyleft`, `--allow`, `--deny`, or `--policy` (JSON or YAML with allow, deny, `allowByPackage` exceptions that need a reason, and `unknown: warn|fail|allow`). SPDX expressions are evaluated (OR is a choice, AND needs both sides, `WITH` exceptions, `+` and `-or-later`); free-text license names, ids not on the SPDX list and components with no license are unknown and never guessed. Output is a table by verdict, `--format json` or `--format sarif` (rule `license/<spdx-id>`, located at the lockfile, importable with `0 findings import`); exit 1 on a violation, 2 on a usage error. Only npm and Composer lockfiles state licenses: on this repository 1088 of 1107 components were unknown, and the opt-in `--resolve` (deps.dev; sends package names and versions) cut that to 11 in 32 seconds. Not legal advice.
- `0 scan --scanner` also runs `gitleaks`, `trivy` and `osv-scanner` in the pre-pass, alone or together (`--scanner gitleaks,trivy`). Each runs without a shell and with a time limit, reads SARIF, has a `ZERO_<NAME>_PATH` override and prints an install hint when missing. gitleaks runs with `--redact`, and secret leads never carry a snippet or matched value into the prompt. FoxGuard stays the default. `0 sbom generate --generator syft|trivy --image <reference-or-archive>` describes a container image; check it with `0 sbom check`. 0 relies on syft or trivy for the image and does no layer analysis of its own.
- `0 sbom check` shows the lowest fixed version for each advisory (or `No fixed version known.`) and a severity from the database label or a CVSS 3 score, and labels OSV `MAL-` records as critical malicious packages. `--format sarif` and `-o` write results that `0 findings import` accepts, located at the lockfile the SBOM names; `0 sbom generate` now records each component's lockfile in a `0:source` property. `--outdated` adds informational newer-version notes from deps.dev (up to 200 components, never a vulnerability, never an exit code). Checked live against OSV and deps.dev with an old lodash and the malicious crate in `MAL-2022-1`.
- The `dependency-reachability` skill (experimental) estimates, for each advisory, whether the application imports and calls the vulnerable package: reachable, not-reached or cannot-tell, with `path:line` evidence. It is a model's reading of the code, not a proof. `fix-finding` now has a section for dependency findings: bump to the lowest fixed version, refresh the lockfile only with the project's own package manager, keep the change to manifest and lockfile. On a planted Node app (an old lodash with one vulnerable function called and one old package imported but never used), the second of two runs gave six correct verdicts out of seven advisories and one cautious cannot-tell; the first run recorded five of the seven. One fixture is not a measure of accuracy. `0 findings fix --no-pr` on an imported lodash 4.17.15 finding committed a bump to 4.17.21 in `package.json` and `package-lock.json` (npm wrote the lockfile; the project's tests passed).
- `0 scan --scanner checkov` runs Checkov in the pre-pass for Terraform, CloudFormation, Kubernetes, Dockerfiles and GitHub Actions (`ZERO_CHECKOV_PATH` names the binary), and the experimental `iac-review` skill (`--skill iac-review`) reviews infrastructure code across resources: IAM escalation, networks exposed through routes and referenced groups, secrets in variables, unpinned images and actions, workflows that run untrusted pull request code, and Kubernetes pod privilege. The planted-bug benchmark gains an `iac-app` fixture and `checkov` configurations.
- `0 scan --rules <file-or-folder>` (repeatable) passes your own Semgrep or OpenGrep rules to the pre-pass, one `--config` per path, without a shell. It needs `--scanner semgrep` or `opengrep` and replaces the scanner's default pack; FoxGuard has its own format and is not given them. Paths must exist; a rule file the scanner rejects fails the scan with the scanner's message. Rules are never read from the scanned folder unless named. Findings at a custom rule's rule id or lines carry `ruleSource: "custom"` in JSON and in the SARIF properties, and the description names the rule. Checked end to end with Semgrep 1.176; OpenGrep is covered only by a stand-in binary.
- `0 scan` reviews a large folder in batches and says how much it reviewed. A folder with more than 8 entry points (or 150 source files) is listed without a model (routes, handlers, webhooks, queue and cron consumers, program mains, deserialization, upload and command points; files nothing matches are grouped by folder), then reviewed by one thread per batch with a share of the remaining budget. A coverage ledger in the findings database records each unit as pending, reviewed or skipped with a reason. The report states it, for example `reviewed 41 of 57 entry points; 16 not reached (budget)`, with a `coverage` object in JSON and in the SARIF run properties, and the exit code is 3 while anything is not reached. `--resume <scan|latest>` continues the pending units (it refuses when the git HEAD changed, unless `--force`), `--coverage` prints the ledger, and `--batches off|auto|on`, `--batch-size` and `--concurrency` tune it. Small folders keep the single thread. See [Large repositories](/findings/#large-repositories).
- `0 findings import --github owner/repo` imports GitHub code scanning, Dependabot and secret scanning alerts as findings (`--state`, `--types`, `--ref`). It reads them with your own `gh auth login` session through `gh api`, not the 0 GitHub connector. Partial fetches are reported as warnings and marked incomplete in the import (a failed fetch exits 1), a changed alert imports again as updated, secret alerts get their file and line without the secret value ever being read, and alert text is stripped of control characters and bounded.

- `0 findings fix --policy <file>` gives the fix thread a policy of approved libraries, forbidden patterns and rules (JSON or YAML); without the flag it reads `~/.0/fix-policy.json|yaml|yml`. A policy file inside the repository being fixed is ignored unless you pass `--repo-policy`, which warns that the content is untrusted. The policy is escaped and size-bounded in the prompt, marked as lower-priority guidance, and the never-commit, never-push, never-merge rules come after it.
- A self-hosting guide for Azure and AWS (persistent data disk, cloud secret stores, TLS ingress, offsite backups, a restore procedure that checks the database before starting, upgrades and rollbacks). `deploy/compose/docker-compose.data-disk.yml` keeps the data on a host directory such as a mounted cloud disk instead of the `zero-data` volume. The Dockerfiles moved from `scripts/docker/` to `deploy/docker/`. The AWS and Azure steps are marked untested in the guide.
- Threat models and policy checks. `0 threat-model [folder]` drafts `.0/threat-model.md` (assets, actors, trust boundaries, entry points, authorization and business rules, data flows, open questions; unknowns marked `unknown: confirm with the team`), keeps sections marked `<!-- human -->` when it updates the file, and with `--pr` opens a pull request from the branch `0/threat-model`. `0 scan --context <file>` gives a scan such a file as delimited, size-bounded, lower-priority background that cannot steer tool use; nothing is read from the scanned repository by default, `--repo-context` opts in with a warning, and in CI the file should come from the base branch. `0 scan --policy <file-or-folder>` checks the code against Markdown policies with the new `policy-check` skill (pass, fail or not-applicable per policy with `path:line` evidence, one `policy-violation` finding per failure), and `--org-policy <folder>` is evaluated first and wins. Policy findings say "What the violation exposes", not what an attacker can do. On a planted 120-line Express fixture (a missing admin check, a missing tenant check, customer emails sent to an analytics SDK) a plain scan found 2 of 3 in each of 3 runs, the same with a drafted threat model, and 3 of 3 with a three-line rules file written by a person (2 runs); the policy check marked the planted violation FAIL in both runs. See [Threat model and policy checks](/threat-model-and-policy/).
- `0 sbom generate` now writes hashes (npm, pnpm, yarn, Cargo, Composer, Bundler checksums), the dependency graph (npm, pnpm, yarn, Cargo, poetry, Bundler, Composer) and licenses (npm, Composer) into the CycloneDX SBOM when the lockfile states them. `--format spdx` writes SPDX 2.3 JSON, and `--generator syft|cdxgen|trivy` runs that installed tool for what lockfiles do not cover (exit 2 with install instructions if it is missing).
- `0 findings evidence <folder>` writes one folder of security evidence: findings with triage state and timestamps (JSON and Markdown), SARIF, a CycloneDX SBOM from `--repo`, the fix branches that exist there, an optional OSV advisory check (`--check-advisories`, the only network use) and a README with a manifest of the `0` version, date, commit and file hashes that says what each file does not show. Evidence and proof-of-concept bodies are left out unless `--include-evidence`. `0 findings report-draft <finding> --stage early-warning|notification|final` drafts a report about an actively exploited vulnerability from the finding and the facts you supply, with every other field left as a visible blank; a person reviews and submits it. Neither claims compliance.

- `0 sbom scan-models <file-or-folder>` scans pickle-based model files (`.pkl`, `.pt`, `.pth`, `.ckpt`, `.bin`, `.joblib`, PyTorch zips, numpy `.npy`/`.npz`) for imports that can run code when loaded, without Python and without loading anything. It lists each file with its format, a verdict and the dangerous or unrecognised imports, writes SARIF with `--format sarif`, and exits 1 when a file is dangerous. `0 sbom generate --ai` now flags model files the scan finds dangerous.
- `0 findings import <file|->` brings another scanner's SARIF 2.1.0 results in as findings (FoxGuard, CodeQL, Semgrep and others). Each finding keeps the scanner's name, rule, severity, CWE and file and line, shows the scanner as a chip in the Findings list, and is marked as imported and unverified. Importing the same file again changes nothing. Absolute paths become repo-relative under `--root` (default: the current directory); paths outside it are dropped.

- `0 findings fix <finding>` fixes one finding in an isolated git work tree: a thread that follows the new `fix-finding` skill makes the smallest change, the command runs your `--test` checks, commits on a `0/fix-<id>` branch and opens a pull request (a draft when a check fails). Running it again updates the same pull request. It never pushes to the base branch and never merges. `--no-pr` stops after the commit.
- `0 findings burndown` works through open findings in batches: it selects them by severity, category, tool, scan or fingerprint, runs each through the `0 findings fix` flow (own work tree, `0/fix-<id>` branch, one pull request, a draft when a check fails) with `--concurrency` up to 4, a `--budget` split into `--per-fix` caps and a stop on consecutive failures or failure share, and prints a report (`--format json`). It remembers each outcome in `~/.0/burndown.json`, so a second run skips findings that already have a pull request and continues with the rest, and `--history` lists a metrics row per run. Nothing is pushed to the base branch or merged.
- Scans and fixes started with `--db-path` now start their console on that database when none is running.

- With `--comment` on, a Sentinel's pull request review also posts inline suggestion blocks on changed lines that a finding has a replacement for (at most 10 per run, none on forks); a comment is removed when a later push no longer has its finding.

- Sentinels can be defined as YAML files in a git repository: `0 sentinels sync <folder>` shows what would change and `--apply` writes it (new Sentinels paused, new triggers disabled, a changed model or skill list sent back to review, nothing deleted; `--check` for CI), and `0 sentinels export <id>` writes an existing Sentinel as a file.
- The pull request poll reads up to 1,000 open pull requests instead of 50.

- `0 scan` runs a fast pattern scanner first when FoxGuard is installed (`--prepass auto`, the default; `--prepass off` skips it) and hands its hits to the scan thread as leads to check. The thread records only the leads that are real, says which it rejected, and still reviews the entry points itself, so bugs a pattern scanner cannot see are not lost.

- `0 scan --diff <ref>` reviews only the files that differ from a git ref (for example `origin/main`) and the code they connect to, and only the pattern-scanner leads inside those files. For a pull request check this costs a fraction of a full scan. When nothing differs it starts no thread and writes a valid empty report, so a pipeline that reads the file keeps working.

- `0 findings issues --repo <owner/name>` mirrors findings into GitHub Issues, one issue per finding, found again on later runs through a hidden marker so it never duplicates. It creates issues for open findings at or above `--min-severity` (default `medium`), updates them when the finding changed, closes them with a comment when the finding is suppressed, accepted or fixed, and reopens them if it returns. `--dry-run` prints the plan; `--max` and `--delay` respect rate limits. Issue text carries only share-safe fields (never evidence or proof-of-concept bodies) and is neutralised against mentions, references and markup.
- `0 findings upload <sarif>` uploads a SARIF file (for example from `0 scan --format sarif -o scan.sarif`) to GitHub code scanning, so findings appear in the repository's Security tab and as pull request annotations. It takes the repository, commit and ref from the clone (or `GITHUB_SHA` and `GITHUB_REF` in Actions), compresses the file, waits for GitHub to process it and reports why it refused it. Uploading again for a later commit updates the alerts. Needs `gh` signed in with permission to write security events.

- A GitHub Action (`uses: 0sec-labs/0security@v<version>`) that scans a pull request and uploads the findings to GitHub code scanning: it installs the release you pin (checksum-verified), runs `0 scan --diff` against the base branch, uploads the SARIF with `0 findings upload`, and fails the job at `fail-on`. See [Pull request checks](https://docs.0.security/ci/). It needs a release that contains `action.yml`, so it works from the next tag.

- A scan now says what each finding means: "what an attacker can do", who can do it (no login, a logged-in user, a local user) and what they get (run code, read data, change data, take down the service). The scan skill asks for it on every finding, and it appears in Markdown and HTML reports, in the SARIF message GitHub shows on an alert, and in the JSON. It states only what the code shows; business impact stays "not assessed" when the code does not say what the service does.
- Imported findings can be addressed by the short id that `0 findings list` shows (their ids all started with the same 70 characters, so a prefix never matched one); a unique prefix, shown part or end of the id all work.

- `0 sbom generate [folder]` writes a CycloneDX 1.5 SBOM, validated against the official schema in the tests, from the lockfiles in a folder (npm, pnpm, yarn, Cargo, Go, Poetry, Pipenv, pinned requirements, Bundler, Composer, NuGet, Gradle, Dart and Mix); MCP servers from `--ai` are listed under CycloneDX `services`, as the schema requires, reading them as text and never installing anything; `0 sbom check <file>` looks every component up in the public OSV database and lists the advisories (exit 1 when there are any). On this repository it listed 1,106 components from four lockfiles in a moment and the check found two real advisories in Rust crates. Maven, Gradle, NuGet and container images are not covered by the built-in generator.

- Two skills for AI applications, `llm-app-review` and `mcp-server-review` (`0 scan --skill llm-app-review`): they map an app's trust boundaries (what reaches the model, what it can do, what happens to its output) and check them against the OWASP LLM risks, or check MCP configuration and tool handlers for poisoning, over-broad access, unpinned launchers and injection.
- Two skills for jobs beyond a source review: `crypto-migration` (`0 scan --skill crypto-migration`) inventories every cryptographic use, separates quantum-vulnerable public-key crypto from weak classical crypto, records a minimal replacement per site without inventing library calls, and ends with a migration plan (interoperability, key and data migration, versioned formats, hybrid mode, tests); `artifact-scan` reviews an unpacked npm package, wheel, jar, image filesystem or firmware folder for install-time scripts, embedded credentials, setuid files, unexpected binaries, endpoints and stale components, never running anything from it. Unpacking recipes and `0 findings fix` follow-up are in the Findings guide. On planted fixtures the crypto skill found 7 of 7 sites against 4 for a general scan, and the artifact skill 3 to 4 of 4 problems against 2.
- `0 sbom generate --ai` also lists the AI in a folder (models, datasets, hosted model ids, MCP servers) as CycloneDX components, found by reading files as text.

- `0 probe <url>` sends ten adversarial messages (instruction override, fake system markup, hidden instructions in a document or base64, a role-play jailbreak, system prompt extraction, credential requests, command execution, markdown and HTML output) to a live model or agent endpoint and reports the ones whose reply shows they worked. Each carries a canary, so a hit is checked on the reply, not judged by another model. Reports in every format, `--save` into the findings store, `--fail-on` for CI. On a real model it got 3 of 10 through a deliberately weak prompt and 0 of 10 through a hardened one.

### Changed

- The FoxGuard companion that `install.sh` and the container image download is now v0.14.2 (checksum-pinned for every platform). It fixes changed-file scans of non-ASCII file names. On a test app and a Java servlet it reports the same findings as v0.14.0.
- Less text in the app: shorter Settings descriptions, no subtitle that repeats a page's name, a one-line Memory notice, and shorter dialogs on Computers.

### Removed

- Business priority: every finding read "Not assessed" because a scan cannot know a business, so the label, its sort order, the rationale line, the SARIF `businessPriority*` properties and the "Edit business impact" form are gone. Findings are ordered by technical severity, then CVSS, and show what an attacker can do instead.
- Memory: the model-written notes shared across threads, with its `memory` tool, the Memory page, `0 memory`, the `/memory` routes and the hidden `0 findings triage` commands that wrote to it. Operator instructions (`~/.0/AGENTS.md` and the per-workspace file) are the one place you write context for every thread, a Sentinel keeps its own `NOTES.md`, and why a finding is a false positive stays with the finding (`0 findings update --status false-positive --note ...`). Notes already in `~/.0/memory` are left on disk and no longer read.
- About 27,000 lines of engine code that nothing used: ten unfinished engines (mobile, recon, attack, emit, h1, cve, protocol, specdrift, adgraph, xnu-fuzz), old scanners and helpers, the old runners, the attack-template loader, the red-team harness and its `0-llm` bin, the core/full build edition, and the matching package exports (`./identity`, `./adgraph`, `./xnu-fuzz`, `./kernel`, `./templates`, `./redteam`).
- `0 memory proposed list`, `accept` and `reject`, and the `proposed` field of `0 memory list --json` and of the Memory API.

### Fixed

- `0 sbom generate`, `0 sbom licenses` and `0 findings evidence` read `yarn.lock`, `Gemfile.lock`, `build.gradle`/`build.gradle.kts` and hashed `requirements.txt` files with Windows (CRLF) line endings, as Git for Windows checks them out by default. Before, such a file gave no components and no warning, so `0 sbom check` had nothing to look up for it.
- Pending crash reports, feedback, scanner binaries and the 0verse runtime config now live under the same state folder as everything else, so they follow `HOME` on Windows too.
- A Lima worker's private ssh config is now kept in the 0 state folder with owner-only permissions, can no longer be pre-created or swapped by another user, and is removed when the worker's tunnel is stopped or already gone.
- `0 findings issues`, `0 fix` and `0 findings burndown`, found by an end-to-end run: issue titles are plain text (no backslash escapes), id hints resolve for imported findings, a closed issue's status table says closed, the pull request body shows the real Checks table before the model's labelled summary and escapes table cells and command text, `0 findings update --status false-positive` without `--reason` says that `--reason` is required, and burndown fixes findings reported twice at one place and category once.
- An MCP server that lists the same tool name twice is refused with a clear reason ("duplicate tool names; refused") and shown as needing approval, instead of failing with a generic listing error. Duplicate names cannot be used to slip past tool pinning.
- `0 computers add --target-git` accepts only `https://` URLs (no spaces or quotes); the option help and docs now say so.
- `0 findings fix` no longer fails its commit on a machine with no git identity (a fresh install, a GitHub Actions runner); it uses a neutral `0 <noreply@0.security>` author unless git has one.
- `0 scan` with the released binary could not start its own console on a machine where none was running: it waited 30 seconds and gave up (v0.41.0). The console's output now goes to a file instead of a closed stream, and when it stops the scan says why at once. The release smoke test now runs this case.
- The repository of a Sentinel pull request trigger can no longer be a path such as `../x`; it must be `owner/name`.

- The console that `0 scan` starts for itself takes a free port, so another console on the default port can no longer stop the scan from finding its own.
- The scan skill tells the model not to use the memory tool.

## [0.41.0] - 2026-11-19

This release makes `0 scan` usable in CI and fuller: several passes merged into one report, a SARIF that works in GitHub code scanning, and two more skills.

### Added

- `0 scan --passes <n>` (up to 5) scans the same code several times, three at a time, and merges the findings by place, so the report is the union of what the runs found. `--budget` is the total and is split evenly. Each merged finding carries `foundInPasses` in the JSON and a "Found in k of n scan passes" line in every format, and the JSON has `passes` and every pass's `threadIds`. On NodeGoat three single scans found 8, 11 and 14 issues (18 distinct in all); three passes together reported 16, 8 of them found by every pass, for $0.25.
- Two built-in skills that work from the shell and the `finding` tool alone. `variant-hunting` takes a fix (a commit or diff), names the bug class and the unsafe pattern, searches the whole tree for the same shape and checks every hit. `assumption-mining` lists what each function silently relies on and looks for a caller that does not establish it. On planted examples they found all 3 unfixed variants and both broken assumptions, with no false positive on a guarded decoy.

### Fixed

- A scan's SARIF works in GitHub code scanning. Paths are relative to the repository root instead of `file:///` URLs with the runner's checkout path, the rule is the finding's category instead of `manual`, and the finding key comes from its file and first line instead of the title and the checkout path, which changed on every run. In the JSON report `target` is the folder's name or the git URL, never an absolute path, and `location.path` is relative to the scanned folder.
- A scan of a git URL no longer sends a user name and password in the URL to the thread, the model or the report.
- The scan skill leaves out `node_modules`, `vendor`, build output and generated files.
- `0 scan` keeps going when a few status requests to a busy console fail, as happens with several scans at once or a slow model provider. It gives up after about a minute of failures and names the thread, whose findings are kept (`0 findings export --scan <thread id>`).

## [0.40.1] - 2026-11-19

This patch release fixes the standalone `0` binary, in which every folder looked unreadable.

### Fixed

- In the standalone `0` binary (every release since 0.36.0), a folder could not be read: `threads start --folder`, choosing a folder in the app and `0 scan` failed with "Zero couldn't read that folder". The release smoke test now starts a console from the compiled binary and starts a thread in a folder, so this cannot ship again.

## [0.40.0] - 2026-11-19

This release brings `0 scan` back as a thread: a scan is a thread that follows the `scan` skill, so it shows up in `0 threads` and in the app, and its findings are exported as json, md, sarif, html or pdf. It also cleans up the CLI and the Findings, Extensions and Computers pages.

### Added

- `0 scan <folder or git URL>` scans a code base for security bugs and prints the findings as a report. A scan is a thread that follows the built-in `scan` skill, so it shows up in `0 threads` and in the app. `--budget` (default $5) stops it and keeps the partial findings, `--format` is `json`, `md`, `sarif`, `html` or `pdf`, `-o` writes a file, `--fail-on <severity>` sets the exit code for CI, `--timeout` cancels it and still prints what was found, and `--model` picks the model (default `gpt-6-luna`). With no console running it starts one for the scan; it also works with `--engine-url` and `--computer`. The JSON report is versioned (`schemaVersion: 1`). Exit codes: 0 done, 1 a finding at or above `--fail-on` or the scan failed, 2 usage error, 3 stopped at the budget or time limit. Package and image targets are not supported. In chat, `/scan <folder>` runs the same scan in the current thread. If the scan changes a file in a git target, it is reported as failed and names the files.

### Fixed

- In a scan, one flaw is one finding: findings of one scan that cite the same lines of a file are merged, and a scan's findings are no longer merged into another scan's, so a repeat scan or a scan of another project can no longer lose a finding from its own report.
- A finding with a category outside the known list is stored as `other` (the model's label is kept in the description) instead of making the whole report unreadable, and a report skips a stored finding it cannot read and says so.
- The Markdown report no longer prints a Depth row or an Attacks line of 0.
- Sub-agents, Sentinel runs and every thread now get the same tools with a shell; one bad skill file no longer breaks `load_skill`; helpers can work in one folder together; a Sentinel run now tells its thread the charter.

### Changed

- Extensions and Computers are plain rows like Skills: one Add menu, Connect GitHub in a small dialog, details in a side sheet.
- Findings is a full-width page with tabs, filters and status groups; a finding opens on its own page with previous/next.
- `0 -p` prints only the answer on stdout; the tool trace and token count go to stderr on a terminal. `--folder` sets the folder, `-c` and `-r` work after `-p` too, and a failed turn exits 1.
- `threads list` and `threads show` print text by default (`--format json` for JSON); `threads show <id>` is listed, and `show`, `send` and `continue` take `--wait`, which prints only the reply.
- Every command that had `--json` also takes `--format text|json`, and the reverse. Usage errors exit 2 and name the command to run; a command with no subcommand prints its help.
- `sentinels set <id> --trigger add` takes `--frequency`, `--every`, `--at`, `--weekday`, `--cron` and `--timezone`, and starts the Sentinel's only automation by default. `--mission` is now `--purpose`.
- `findings list --format json` with no findings prints an empty report instead of failing. `config doctor --json` exists, and doctor says when no model is connected.

## [0.39.0] - 2026-11-18

This release is a large simplification: Agents become Sentinels, the model gets eight tools, and the scan engines, scope and budgets are gone.

### Added

- `0 computers remove <id>` takes a remote computer out of the list from the terminal. Files on the computer stay.

### Changed

- Agents are now Sentinels: `0 sentinels` and `/sentinels`. A Sentinel is one thread that keeps going, with its own prompt, triggers and memory file. Its page has a side pane for status, triggers, instructions and memory, and a small Profile dialog.
- Creating a Sentinel is one small dialog. Six starting points remain: PR security reviewer, dependency watcher, secrets hunter, fix engineer, incident triage and release gate.
- The model has eight tools: a shell, file edit, findings, skills, memory, web search and sub-agents. A turn ends when the model replies without a tool call.
- Your message appears the moment you send it, including follow-ups and queued messages.
- The default accent is neutral again; blue is an option in Appearance.
- The CLI is `findings`, `threads`, `sentinels`, `skills`, `memory`, `models`, `computers` and `config`, plus `0 -p`, `0 -c` and `0 --resume`.

### Removed

- The scan pipelines and `0 scan`, the kernel, triage, disclosure, research, review and replay engines, benchmarks and the GitHub Action.
- The workflow graph and steps, learning, scope, daily budgets, todos and plan, the MCP server mode, and the legacy command names.

### Fixed

- Untrusted automated and peer turns can no longer write live notes to Memory. (@Adityakk9031)
- A verifier canary can no longer be planted through a symlink out of the snapshot. (@Adityakk9031)
- A Sentinel's tripped circuit breaker keeps its state across late turn results. (@hopstreax)
- MCP tool revalidation no longer races on repeated tool-list changes. (@hopstreax)
- Memory notes no longer duplicate after an edit. (@hopstreax)

## [0.38.0] - 2026-11-16

This release makes Memory one thing, puts Settings > Appearance on one page, replaces the backgrounds with six new scenes and puts every page on one width.

### Added

- Memory is one set of plain notes, per folder or global, that threads read at the start of each turn. There is one Memory page and one `0 memory` command: `list`, `add`, `remove`, `clear`, `export`, `import` and `proposed`.
- A thread that has read untrusted content can only propose notes. They wait in a Proposed inbox for you to accept, and are not used until you do.
- Secrets and hidden characters are never saved as notes. 0 saves at most 5 notes per thread and 20 per day.
- Worktrees and clones of one repository share notes.
- `0 memory export --to AGENTS.md` writes the notes you wrote or accepted as a file you can review and commit.

### Changed

- Settings > Appearance is one page. Mode, Theme, Accent, Background, Text and layout, and Motion each show what they do.
- Theme cards are small copies of the app in that theme, and each Background tile is a real frame of that background.
- Theme and mode live in one place. The profile menu has one Appearance item and the command palette has fewer entries.
- Six new backgrounds replace the old eight: Dither (flow) (still the default), Contours, Glyph contours, Fish school, Plankton and Ink. A saved choice of a removed background falls back to Dither.
- All pages share one width. Agents, Skills, Memory, Computers, Extensions and the rest line up, and Settings sections are narrower.
- `0 findings update --status false-positive` remembers why as an `avoid` note, and only `avoid` notes you wrote or accepted reach the scan verifier.
- `ZERO_DISABLE_HUNT_MEMORY` still turns Memory off, next to the new `ZERO_DISABLE_MEMORY`.
- The first time Memory opens, the older stores are imported into notes once. Nothing is deleted, and the report is in `~/.0/memory/import-report.json`.
- Memory is not available inside an isolated workbench for now.

### Removed

- The older memory stores: hunt memory, craft memory, triage memories as a separate store, and lesson capture with the lesson pages. They are imported once into Memory and left untouched on disk.
- The `remember_codebase` tool and the `CYBERGYM_MEMORY_DB` option.
- The two learning-comparison bench scripts, which measured the old hunt memory.

### Fixed

- The new-thread skeleton race that made CI flaky is now a deterministic test.
- The What's new dialog no longer shows an old screenshot.
- Refusing an approval run by a thread says "This command was run by a thread, not by you. Run it yourself in a terminal to approve." instead of naming an internal variable.
- A command run from another folder than the console says "This console is for <folder>. Run the command there, or add --db-path <path>."
- The Extensions page scope row says On with no switch only when a scope is defined.
- The docs pin the current release, and `node scripts/bump-docs-pins.mjs --check` fails when a pin lags.
- `0 usage --by` takes `model` or `thread`, and leftover mentions of plugins and Sentinels in command help were reworded.
- A command that needs your approval now names the command ("Run touch approved.txt") instead of "Confirm tool action", and the closed line keeps it, so you can tell which action you allowed or declined.
- Messages queued before you pressed Stop now say they are paused and offer Send now, instead of "sends after the current response" while nothing is running.
- Links in replies are underlined so they can be told from plain text, narrow table headers no longer break mid-word, and unchecked task-list items no longer look like dark filled squares.
- A thread no longer says its model "is no longer available" when the provider's model list could not be loaded for a moment, and a chat cost under half a cent reads "<$0.01" instead of "$0.00".

## [0.37.0] - 2026-11-16

This release adds a verifier gate so a fix is only called Verified when the harness checked it, brings back the Findings board and the Agents list, and simplifies the sidebar, the Skills page, the docs and CI.

### Added

- A skill can declare a check that the harness runs in a container before anything is called Verified. The Agent does not run it. The check uses a pinned image with the network off after setup, a timeout, and success as exit 0, a pattern or no worse than before.
- Fixes and threads now end with "Verified by ..." when the check passed or "Not verified: ..." with the reason when it did not.
- A built-in `workflow-hardening` skill checks GitHub workflows with zizmor and actionlint. Run it with `0 threads start --skill workflow-hardening`.
- `0 scan fix --verify-image <image@sha256:...>` runs `--test-command` in a container with the network off. Without it the command runs on this machine and is never labelled Verified.
- The second-Agent check is now called Corroborated. Verified is kept for checks the harness ran itself.
- The Findings board is back, with a List | Board toggle and drag and drop between columns.

### Changed

- The sidebar has an Agents | Threads toggle with Agent and thread rows, a shared header with Sort by and Density, and the Agents list is back on the left.
- The Skills page is a flat two-column list with a tile for each skill and search at the top right.
- Extensions connect 0 to your tools and services: GitHub, MCP servers and rules like scope. The pages and help text now say so.
- Scope shows On, with no switch, while a scope is set. GitHub shows Built in.
- Automations are created and edited inside Agents. `/automations` and its old addresses open Agents.
- `0 skills add` flags work before or after the source, and `--yes` installs without a terminal (CI, scripts). A command run by a thread still refuses.
- The docs went from 49 pages to 12.
- CI went from 14 workflows to 5, with one shared build and a release that waits for a green Main on the tag's commit.
- Skills now live at `/skills`; `/plugins/skills` redirects there.

### Removed

- The Reports, Scans and Engagements pages. Findings and Threads carry the same findings, evidence and exports, and the old addresses open Findings. The scan, report and engagement APIs are unchanged.
- The Automations page. Automations live inside Agents.
- Unused web code: dead API client functions, imports and components. A few old scripts and checks are gone too.

### Fixed

- Opening a page while the server is down shows "Couldn't load this page. It will retry when the connection returns." instead of a raw error.
- A new thread gets its title after the first answer. It stayed "New thread" before.
- A pull request or scheduled Agent run that fails now says why on the activation, for example an invalid API key.
- Server mode with an explicit port stops with a clear error when the port is busy, instead of silently listening on a random one.
- An extension's own MCP server now starts. It was refused because it runs in the extension's folder.
- A changed or new MCP tool list is no longer approved automatically when commands run without asking.
- A thread can no longer install or approve an extension by clearing the agent-session variable or wrapping the command in `env`, `sudo` or `node <script>`.
- A thread can run or read a file inside an installed extension, so connector scripts get their approved token. State files under `~/.0/extensions` are still protected.
- Messages that named a command that does not exist now point at `0 --headless`, and a console that belongs to another folder says which folder.
- `0 findings list --all` and `--format sarif|json|md` work as documented. Without IDs the export covers every finding and honours `--severity`, `--category`, `--status` and `--triage`.
- `0 findings list` and `0 agents set --state` reject an unknown value and list the valid ones.
- `0 threads list --format text` is a table. Agent and scan threads are titled `Agent: ...` and `Scan: ...`, not Sentinel or Workflow.
- `0 ... | head` ends quietly instead of printing an EPIPE stack trace.
- `0 skills add <path-or-url>@<sha>` shows the install prompt instead of `Cannot read`.
- `0 skills extensions list` shows an extension that no longer matches its pinned commit as `refused`, with the reason.
- `0 memory set --import` on a file that is not a memory archive says so. `0 scan . --module bogus` and a missing folder give a plain message.
- The Extensions page has one Connect button on the GitHub card, squared chips and shorter intro copy.
- The command palette has Diagnostics, Tools, Folder and Fix again, and the slash menu names `/extensions list`.
- The audit log says "Agent create" instead of "Sentinel create", and "Finish setting up" no longer asks for a first thread when you have saved ones.
- A link to a deleted saved thread returns Home with a note instead of a retry loop.

## [0.36.0] - 2026-11-15

This release replaces the old plugin system with extensions. Extensions connect 0 to your tools and services: GitHub, MCP servers and rules like scope. Each is pinned to a commit and never updates on its own, with one decision point before every command.

### Added

- Extensions connect 0 to your tools and services: GitHub, MCP servers and rules like scope. Each is pinned to a commit and never updates on its own, and an extension can come with a skill that explains how to use it. Install one with `0 skills add <repo>@<sha>`. A prompt shows what it can do and, on update, the diff since the last approved version; nothing updates on its own.
- `0 skills extensions list|info|enable|disable|update|remove` manage extensions from the CLI. A folder that no longer matches its pinned commit refuses to load, and scripts get a scrubbed environment with only the names you approved.
- The Extensions page (`/extensions`) lists installed and built-in extensions, what each can do, its source at a commit and an on/off switch. Add shows the install prompt and Update shows the diff. Only team owners in the browser console can install, update, enable or remove, and each is audited.
- MCP servers now live inside extensions and start on demand. A thread's default tool list carries one line per server and no MCP schema; tool schemas load only when the model asks for a server. Add one from the Extensions page (**Add MCP server**) or `0 skills extensions mcp`.
- Skills inside an enabled extension appear on the Skills page, in `list_skills` and in `load_skill`, labelled with the extension's name. Disabled, refused or tampered extensions provide none.
- Connectors are extensions. A connector declares how it connects, what it may read and write, the hosts it may reach and a health check, and the Extensions page shows one Connect card each. GitHub is a built-in connector. See [Connect a service](/connect-a-service/).
- A one-time importer carries earlier skills and custom MCP servers into extensions, reports what it could not migrate and never deletes anything.

### Changed

- Every command now goes through one decision point (`beforeCommand`) covering bash, network targets and the **Ask before running commands** setting. Any deny wins, then any ask, and a scope denial beats a prompt.
- Scope is a built-in extension that is on by default whenever a scope is set (`--scope`, a thread, Agent or automation scope, a pull request checkout). With no scope set everything is allowed. This reverses the 0.30 to 0.33 rule that a scope file alone never activates checks.
- If the scope extension is off or errors while a scope is set, commands are denied instead of allowed. Projects that already enabled scope keep it enabled.
- Every MCP tool is pinned by a hash of its name, description, schema and annotations. If a server changes, adds or removes a tool, the server stays blocked until you approve it again, and `0 skills extensions info <name>` shows Changed, New and Removed.
- MCP tool results are treated as untrusted: they are labelled, fenced and capped at 32 KB. Launchers such as `npx`, `uvx` and `pip` must pin an exact version, and remote hosts that resolve to private, loopback or metadata addresses are refused.
- `0 skills add owner/repo` goes through the extension prompt (pin it with `@<full sha>` to install). Catalog ids and `owner/repo/path` keep the earlier skill flow.

### Removed

- The old plugin system is gone. Installed plugins are kept on disk, imported once as disabled entries marked "could not migrate" and never deleted. Re-express them as scripts run through bash or as MCP servers.
- Executable plugins: the `plugin.js` runtime, loader, wire protocol and the per-tool approvals for them (first shipped in 0.16.3, review UI in 0.34.0).
- `self_extend`, the live harness (agent drivers, plugin views and harness trust) and the `allowModelSelfExtension` setting (0.14.0 to 0.16.3). The model writes a skill or script folder with bash and you install it through the install prompt.
- The plugin registry, the hackstore index, `ZERO_REGISTRY_URL`, plugin submit (0.14.0), and `ZERO_REGISTRY_PUBLIC_KEY_FILE` with Ed25519 registry signatures (0.30.0). Signatures and publisher identity are not offered; the defence is the install prompt, the commit pin, scope and the sandbox.
- The Plugins page, plugin detail page and Explore plugin entries (0.29.0 to 0.32.0), the browser MCP sheets and service plugin adapters (0.29.0), and their `/api/console` routes. `/plugins` redirects to `/extensions`; Elastic, Semgrep, Snyk and Jira connections are reported by the importer and their credentials are untouched.
- The Explore page and its Plugins and Themes tabs. Themes and backgrounds live in Settings > Appearance, and old Explore links open Extensions.
- `0 skills run` and the `0 plugin` commands. `plugin list|search|info|enable|disable|install` and `plugin mcp add|list|remove` stay as hidden aliases that print `moved: use ...`; the rest print `removed: ...`.

### Fixed

- A malformed glob in a command no longer fails the protected-paths check.
- Extension folder checks, update diffs, imports and git fetches are stricter, and built-in enablement has one store that is locked and audited.

### Security

- An agent can no longer approve its own extensions by flag. Approval commands refuse when a thread runs them, and commands from an agent that touch approval, enablement or settings files are denied. These are layers; the sandbox is the boundary (see `docs/design/extension-architecture.md`).
- Every executing tool (monitor, pty_session, python_exec, run_command and file tools) now goes through `beforeCommand`, and extension approvals are sealed.
- A connector's stored token reaches only the scripts and MCP servers of the extension that declared and was approved for it, and is masked in what comes back.
- MCP approval prompts show sanitised plain text with an old versus new description and schema diff. Extension server ids are namespaced (`x-`), and a dead process or hung call blocks the server.

## [0.35.0] - 2026-11-15

This release shrinks the CLI to nine commands, makes `0` open the console, and gives Threads and Agents one mode with shell access and a small core tool list.

### Added

- Choose the animated background behind a new thread in **Settings > Appearance > Background**. Dither stays the default. Nine others are live previews that follow the colour theme and pause when the tab is hidden.
- `0 threads start --cost-ceiling <usd>` stops a thread at a spend limit. `--wait` now prints the reply with its tokens and cost, and `0 threads show <id> --json` shows its usage.
- `0 web --headless` serves the API only, so it starts without built dashboard assets. A missing 0verse environment is skipped with one log line instead of stopping the console.

### Changed

- **The CLI is nine commands:** `scan`, `findings`, `threads`, `agents`, `skills`, `memory`, `models`, `computers` and `config`. Every old command and flag still works for one release and prints one dim `moved: use ...` line to stderr on a terminal (not when piped, in CI or with `--json`); exit codes are unchanged. The old-to-new table is on [CLI changes in 0.35](https://docs.0.security/cli-changes-0-35/).
- Running `0` with no arguments opens the web console. It takes the old `0 web` flags, for example `0 --headless` or `0 --port 8080`. Automations are under `agents --automation`, plugins, MCP servers and connectors are under `skills`, and `0 config doctor` replaces `0 doctor`.
- `scan <target>` is the one scan command. `--module deep|repair|campaign|deps|deps-fix` replaces the old scan subcommands.
- `findings update`, `threads send new`, `agents set`, `models set`, `models connect` and `config get|set` replace the older verbs. `computers add` is now the command name, with `computers deploy` as the alias.
- **There is one mode: Threads and Agents have shell access.** Read-only and Can make changes are gone from Threads, Agents, automations, scans, presets, slash commands, the browser app and the CLI. A run is limited by its scope (hosts and folders), its budget, the optional sandbox (SmolVM or Docker) and the **Ask before running commands** setting, which is unchanged and off by default.
- Saved Threads and Agents from older versions still load and are not rewritten. An Agent that was read-only is marked as needing review once because its authority widened. `--access`, `--mode`, `--autonomy` and `--tool-access` are accepted and ignored for one release.
- Pull request Agents run scoped to the repository's checked-out folder and still skip fork pull requests and drafts by default. The shell gets an allowlisted environment, so other provider keys and tokens are stripped unless you set `ZERO_BASH_ENV_ALLOW`.
- Threads and Agents now give the model 11 core tools instead of 17 plus a catalog of about 40 more. Specialist tools such as browser, HTTP probes, cloud, proxy and delegation load only when a skill that needs them is loaded. Set `ZERO_TOOLSET=full` for the previous list; scans keep the full list.
- `load_skill` with no skill ID lists the available skills. Old tool names keep working for saved threads.
- `0 --version` and `0 --help` start in about 0.15 s instead of 0.72 s because command modules load only when their command runs. They no longer run the startup update check or print the telemetry notice.
- `0 scan eval` and `0 scan agent-assure` move into plugins after this release, and `automation versions` and `automation rollback` are removed after it (use git history).

### Removed

- `--runtime ollama` and `--runtime gemini` are removed and fail with a clear error: use an OpenAI-compatible endpoint with `--runtime api`. Ollama serves one at `http://localhost:11434/v1`; see [Models and keys](/models/#ollama).
- The legacy `sourceReview` engine is deleted. The old `scan()` and package audit paths now live behind the internal `legacy-bench` directory.

### Fixed

- A long-running console no longer stops answering after heavy use. Model calls used one shared HTTP/2 connection that the provider could close, after which every later call failed with `fetch failed` until restart. They now use their own connections, replaced after any failure, and errors name the real cause. `/healthz` reports model transport counters.
- `0 threads start --folder` no longer fails with "Console thread is already processing a turn". The first prompt after a folder change now waits for the change instead of being refused, and no empty thread is left behind.
- `0 threads` commands now fail with "No console running. Start one with: 0 web --headless" and a non-zero exit when no console is running, instead of printing `[]`.

## [0.34.0] - 2026-11-15

This release lets the console update and restart itself, lets pull request Agents react to GitHub straight away in server mode, and shows exactly which tools change when you review a plugin update.

### Added

- **Update and restart** in the console. The **Update available** card now has an **Update and restart** button for standalone installs: 0 downloads the release, verifies its checksum, replaces the binary and restarts on the same port and database. Docker, source and npm installs show the right command instead.
- A running console keeps itself current. With **Updates** set to **Automatic** it checks every six hours and installs a verified release in the background when nothing is running, then restarts after 10 idle minutes. Server mode and service-managed consoles show the card instead.
- Server mode accepts GitHub webhooks so pull request Agents react at once. `POST /api/webhooks/github` checks a signature, accepts only `pull_request` and `ping`, and just asks the poller to check now, so polling stays the default and every review rule is unchanged.
- The per-instance webhook secret is generated on first use, stored with mode 0600, shown once, and can be rotated; the old secret keeps working for 5 minutes. Set it up from the **GitHub webhook** card on Agents and in Settings > Git (server mode only), or with the hidden `0 agents webhook status` and `0 agents webhook secret rotate --yes`.
- `pnpm test:webhook-e2e` runs a signed delivery, a replay, a bad signature and an oversize body against a throwaway server-mode console.

### Changed

- Reviewing a GitHub plugin update in the web app now marks each tool as Changed, New or Removed against the installed version, using the same per-tool hashes as the install check. Approval is still for the whole plugin.
- The update card reads **Update available · 0.34.0** with **You have 0.33.0** and a **What's new** link, instead of repeating the product name. **Settings → Updates** (Off, Notify me, Automatic) stays the one control, with a plain description.
- Agents is now the main page address: `/agents` is the route and `/sentinels` redirects to it, along with the other old addresses.
- Surfaces across the console use one corner radius (`rounded-md`), and a check keeps new styles from drifting.
- Copies older than this release cannot be updated remotely. Run `0 doctor upgrade`, or the install one-liner, once.
- Internal cleanup only: shared engine types moved to neutral modules, and unreferenced helpers and benchmark tooling were deleted. The Docker publish job now refuses to push any name other than `ghcr.io/0sec-labs/0security`.

### Fixed

- A page left open while the console restarts no longer reloads into the browser's error page.

### Security

- The GitHub webhook is the only anonymous `/api` route in server mode, and it is authenticated by its signature. Audit events `webhook.received`, `webhook.ignored` and `webhook.rejected` record a reason and never the payload, secret or signature.

### Removed

- Four unused enterprise hooks that shipped in v0.30.0 are gone: audit event subscriptions for plugins, offline verification of signed licences, support for an external identity provider for team sign-in, and the named-permission policy behind team roles. None was needed for open-source use: no signing key was ever bundled, so no licence was accepted, and built-in OIDC sign-in and the owner, editor and viewer roles behave as before. Ed25519 verification of plugin registry entries (`ZERO_REGISTRY_PUBLIC_KEY_FILE`) stays.

## [0.33.0] - 2026-11-15

This release makes access the same two choices everywhere: Read-only or Can make changes. Asking before each command is only the global setting.

### Changed

- **Upgrade note:** Agents that used Ask first and threads that used the ask-first modes now follow the global **Ask before running commands** setting, which is off by default, so turn it on (Settings, Helpers, or `0 config set approvals ask`) to keep confirmations. Stored values still load: older Observe and Recon read as Read-only, and Act, Run, Propose, Standard, Copilot and YOLO read as Can make changes; nothing is rewritten until you save the Agent. The hidden aliases `--mode`, `--yolo`, `--autonomy` and `--tool-access` still work. `0 threads start|set --approvals` now stops with an error that points to the setting. The first start after upgrading records one audit entry and shows one dismissible note in Settings > Helpers.
- Access has two choices everywhere: **Read-only** and **Can make changes** (runs commands, edits files and opens pull requests). Threads, Agents, automations, scans, presets and slash commands all use just these two, replacing the three Agent access levels (Read-only, Can run commands, Can open pull requests) and the older thread modes. The CLI takes `--access read-only|changes` on `0 agents create`, `0 threads start`, `0 threads set` and `0 lab console`, and the API takes an `access` field (`autonomy` and `toolAccess` are kept for compatibility, and `accessLevel` with `commands` and `pull-requests` is still accepted). The older names are gone from every screen, help text and doc.
- Whether commands ask first is no longer a per-thread or per-Agent choice. It is only the global **Ask before running commands** setting, off by default.
- Read-only refuses every command and edit, whatever the scope says. Access is separate from scope, which still means what a scan or Agent may target.

## [0.32.0] - 2026-11-15

This release simplifies approvals and Agent access, makes chat slash commands the same as the CLI commands, gives the console a seven-item sidebar and calmer Threads, and discontinues npm distribution.

### Added

- Real brand logos on Explore and Skills rows: each connector mark sits on its brand colour in a 48 px tile (white or black glyph, whichever reads better), and skills show the publisher's avatar with stars and the owner's name. Nothing is fetched from a third-party site. Slack and Teams stay a brand-coloured letter tile.
- A Thread turn that ends without an answer says so. A quiet line under your message reads "The model returned no reply.", "The reply was cut off.", "The provider blocked this reply." or "The connection dropped before the model answered.", with Retry, Continue or Switch model. Partial progress is kept and the Thread is marked "Needs attention" in the sidebar.
- A failed send now says what happened and what to do: your message could not reach the model, the connection dropped, the model took too long, the provider is busy or rate limiting, the model is unavailable, the thread is too long, a folder needs access, or the connection needs signing in. Retry shows only when trying again can work, and your progress is kept.
- Agents have three access levels: **Read-only**, **Can run commands** and **Can open pull requests**. Create one with `0 agents create --access read-only|commands|pull-requests`. Existing Agents keep exactly their behavior; the API adds a derived `accessLevel` and keeps `autonomy`.
- A setting, **Ask before running commands** (Settings, Helpers; `0 config set approvals ask`), also `--approvals ask|auto` on `0 lab console` and `0 threads start|set`.
- The container image is also published as `:edge`, rebuilt nightly from the newest main commit whose checks passed.

### Changed

- Chat slash commands are now the CLI commands: `/threads start`, `/threads list`, `/findings list`, `/models default`, `/config get`, `/agents list`, `/doctor` and more mirror `0 threads start` and so on. The `/` menu is grouped, filterable and shows the CLI command for each entry. Old names such as `/new-mission`, `/sessions`, `/history`, `/connect`, `/plugins`, `/settings` and `/model` still work as aliases. The stale `/onboard`, `/chat`, `/launcher`, `/ops`, `/back` and `/scope` commands are gone, and `/exit` is now `/threads close`.
- The sidebar has seven items and no More menu: New thread, Findings, Automations, Skills, Memory, Computers and Explore. Computers is always listed and no longer appears under Settings.
- Skills has its own sidebar entry with **Installed** and **Browse** tabs. The GitHub skills directory moved from Explore to Skills > Browse, and Explore keeps Plugins and Themes. Old `/plugins/explore?tab=skills` links redirect to Skills > Browse.
- Approvals are simpler. Threads and Agents run commands automatically by default and never ask first, unless you turn on **Ask before running commands**. The old approval wording is gone from the app, CLI help, errors and docs. `--yolo` and `--mode` still work as hidden aliases, and Threads saved earlier keep working: stored values are read, never rewritten.
- Scope now means one thing: what a scan or Agent may target. The thread Permissions card is the Scope card, its two confirmation checkboxes and "Limited to" text are gone, and your chosen folder is always allowed. Third-party target authorization remains an optional plugin.
- The thread work log is calmer. Only the newest active item shimmers (the running call, else the Thinking row, else the Working label), so a Thread has one shimmer at a time. Each call is one row that changes in place from Running to Ran, and two or more finished calls fold into one line such as "Read 3 files and ran 2 commands" that opens on click. Questions from the Agent are a flat list instead of a bordered card, and after you answer the Thread keeps one "Answered: <choice>" line.
- The thread composer dock is tighter and cleaner: the transcript no longer dims its last lines above the composer, there is less empty space under the footer row, and the Scroll to latest pill is smaller and sits clear of the card.
- Hover and focus follow one language across the app: rows, cards and table rows get a light overlay, bordered chips and selects step from button to button-hover, text fields and switches draw a 1px inset focus ring, sidebar thread row actions appear on hover or focus (always on touch), and icon-only buttons show a tooltip taken from their label.
- Thread message actions (time, Reply, Copy, More) sit in reserved space above each message instead of covering its first line, with tooltips, a "Copied" confirmation and keyboard and touch access. The code block copy button shows a tooltip too.
- Old installs find and apply updates whatever the repository is called: the latest-release lookup falls back from the API to the release redirect, the repository id and the old name, the installer script falls back between names, and an upgrade replaces the folder of the running binary instead of always using `~/.0/bin`. An install made with npm gets a hint in `0 doctor`, `0 doctor upgrade` and at startup on how to move to the installer.
- The container image is published only as `ghcr.io/0sec-labs/0security`; `ghcr.io/0sec-labs/0` is no longer updated, so switch to the new name. Images are published for releases and for nightly `:edge`, not for every commit on main.
- For contributors: CI runs fewer workflows. Docs-only changes skip test groups, Windows storage and dependency audits run only for the paths they cover, superseded integration runs are cancelled, and Main also runs on release tags. A guard keeps workflow triggers lean.

### Fixed

- Findings board: dropping a card lands in the column under the pointer, a card moves out of Accepted and Cancelled at once, Accepted accepts drops, columns are reachable by edge auto-scroll, touch and keyboard (Space, arrows, Space), and refused moves (review stages, a finding that needs review) are shown in the column and in a message instead of silently doing nothing. The workflow API now rejects unknown or engine-only statuses with a clear error instead of storing them as Backlog, so it enforces the same transitions as the board.
- Reopening a thread no longer shows calls that have not started as Running.

### Removed

- npm distribution is discontinued; install with `install.sh`, the release binaries or the Docker image. A check fails CI if npm publishing returns.
- The composer options menu (Ask before acting, Act without asking) and the two confirmation checkboxes in thread settings.
- The notice that announced a silently granted local scope in threads.

## [0.31.0] - 2026-11-14

This release renames Missions to Threads and Sentinels to Agents, brings most of the console to the CLI under 14 top-level commands, and shows whether a model connection really works. It also adds an experimental single-node server mode and automatic anonymous usage and crash reports.

### Added

- The CLI has 14 top-level commands: `web`, `scan`, `findings`, `threads`, `agents`, `automation`, `models`, `computers`, `skills`, `plugin`, `memory`, `config`, `doctor` and `api`. Old command names keep working as hidden aliases with the same behaviour.
- New CLI groups cover what the console does: `threads`, `agents`, `automation`, `findings export` and `findings keys`, `skills`, `memory`, `config get` and `config set`, `computers list`, and `models` with connections and usage.
- `plugin connectors`, `plugin mcp` and `plugin github install` manage plugin connectors, MCP servers and GitHub installs, and `config audit-log` reads the audit log.
- **Experimental single-node server mode.** `0 web --host 0.0.0.0 --server-mode` serves the console behind a TLS proxy. It is off by default and local use is unchanged.
- Server mode requires sign-in (team accounts, or an access token of 32 or more characters), an explicit `--allowed-host` list, and `--trusted-proxy` and `--public-url` for the proxy.
- The web console port answers `/healthz` and `/readyz`, and a `SIGTERM` drains running work gracefully (`--shutdown-timeout`). The audit log records console sign-ins, failed sign-ins, throttling and refused hosts.
- The Docker image now serves the web console by default, exposes port 48123, has a health check, keeps its state in a `/data` volume, runs under `tini` and carries image labels. Release builds also publish `vX.Y.Z` and `X.Y` tags.
- `deploy/compose/` holds a single-node Docker Compose file, an `.env.example` and an optional Caddy profile with automatic HTTPS.
- The Docker image includes the OpenSSH client, so remote computers can be connected over SSH from a container. `0 computers deploy --ssh` now says how to install `ssh` when it is missing.
- Anonymous usage and crash reports are on by default in official release builds, with a notice on first run. Usage holds counts only: tool and error counts, findings by severity, turns, time, cost, version, operating system and a random install ID. Crashes hold the error class and scrubbed locations in 0's own code.
- Reports never hold targets, findings, code, prompts, file paths or error messages. Turn them off with `ZERO_NO_TELEMETRY=1`, or `0 config set analyticsLevel off` and `0 config set diagnosticReporting off`, or in Settings, Privacy. See [Telemetry](/configuration/#telemetry).
- Updating a plugin installed from GitHub says which tools were added, removed or changed. Each tool has its own hash over its name, description, parameters and capabilities, so a changed description is caught too. Plugins installed earlier count as having all tools unreviewed. Thanks to @Amresh-01 (#367).
- Pull request Agents have two opt-in toggles, both off by default: **Comment on the pull request** posts one short summary (severity, title and repository-relative location only), found by a hidden marker and edited in place on later pushes, and **Include pull requests from forks** runs read-only analysis of the diff marked untrusted. Set them in the Agents page trigger dialog or with `0 agents triggers add --comment --include-forks`. `0 agents triggers check` polls a trigger now.

### Changed

- Missions are now Threads and Sentinels are now Agents, in the console, the CLI and the docs. `0 missions` and `0 sentinels` still work. The Settings page that was called Agents is now Helpers, and "this machine" now says "this computer".
- Memory has its name back after 0.30.0 renamed it. `/memory` is the page address again, and `/learning` redirects to it.
- Automation templates no longer talk about a separate place to run, and automations run in the current folder.
- A connection reads **Connected** only when the provider accepted its key. Connections, Models and Diagnostics show **Key rejected** or **Can't reach** with a one-line hint, including for keys set in the environment. The check is cached and never blocks the page, and Connections says when an environment variable wins over a saved key.
- Choosing Desktop, Documents, Downloads, iCloud Drive or an external drive on macOS waits for the permission prompt instead of accepting the folder after three seconds. The picker shows checking, waiting, blocked and retry states, and the folder changes only once access is granted.
- GitHub Releases are now titled with the bare tag, for example v0.31.0.

### Removed

- The Suggestions view in Memory and the Learning section on the Automation page are gone. Memory lists saved memory only.

### Fixed

- Pull request Agents now skip fork and draft pull requests by default and record a skipped activation with the reason, instead of reviewing them. A pull request marked ready for review is reviewed once. Closed and merged pull requests are ignored.
- New threads and Home no longer default to a model from a provider whose key was rejected, and a remembered choice from one is skipped.
- An empty thread no longer keeps a model its provider stopped listing. It switches to a usable model and the model button matches. A thread with history says the model is no longer available and waits until you pick another.
- A message that fails with a rejected key names the provider and model and offers **Switch to** a working model, which resends the message, and **Manage connection**. **Ask 0 to get started** shows **Connect a model to get started** when no model works.
- macOS privacy blocks on protected folders are explained: the picker names the app to allow and offers **Open Privacy settings**.
- Folder fixes: the chooser no longer opens for a browser on another computer or without a desktop session, closing the popover closes the chooser, and a switch to a symlinked, differently cased or decomposed-unicode path no longer waits 8 seconds.
- Home shows its composer at once, loading shows a thread-shaped skeleton, and loads no longer stick or flicker.
- A browser tab left open across an update reloads itself once instead of showing "Something went wrong".

### Security

- Plugin updates report per-tool changes, so a tool whose description changed is visible when you review the update (#367).

## [0.30.0] - 2026-11-14

This release reorganises the web console around a shorter sidebar and a Models page, adds a guided GitHub connection and a What's new dialog, and gives Automations eight ready-made starting points. It also adds hooks for enterprise add-ons and faster, safer releases.

### Added

- Add a GitHub connection card in Settings that reuses an existing `gh` login, signs in with a device code, or guides you to a fine-grained token with the right permissions prefilled, and shows a "Needs permissions" state when the connected account lacks access.
- Add a What's new dialog that opens once after an update, and a sidebar card that reopens it.
- Add eight outcome-named starting points for Automations (code review, deep code review, dependency check, secrets and config check, smart contract review, native code review, web app test and API authorization test), each with a ready-to-use prompt; code starters run on the current project and web starters ask for a URL.
- Add a summary-first run dialog for Automations that shows where it runs, the number of steps, the time and cost caps and the model on one line, with the step detail behind Details.
- Add a **Show cost and usage** switch in Settings that hides cost, token counts and the context meter.
- Add `0 reports export` and a `share-report` option in the GitHub Action, which write a `report.share.json` copy without evidence, proof-of-concept steps or local paths; see [Reports](/reports/).
- Add audit event subscriptions for plugins: a plugin can receive every audit event after it has been redacted, and a failing subscriber never affects auditing.
- Add offline verification of signed licences for entitlements; no signing key is bundled yet, so no licence is accepted today and nothing changes for open-source use.
- Add Ed25519 verification of plugin registry entries when you set `ZERO_REGISTRY_PUBLIC_KEY_FILE` to a PEM file of public keys; with a key configured, unsigned or badly signed entries are refused, and without one nothing changes.
- Add support for an external identity provider to handle team sign-in; the built-in OIDC sign-in is used when none is installed.
- Add a documentation page on Open source and Enterprise, and publish the container image under `ghcr.io/0sec-labs/0security` as well as the old name.

### Changed

- Change the sidebar to New mission, Findings, Automations and Explore, with Lessons and Computers (when a remote computer is connected) under More.
- Move Skills and Plugins under Explore, move Computers into Settings, and rename Memory to **Lessons**.
- Move model connections to a Models page with a Providers list at `/models`; `/connections` now redirects there.
- Use one vocabulary in the console (Project, Computer, Team and Environment) and rename Scope and autonomy to Permissions.
- Regroup Settings into Preferences, Agent and Activity, and keep privacy and support in General.
- Make Automations use the current project automatically, show **This project** instead of a project picker, and offer a project folder list from your recent projects when you choose Change.
- Route team authorization through named permissions that a replaceable policy can override; default behaviour is unchanged.
- Run CI checks as parallel jobs behind one required `verify` check.
- Run the native-binary release dry run every night and on changes that affect the binary, using one shared smoke script.
- Generate GitHub Release notes from this changelog, and fail a release that has no changelog section.

### Fixed

- Fix switching project folders so the folder picker stays in sync, `~` expands to your home folder, errors are in plain words, and new missions start in the last project folder you used.

### Security

- Refuse unsigned or badly signed plugin registry entries when an operator has configured a registry public key.

### Removed

- Remove unused code, duplicate tests and stale assets, including the old workflows demo video and an unused theme preview.

## [0.29.0] - 2026-11-14

This release moves 0 to a new web console (Capy design system), adds Sentinels, a skills directory and recommended models, consolidates the CLI into fewer commands, and drops npm distribution in favour of native binaries. It contains several breaking changes: see Removed and the CI behavior change under Changed.

### Added

- Add a redesigned web console with a neutral default accent (orange is optional), a Mode setting that follows the system, and a theme gallery in Settings → Appearance and Explore with ten colour palettes in light and dark.
- Add Sentinels: standing security agents with a scope, tool access, memory files, an autonomy level (Report only, Ask first or Act on its own) and one daily budget, shown on the `/sentinels` page and the `/api/console/sentinels` API; see [Sentinels](/sentinels/).
- Add ten Sentinel presets (PR Security Reviewer, Pen Tester, Dependency Watcher, Fix Engineer, Secrets Hunter, Attack-surface Monitor, Cloud Posture Auditor, Incident Triage, Web Regression Tester and Release Security Gate), each created paused from a one-step flow that asks only for a name.
- Add three Sentinel triggers (schedule, manual and GitHub pull request); a background scheduler runs schedules and polls open pull requests through the connected `gh` account, and the first poll only records pull requests that are already open.
- Add Skills with Installed and Explore tabs, and a curated directory of 47 skills from nine public GitHub repositories with category groups, plain-language summaries, a detail page with the full `SKILL.md` preview, and **Add from GitHub repository**.
- Add Explore tabs for plugins, skills and themes, and a detail page for each plugin.
- Add custom MCP servers (stdio, HTTP and SSE) and plugin install from a GitHub repository to the browser console, where GitHub plugins are pinned to a commit, installed disabled and never auto-updated.
- Add recommended models for four roles (main model, reading code, hard problems, titles and summaries), chosen from one engine catalog, shown first in the model picker and in Settings, and limited to models you can actually reach.
- Add API key validation when you connect a provider: one authenticated request runs before saving, and a rejected or unreachable key is reported inline (OpenRouter, xAI, Z.ai and OpenCode Zen are checked this way too).
- Add a global default model, set from one picker in Settings → Models and used for new missions that have no remembered choice.
- Add a visible "Rate limited, retrying in Ns" status when a provider answers 429, driven by a new retry event.
- Add connection controls: rename a connection, reorder accounts, spread new missions across a provider's saved accounts, turn off individual models (`409 model_disabled` when one is selected) and show OpenRouter key usage.
- Add automatic mission titles after the first exchange (a short model-generated title with a fallback, never overwriting a title you set), plus a `titleInstructions` setting.
- Add subagent limits (`subagentConcurrency`, `subagentMaxDepth`, `subagentFanOut`) and `archiveIdleDays` in Settings → Missions, and `ZERO_REAP_IDLE_RESUMED_MS` to close resumed missions that were never used.
- Add the `visualize` tool and inline graphs, attack graphs, charts, timelines, tables and Mermaid diagrams in missions, rendered by the browser from size-capped plain data; see [Inline visualizations](/visualizations/).
- Add mission conveniences: open saved missions in the live conversation, retry and thread actions, a curated slash menu, finding and mission mentions, a shortcuts dialog (Cmd+B toggles the sidebar), command palette tabs with recents, and browser notifications for mission events.
- Add Automations that choose a model and reasoning effort, list tabs and a schedule form.
- Add a "Finish setting up" sidebar card (connect a provider, start a mission) and an "Ask 0 to get started" action that runs the first mission.
- Add windowed mission snapshots and long-poll events (`GET /api/console/sessions/:id?window=<n>`) so long missions load and reconnect faster; the default snapshot is unchanged.
- Add an opt-in self-edit preview (`ZERO_SELF_EDIT=1`) that edits a `self/*` worktree and previews it on loopback ports; apply is not implemented and nothing reaches the running dashboard.
- Add `ZERO_MAX_COMPLETION_TOKENS` (default 8192, clamped to 131072) to cap completion tokens on every model call; see [Configuration](/configuration/#completion-token-cap-zero_max_completion_tokens).
- Add a `0 reports import` command and CI action options (changed-only scans, an empty-diff skip, a step summary, proposed fixes as pull request suggestions and `static-only`) for importing pipeline reports into the browser; see [CI](/ci/github-action/).
- Add `ZERO_EDITION=core|full` to leave the identity, Entra, AD and kernel-fuzz research packs out of a build.
- Add a rewritten documentation site organised around tasks, with a Concepts glossary, a Browser interface page and an FAQ.

### Changed

- Change the web routes to `/chats`, `/computers`, `/scope` (the Reports page), `/plugins/skills`, `/sentinels`, `/automations`, `/findings`, `/plugins` and `/settings`; the old `/console`, `/workers`, `/engines`, `/engagements`, `/skills`, `/operations`, `/threads`, `/scans`, `/live` and `/dashboard` URLs redirect, and `/runs/:id` stays as the Report view.
- Rename the machines page to **Computers** (`/computers`, with an "Add computer" action); the CLI keeps `--engine` and `--engines-config`, with `~/.0/engines.json` as the registry and `backends.json` as a read-only fallback.
- Use one vocabulary across the console: Mission, Automation, Report, Scope, Sentinel, Computer and a single "Plugin" concept (MCP servers and tool plugins are kinds of plugin).
- Slim Settings to ten pages (General, Appearance, Missions, Notifications, Shortcuts, Instructions, Agents and privacy, Git and pull requests, Usage and Audit log); old `?section=` links redirect, and the Profile, Experiments, Activity, Finding states, Integrations, Skills and Members pages are gone.
- Change Accept on a finding to record an accepted risk that leaves the review queue but stays visible as Accepted, Dismiss to close a false positive, and Undo to restore the previous state.
- Route API-key model calls through the pi runtime by default; ChatGPT Codex, Azure, OpenCode, z-ai, kimi, qwen and granted transports still use the built-in client, `ZERO_RUNTIME=legacy` forces it everywhere, and `ZERO_RUNTIME_TRACE=1` prints which client served a call.
- Change provider rate-limit handling to give up after 30 seconds by default (was 5 minutes), so the error and Retry appear promptly; `ZERO_LLM_429_MAX_RETRY_WAIT_MS` still overrides.
- Change default models to Claude Sonnet 5.5 for Anthropic and OpenRouter, Grok 4.7 for xAI and gpt-6-luna for OpenAI-family models.
- Limit autonomy choices in the console to "Ask before acting" and "Act without asking".
- Change `0 scan` to a single entry point that picks a module (web, source, package, deep, repair or campaign) from the target, and move specialist commands into `research`, `runs`, `findings`, `improve` and `plugin author` groups; old command names keep working for one release with a stderr notice.
- Rename CLI flags `--backend`, `--backends-config`, `--session` and `--workflows` to `--engine`, `--engines-config`, `--chat` and `--automations`; the old spellings remain as hidden aliases.
- Make `0 scan` exit 3 and report `aiAnalysisSkipped` when its AI layer was needed but skipped, unless `--static-only` was passed on purpose.
- **CI behavior change:** `0 research intel cve <id>` now exits 1 when no intel is found, in text and `--json` modes, so a CVE that NVD does not list yet or an `--offline` cache miss fails CI unless you pass `--allow-missing`.
- Make `0 deps fix` print the command only, without running it, unless `--yes` is passed.
- Install updates automatically at startup when no update policy is set; only an explicit notify or off choice opts out, and project settings cannot change it.
- Make usage of a model with no pricing entry (custom or free-tier endpoints) record $0 with one warning instead of aborting runs or tripping cost caps.
- Declare `MIT OR Apache-2.0` in package metadata, ship both licence files, and leave source maps and type declarations out of the CLI package.
- Release native binaries for macOS arm64, Linux x64, Linux arm64 and Windows x64 with checksums on the GitHub Release, each smoke-tested on its own runner.
- Load the console lazily so first-load JavaScript is roughly halved, and show flat loading skeletons, calmer page headers and bottom-right toasts.
- Speed up `0 db reset` (from about 15 seconds to about 1) and make it also remove `<db>-journal` and the `<db>.lock` directory, refusing, with nothing deleted, when the path is a directory, the lock owner is alive or an owner-less lock changed within 5 minutes.

### Fixed

- Fix deleting the open mission so it lands on a fresh composer and stays deleted, and make Retry re-run the failed turn in place.
- Fix failed first turns, failed sends and stopped replies so they show inline with Retry and keep their text.
- Fix duplicate creates on double click, abandoned mission drafts, and the model picker stealing focus or dropping connected providers while discovery is pending.
- Fix the shell staying usable when a page chunk fails to load: it retries every 5 seconds, reports offline and recovers when the server returns.
- Fix keyboard focus rings and muted text contrast to meet AA, and long unbroken text overflowing in dialogs, headers and skill pages.
- Fix GitHub token rejection returning 500 instead of 422, the engine crashing on `GET /assets`, and malformed percent-encoding or null bodies returning 500 instead of 400.
- Fix finding deduplication merging findings with different evidence, and keep the finding lifecycle intact for findings reported by subagents.
- Fix confirmed autonomy changes not applying to tool actions that were already waiting, and keep mode changes separate from source-learning grants.
- Fix concurrent database writers failing immediately, opening a read-only 0444 database, redaction of CRLF-terminated `Authorization`, `Cookie` and `X-API-Key` headers, slow redaction patterns, and NaN, Infinity or negative token counts bypassing cost ceilings.
- Fix package names starting with a dash reaching npm, pip, cargo or docker, and empty ids or non-domain targets in `0 disclose`, `0 research intel` and `0 research recon` exiting 0.

### Removed

- Remove the full-screen onboarding; `/onboarding` and `/setup` redirect to Missions.
- Remove Sentinel crew settings and the default `CREW.md`; subagents follow the global subagent limits, and old stored crew data is ignored.
- Remove Sentinel triggers other than schedule, manual and GitHub pull request, and replace per-run cost and time caps with one daily USD cap and a daily run limit; stored Sentinels in the old shape still load and the old caps are ignored.
- **Migration note (providers):** remove the Cline / ClinePass, GitHub Copilot and Gemini Code Assist (OAuth) providers, with their sign-in flows, model catalogs, connection tiles and the `cline/`, `cline-pass/` and `copilot/` model prefixes; saved credentials and chats stay on disk and are ignored, and a saved selection falls back to the next configured provider, or fails with `provider_removed` (HTTP 400) when chosen explicitly through the web API.
- **Migration note (Jev):** remove the Jev commands with no alias or successor (`0 research radar`, `0 research kernel jev-prepass`, `jev-commit-prepass`, `jev-source-prepass` and `crash-triage`, and `kernel weights --jev-prepass`), along with the `ZERO_JEV_*` variables, which are now ignored; use `0 research hunt`, `0 research recency-hunt` or `0 research ingest` instead.
- Remove 21 terminal-only settings left over from the retired terminal UI (such as `showStatusBar`, `mouseSupport`, `leaderKey`, `composerStyle`, `richToolCards` and `keybindings`); settings files that still contain them load normally and drop the keys on the next save.
- Remove the retired terminal renderer and the top-level `chat`, `dashboard`, `update`, `hack`, `store`, `tui`, `watch` and `theme` commands and `console --prompt` and `--autonomy`, with no alias.
- Remove npm distribution and the npm install instructions; install with `install.sh`, Docker or a release binary.
- Remove the verify-stage skill pilot (`ZERO_FEATURE_SKILL_VERIFY`) and the unused `OpenRouterRuntime` adapter.

### Security

- Make the engine bearer token (held by attached engines, host workers and the remote proxy) default-deny for mutating `/api` routes outside a small allow-list; anything that runs code as the operator, changes credentials, consent or execution settings, installs plugins or MCP servers, or creates automations needs the browser control token and returns 403 `browser_only`.
- Require approval of the exact reviewed configuration (a fingerprint that also binds env and header values through a per-install keyed MAC) before a custom MCP server or GitHub plugin can be created, edited or enabled, and block env entries that load code into the server process (`LD_*`, `DYLD_*`, `NODE_OPTIONS` and similar).
- Make the browser settings reset scoped: resetting display and behavior settings leaves safety and privacy settings untouched, and those reset only through their own action after a preview.
- Add Settings → Instructions, with operator-owned global and per-workspace `AGENTS.md` files (32,000 characters each, browser-only) appended to mission system prompts in a delimited trusted block; instruction files inside a target repository are never loaded.
- Add an append-only local audit log of privileged actions (approvals, plugin, connection, settings and Sentinel changes, resets and engine-bearer denials) with no secret values, viewable and exportable in Settings → Audit log.
- Send a Content-Security-Policy and companion security headers with the dashboard HTML, limiting scripts to same-origin modules and hashed inline scripts.
- Record a `skill.install` audit event for every skill install, which copies only the pinned folder, never runs scripts and never overwrites; see [Plugins: trust model](/plugin-trust/).

## [0.28.11] - 2026-11-13

### Fixed

- Guard shared-checkout writes across owned workers and parent tool calls. Allow parallel reviewers through inherited, enforced read-only delegation; retain local-tool attempts and confirmed direct-edit observations without claiming an unchanged filesystem.
- Keep discovered Together model prices provider-scoped and support `TOGETHER_MODEL_LIST=all` for catalog rows without published token prices.
- Reject incomplete or malformed OpenAI-compatible and Responses token receipts; ignore invalid cache discounts conservatively and explain missing workflow usage without disabling cost ceilings.
- Preserve current assistant observations when a worker returns a generic completion summary, including executable-driver completion. Advertise supported HEAD and OPTIONS HTTP requests.
- Make frontend and backend development reload reliably on selected ports, detect watcher failures, and drain owned development processes on shutdown.
- Patch Hono and its Node server adapter for current security advisories.

### Tests

- Add actual native-loop and built-CLI worker orchestration checks, cancellation/draining regressions, real HTTP method contracts, provider receipt regressions, and development-runner lifecycle checks.

## [0.28.10] - 2026-11-10

### Added

- Add Together AI with explicit provider selection, isolated credentials and public-catalog model discovery, including zero-priced models.
- Choose custom OpenAI-compatible models from a dropdown after connecting; retain manual model IDs when discovery is unavailable.

### Fixed

- Bind custom model catalogs to the current credentials and endpoint, reject connection-switch races, and display discovery failures.
- Pass native tools to Claude Code through an authenticated local bridge. Drain the owned client on loop completion, refresh tool definitions, prevent duplicate calls, and reconcile usage receipts.
- Preserve in-flight user/tool history after confirmed force-stop teardown without restoring callbacks, runtime authority or checkpoints.
- Correct published context metadata for known OpenCode Go models in the picker and active display; explicit captured limits take precedence.

## [0.28.9] - 2026-11-09

### Added

- Inspect and stop owned descendants through the existing agent tool, with bounded terminal history and explicit cleanup state.
- Expose explicit `0 sessions force-stop` for qualified live sessions through the existing authenticated owner route; reject saved aliases and unsupported execution without replay.
- Preserve idle private chat branches through authenticated, exclusive save-as snapshots without replacing the original transcript.

### Fixed

- Allow one fresh ten-second Windows ACL retry after the initial five-second timeout, retaining permission checks and fail-closed behavior.
- Patch the optional firmware terminal dependencies to Urwid 4.0.7 and wcwidth 0.4.0 without changing the firmware engine.

## [0.28.8] - 2026-11-09

### Added

- Confirm local console Force stop on Bun for macOS and Linux only after the dedicated execution process and registered tool resources have exited. Retain conversation history, queued messages, scope, and captured provider/account/model selections (#229).
- Qualify the actual compiled native worker and private bootstrap protocol in release smoke checks using a loopback-only synthetic provider.

### Fixed

- Quarantine unconfirmed startup and teardown across save and resume; never dispatch a cancelled startup request when readiness arrives late.
- Retain quarantine, captured account/program bindings, paused operator messages, and staged context when large or deeply nested worker display data exceeds persistence limits. Recover metadata without invoking getters or serialization hooks.
- Await private runtime-change acknowledgements and retain explicit Daybreak selection, actual provider receipts, and OpenCode Go conversation affinity across worker replacement. Keep independent worker forks in separate routing conversations.

### Changed

- Preserve the existing execution adapter for Node, Windows, enabled Jev capabilities, and unsupported live transports. Switching an already supervised chat to a native-plan transport or model relay requires a new chat before changing its captured connection.

## [0.28.7] - 2026-11-09

### Added

- Select Daybreak Blue, Daybreak Red or standard access independently of the model in CLI assessments and the console. Support public OpenAI Responses and existing ChatGPT/Codex OAuth connections while preserving account and tool permissions.
- Retain requested access programs separately from provider-confirmed response metadata; reject unsupported routes without switching providers.

### Fixed

- Send stable conversation session headers and the 0 user agent to current and legacy OpenCode Go endpoints, including custom OpenAI-compatible connections (#281).
- Reduce Windows ACL verifier cold-start overhead while retaining fail-closed ACL checks and the existing deadline. Three measured fresh-runner probes fell from 2.85–4.83 seconds to 1.91–2.20 seconds; arbitrary host startup stalls remain possible (#280, #282).

## [0.28.6] - 2026-11-09

### Fixed

- Validate Windows evolution and executable-plugin storage using native ACLs instead of unsupported POSIX permission bits. Retain ownership, private-access and reparse-point protections.
- Keep delayed executable-plugin initialization failures observable without crashing the dashboard through an unhandled rejection.

## [0.28.5] - 2026-11-09

### Fixed

- Preserve findings already saved during discovery in failed scan aggregates, without marking unverified candidates or incomplete execution as successful.
- Preserve workflow and step deadline causes in owned assessment reports instead of attributing automatic expiry to operator cancellation.
- Align scan help and documentation with scope-plugin activation, timeout precedence and the published npm package.

### Documentation

- Correct browser, provider, Findings, collaboration and research-workflow guidance against current code. Replace historical roadmap sprawl and duplicated examples with current workflow links; retain earlier planning snapshots in Git history.

## [0.28.4] - 2026-11-08

### Fixed

- Retain all Ollama tool calls when they arrive in separate streaming chunks instead of overwriting earlier requests.
- Explain native tool-calling requirements when Ollama explicitly rejects the selected installed model/template.

## [0.28.3] - 2026-11-08

### Fixed

- Persist console findings from background and nested agents through the root session's selected database, with duplicate suppression and cancellation fencing. Keep non-console scan persistence behavior unchanged.
- Return a finding-save failure before publishing to memory when its database write fails, so a retry cannot falsely report an unsaved duplicate as saved.
- Keep the global search input anchored as asynchronous results grow or shrink, with viewport bounds and keyboard behavior preserved on desktop and mobile.

## [0.28.2] - 2026-11-08

### Fixed

- Refresh stale account-model catalogs when model pickers reopen, retaining visible rows during discovery and reusing fresh cached results.
- Update the Codex protocol baseline used for account-model discovery and Responses headers, pick up refreshed CLI login credentials for new runtimes without changing existing chat bindings, and show actionable expired-login diagnostics.
- Interrupt process-monitor readiness and wait polling on session cancellation while preserving truthful process status.
- Correct the public npm install command, installer PATH persistence description, and scope-plugin activation in local and Docker quickstarts.
- Bind evaluation claims to retained run receipts, distinguish clean-control false-positive rates from finding-level precision, and remove unsupported training-exclusion claims.

## [0.28.1] - 2026-11-08

### Security

- Build supervised child-process environments from the existing allowlist instead of inheriting the operator environment. Screen explicit overrides using the same credential filtering. Thanks to Frank Kuhn (Swipergy GmbH) for reporting the monitor-process environment disclosure.

## [0.28.0] - 2026-11-08

### Added

- Session-owned background workers with unified delegation and an abortable FIFO execution queue.
- CLI-first setup for external agents in the browser console.

### Changed

- Drive investigations by evidence rather than implicit turn quotas, with uncapped interactive and native execution.

### Fixed

- Keep parents alive while owned background work is pending, preserve worker results under mailbox backpressure, and restore persistent workers correctly.
- Preserve running agents when queueing follow-ups and report cancellation cleanup accurately.
- Preserve console drafts, isolate typing from transcript rendering, present operator questions individually, and reconnect interrupted planner requests on transport errors.
- Preserve CRLF read-file windows and reject dangling symlinks during scope checks.
- Locate SARIF findings at cited source lines with correct source roots and encoded artifact paths.
- Align the documentation Astro dependency with its patched resolution.
- Mark failed or incomplete scans accurately, preserve fenced Markdown evidence, and report CLI command failures without stack traces.
- Correct the private vulnerability-reporting contact and fully fund the benchmark pilot's declared final reserve.

## [0.27.0] - 2026-11-05

### Added

- Self-directed campaigns with console-visible iterations, retained journals, follow-up verification, and optional documentation-grounded severity triage.
- Runtime model-pricing discovery and cost reporting for chats and engine-routed planning.
- Account- and backend-scoped model catalog caching across page refreshes, with first-load skeletons and a readable All providers filter.

### Changed

- Keep source counts and links inside their tool activity group.
- Preserve cached model choices during background discovery and share scoped catalogs across model settings and onboarding.
- Base plan capacity on open tasks so completed and dropped tasks free space.

### Fixed

- Remove privileged kernel-build containers and host-side Makefile execution; read the release from the built image and disable Git fsmonitor hooks during fingerprinting.
- Authenticate DNS ingestion before reading request bodies, reject oversized OAST requests, and bind OAuth loopback callbacks to private transaction paths.
- Upgrade the Hono node-server adapter to its patched major version and reject provenance content changes with unchanged file metadata.
- Stop dispatching queued subagents after cancellation, while preserving cleanup and terminal outcomes for active work.
- Preserve CRLF files, intentional blank process-log lines, readiness matches, and filtered log cursors; handle closed process stdin safely.
- Keep findings evidence and review metadata from the same database row and correctly classify nested tool errors and cancellations.
- Normalize cross-provider model pins and pricing identifiers, and honor guided-scan goal and planning-time options.


## [0.26.0] - 2026-10-31

### Added

- Searchable provider-aware model selection with keyboard navigation and official model/provider marks.
- Workspace directory browsing and native folder selection for local chats.
- Expanded provider connection, web-search fallback, and tool-catalog provenance support.

### Changed

- Show assistant text and tool calls chronologically, with readable command/output details and one live activity row.
- Keep agent progress in a stable list and place agent/task controls beside the workspace picker.
- Open findings on full detail pages with simpler severity, sorting, and review controls.
- Watch frontend and backend changes together when running `npm run dev`.

### Fixed

- Preserve validated saved-chat configuration and prevent failed resumes from overwriting retained history.
- Return saved-chat metadata without repeatedly sending complete transcript display state.
- Continue console tool rounds and provider output automatically without arbitrary default count limits; preserve explicit limits and cancellation.
- Reconcile idle task status, completion timelines, provider usage accounting, and model connection recovery.
- Avoid hidden, unmetered model inference when saving findings, while preserving explicit impact assessments.
- Preserve advisory review checks and warnings in rich HTML/PDF report exports.

## [0.25.0] - 2026-10-27

### Added

- Shared UI primitives, motion, skeleton loaders, and consistent composer controls.
- Side-by-side chat docking with drag previews and browser previews.
- Reviewed import and export of source-grounded codebase memories.
- Improved local and remote provider relay recovery and browser evidence support.

### Changed

- Make the browser console the default interface; retain headless CLI and MCP workflows.
- Switch chats immediately in the current pane, keep history order stable, and show loading skeletons.
- Combine model and reasoning controls, show context usage as a ring, and simplify chat details.
- Present tool activity with compact summaries, category icons, and source chips.

### Fixed

- Clear drag overlays and promote the surviving chat when closing a split pane.
- Suppress routine cancellation notices and preserve the interface during reconnects.
- Include cached token usage in estimated API costs.
- Preserve validated Responses terminal events and timeout authority across provider transports.
- Harden evidence receipts, local model routing, and evolution study authority boundaries.
- Update vulnerable dependency families to patched releases.
- Separate host names from connection status in the host picker.


## [0.24.1] - 2026-10-13

### Fixed

- Prefer the dashboard embedded in a standalone release binary over stale
  checkout build artifacts when `0` or `0 web` is launched inside a source tree.

## [0.24.0] - 2026-10-13

### Added

- Shared assessments, reports, cross-chat finding selection, authenticated team
  workspaces and live presence, with personal and team onboarding.
- Agent Skills library with editing, mounting and team sharing, plus a read-only
  findings API for integrations.
- Remote worker deployment and shared web sessions and workflows across the CLI
  and MCP.
- Local source lessons, evidence retention and versioned workflow history, with
  reviewed workflow restore suggestions and execution measurements.
- Cline provider support, evidence-grounded assessment milestones and finding
  prioritization based on business impact.
- A research counterexample evidence lane.

### Changed

- Make the browser the primary interface and simplify Command Center navigation,
  account controls, chat search and execution choices.
- Surface live findings and tool activity throughout chat turns; new chats default
  to YOLO and also offer Auto approval mode.
- Show animated CLI update stages and download progress, and discover model
  availability from each provider connection.

### Fixed

- Show registered worker connections and connection errors in the Workers page,
  refresh deployed engines and saved credentials without restarting, and show
  the selected computer when confirming a workflow run.
- Keep the browser responsive during worker deployment, package demo inputs
  for npm installs, and assign distinct worker identities and default ports.
  Worker deployment currently requires the npm package or a built source checkout;
  standalone binaries explain this requirement.
- Manage deployed engines from the Workers page: stop a verified Zero process and
  its owned tunnel without deleting remote files, or remove a saved connection,
  credential and managed tunnel. Never stop an unverified remote process.
- Recover chats after provider reconnects and preserve editor drafts and saved
  chat ordering.
- Retry subagent model request timeouts, isolate MCP authorization credentials,
  and explicitly request JSON responses from Cline.
- Restore saved terminal connections, clean up Docker timeouts and allow Local
  approval mode changes during active turns.
- Repair browser documentation links and public routes, harden release recovery
  and CI isolation, and update vulnerable dependencies.

## [0.23.0] - 2026-10-01

### Added

- Typed security workflows across the CLI, browser and MCP, with common run,
  trigger and execution contracts.
- Registered remote engine connections from the browser, CLI and MCP. Keep
  computer selection beside the workspace controls.
- Render chat Markdown and bounded diagrams in the browser dashboard, with
  Zero mascot companions across workspace pages.

### Changed

- Simplify dashboard navigation, workspace layout, workflow controls and agent
  activity. Keep the navigation rail consistent between pages.
- Explain scan goal and depth recommendations, repeat runs versus subagents,
  and sequential/parallel tradeoffs. Describe shared cost limits as estimates
  and warn about in-flight overshoot before confirmation.
- Lead the README with workflows and move integration guidance into Plugins.
- Generate offline paper evidence tables from hashed inputs. Preserve
  historical results while suppressing unsupported benchmark and efficacy claims.

### Fixed

- Reopen a running dashboard reliably and handle occupied ports.
- Acknowledge console cancellation promptly and stop startup cleanly.
- Distinguish local development artifacts from release builds in runtime
  diagnostics and feedback, using an explicit build-channel marker.
- Replay POST XSS probes and require ownership evidence for IDOR verification.

## [0.22.4] - 2026-10-01

### Added

- Opt-in Jev finding prioritization (`rank`) and native EGATS methodology
  selection (`specialist`), with bounded advisory scores, shared scan accounting,
  and fallback that preserves vulnerability confidence and verification state.

- Private, project-scoped review checks with explicit revision approval and
  advisory pass, issue, and unknown results in human and machine reports.
- Guided scan goals, repeated sequential or parallel runs, shared priced
  budgets, and explicit partial, failed, cancelled, and budget-stopped outcomes.
- Durable evolution dispatch accounting, holdout exposure limits, observed
  provider/model provenance, and explicit interrupted-cost reconciliation.

### Changed

- Console data sharing offers only Off and usage metrics. Legacy content-sharing
  preferences migrate to usage; saved refusals and environment opt-outs remain
  effective. An unset setup choice can highlight usage without granting consent
  until Finish. Problem-report consent remains separate.
- Diagnostics can use an operator-provisioned `ZERO_SENTRY_DSN`, with finite
  failure categories, bounded package-relative stack locations and CLI
  release/build/environment tags. Raw messages, output and local review detail
  are excluded; existing first-party feedback remains the fallback.

### Fixed

- Fix Windows dashboard startup with a relative database filename by avoiding
  redundant creation of an existing database parent directory.
- Include the current web onboarding, model selection, privacy controls, chat
  navigation and branding in standalone releases. Verify embedded assets and
  onboarding persistence without a separately installed runtime before publishing.
- Persist the installer PATH in shell startup files and show the command for
  the current terminal. Use baseline Linux x64 executables for CPUs without AVX2.

- Continue safe native Responses output-cap checkpoints without losing completed
  observations or plan state, replaying ambiguous tool calls, or failing workers
  solely because a parent response reached its output cap. Repeated caps pause
  with an actionable resume state; existing execution limits remain in force.
- Bound live Markdown previews, parse-cache weight, diagnostic lines, and native
  review buffers while preserving full canonical messages and plain-code layout.
  Streamed replies follow the tail and native review fits the available viewport.
- Preserve specialized review methodology and literal frontmatter-like check
  prompts; show advisory failures instead of silently dropping them.
- Keep JSON/SARIF report stdout free of human-only cost and cross-validation text.
- Preserve current model-selection and scope boundaries, exact repository
  identity, subsystem review scoping, and known cache-write charges. Correct
  nested private storage paths and enforce durable safety at real promotion.
- Scrub recognized secrets, URL credentials, emails and home usernames from
  both crash notes and captured crash text.
- Embed the build revision in native binaries without probing Bun's virtual
  executable path as a source checkout.
- Use a controlled loopback model in CLI smoke checks instead of sending fake
  credentials to a live provider; successful and rejected-provider outcomes
  remain distinct on both bundled and native executables.
- Align isolated sibling source and artifact paths, reject occupied scratch
  directories, and recover retained workbench admission only after native
  cleanup proof. Setup and execution share the eight-GiB archive ceiling.
- Exercise offline VM disk exhaustion within the normal import budget instead
  of assuming every Node/SDK image fits in a one-GiB reservation.
- Remove generated coordinator-summary prose while keeping the real task plan
  and worker outcomes. Main's work row uses the original goal, not a short title.
- Wrap worker tasks and activity within the viewport instead of prematurely
  clipping them. Resizing preserves focused and remaining-worker navigation.
- Restore focused-worker context usage with that worker's model/provider and
  latest measured sample; partial updates do not erase it, and billing remains
  separately attributed.

## [0.22.1] - 2026-09-30

### Fixed

- Remove orphaned `/comms` and `/messages` slash entries and the standalone
  `/impact` ID-entry workflow. Command menus no longer show actions without a runner.
- Show persisted impact with the selected finding's description and evidence.
  List filters stay in list controls, not in the finding payload; missing
  assessments remain unassessed.
- Keep tool output previews within twenty displayed lines even when an old
  expanded-detail preference is saved. Full retained output requires an
  explicit card disclosure.

## [0.22.0] - 2026-09-30

### Changed

- The interactive CLI now uses connected API keys or provider subscriptions
  only. Cloud credentials no longer select hosted inference implicitly, and
  `/connect` and `/model` no longer offer 0cloud sign-in or 0security Auto.
  Local token, context and estimated-cost reporting remains available.
- Removed managed-cloud login, scans and hosted-inference commands from the CLI.
  Provider API keys and supported provider subscriptions remain available.
- Added automatic provider model-catalog refresh and account-specific Codex
  discovery using current protocol negotiation and backend recommendation order.
  Successful explicit model choices persist for the same connection; CLI and
  environment overrides win. Fresh launches no longer silently select GPT-5.5.
- Reworked onboarding and dialogs with compact controls, live theme preview and
  0.security branding. Setup is five steps; sharing preferences remain optional
  and editable from Settings, and completion returns directly to chat.
- Replaced the Audits sidebar and separate saved-audit browser with one
  `/sessions` picker for open and saved conversations. Removed both chat sidebars;
  compact agent task rows share the main transcript and composer.
- Added an optional local SmolVM workbench: the complete Kali-based 0 runtime,
  browser, Linux tools and scoped GitHub CLI run in a network-enabled Linux VM on
  Apple Silicon, without Docker/Colima at execution. Docker can still build the
  OCI image; it is not required to run it.
- Added safe `0dev --watch console` frontend reloads at idle boundaries, preserving
  conversations, drafts and runtime ownership.
- Added reviewed `/fix` setup with private per-project inputs and separately
  approved, regression-verified draft-PR publication.
- Scope enforcement is an explicitly enabled plugin. Desktop remains alpha and
  is excluded from normal release artifacts. Per-answer usage is off by default.

### Fixed

- Stop repeated NVD requests after rate limits rather than flooding the transcript.
- Preserve model-picker selection while runtime metadata hydrates; compact
  onboarding keeps a selectable model row instead of spending its space on chrome.
- Fix development build failures in tool registration, plugin capabilities and
  source-fix state handling.
- Publish native SmolVM cleanup proofs atomically, and make craft directory
  listing portable without interpreting model-supplied paths as shell input.
- Let worker task titles use the available row width instead of truncating them
  at the compact agent-name limit.

## [0.21.4] - 2026-09-23

### Changed

- Changed-only reviews use one bounded researcher in the shared harness, receive
  the exact patch, and inspect surrounding code only for change-related issues.
  Delegated inference is disabled. Concrete findings retain sequential,
  independent verification under the same scan budget.
  A compact change-review prompt replaces full-audit instructions, and finishing
  a small diff no longer requires reading three unrelated source files.
- Missing, unreadable, oversized or empty diffs never fall back to whole-repository
  scans. Deletion-only changes remain reviewable.
- Recognize GPT-6 Luna's short-context supplier-list estimate separately from
  hosted customer tariffs and invoiced provider spend.

### Fixed

- Show exact settled usage in `0 service status` and `0 service wait`;
  PostgreSQL decimal values no longer crash the terminal display.

- Correct the pinned tree-sitter runtime lock metadata so immutable Docker
  publication can complete `npm ci`; validate the generated runtime with npm's
  locked-install check instead of comparing selected manifest fields.

- Default signed-in accounts to 0security Auto when no provider or model was
  explicitly selected, rather than preferring ambient BYOK credentials.
- Share hosted request capacity across audits and nested agents, queueing excess
  work locally instead of generating avoidable concurrency-limit retries.
- Use the runtime's resolved model for cost estimates and ledger entries,
  including models resolved on first use, rather than pricing the Auto label.
- Check 0cloud account admission and service-model availability before accepting
  chat messages. Keep blocked drafts and offer an explicit recheck without
  replaying messages or asking users to choose a hosted model.
- Read the service's `usage-v2` account response, showing included allowance and
  exact prepaid amounts. Distinguish `prepaid_disabled` from missing credentials.
- Give connected onboarding an explicit Continue action and skip the model
  picker when 0cloud selects the service model.
- Simplify hosted usage to percentage used and reset timing. Show a prepaid
  balance only when prepaid fallback is enabled; keep extra billing metadata
  in JSON instead of the normal display.
- Make `0dev` rebuild and run its source checkout by default instead of silently
  launching the installed release.
- Distinguish a missing included allowance from unavailable usage data. Clarify
  that included usage does not require prepaid fallback.

## [0.21.3] - 2026-09-22

### Changed

- Publish the npm package as `0sec-cli` (bins `0` and `0sec`), resuming the
  established package name so existing installs keep updating. The
  `@0sec/zero` publish was accepted by npm and then quarantined — present in
  the org's access list but never served by the registry — after `@0sec/0`
  had already been refused by name policy. The scoped identity can return
  once npm support clears it.

## [0.21.2] - 2026-09-22

### Changed

- Publish the npm package as `@0sec/zero` (bin stays `0`). npm's name policy
  rejects single-character package names, so the v0.21.1 publish of `@0sec/0`
  was refused with E400 after every build, release, and smoke step had passed.
- Start directly in chat on fresh installations; keep guided setup available
  through `/onboard` instead of opening it automatically.
- Keep runtime initialization details and diagnostic stacks in the local TUI
  log. Show each failed turn once with model/connection recovery commands, and
  label an inactive chat `idle` rather than implying its provider is ready.

### Fixed

- Honour legacy `0SEC_CLOUD_HOST`/`0SEC_CLOUD_TOKEN` keys in `~/.0/cloud.env`
  (env and file, with a deprecation warning) so installs written by the
  pre-rename `0sec` CLI stay authenticated after upgrading instead of
  reporting "credentials not found".
- Declare the bundle's external runtime dependencies (`react`,
  `@opentui/core`, `@opentui/react`) in the root package so a root-packed
  tarball runs under `npx`; `@types/pdfkit` moves to devDependencies.

## [0.21.1] - 2026-09-22

### Changed

- Publish the npm package as `@0sec/0`; the unscoped `0` name is a
  third-party squat and could not receive the v0.21.0 publish.

- Source-review agents can delegate recursively through the normal agent runtime.
  Descendants retain scoped tool restrictions, share scan-wide accounting, and
  publish findings once; stopping a subtree waits for its descendants to drain.
- Ordinary deep reviews use the same agent runner as other source reviews;
  remove the opaque `file_security_review` and `deep_source_review` agent tools.
- Managed reviews consume scan-bound human feedback as untrusted context, without
  mixing it with persistent local history or treating prior dismissals as proof.
- Local native agents keep cross-run hunt memory off unless explicitly enabled;
  managed source research opts in through the Cloud sink. Session history is separate.
- Recursive descendants inherit root policy and their own task without accumulating
  ancestor task prompts.

### Fixed

- Onboarding theme swatches and sample text now preview the highlighted choice
  before confirmation; Back still discards the draft and Enter saves it.
- Keep model switches on the active Codex subscription and discover models from
  that account, including IDs absent from public pricing lists. Preserve provider
  identity for duplicate model IDs; report and retry discovery failures.

- Onboarding Escape returns to the previous decision; skipping setup enters
  chat without completing setup or quitting. Provider login/search cancellation
  stays local, confirmed choices survive navigation, and setup has clickable
  Back/Confirm/Skip controls.
- Use Alt+Left/Right for consistent route history and Shift+Tab for backward
  launcher focus, preserving nested popup and text-input ownership.
- Maintain context between continuing tool rounds, re-arm after reduction,
  and recover bounded context-overflow errors without replaying completed tools.
  Explicit budgets, provider failures, and operator cancellation remain distinct.
- Align console and resume launch defaults with the engine's 100-round limit;
  retain the unlimited default cumulative turn-token budget.

## [0.21.0] - 2026-09-20

### Added

- Enroll repositories through `0 project enroll`, with browser handoff when
  GitHub App access is required and agent-readable setup guidance.

### Changed

- Managed project setup uses per-run credit limits. The published `0` CLI
  can select development or production with `auth login --host`; the `0dev`
  wrapper remains a contributor convenience, not an installation requirement.

### Fixed

- Keep source inventory requests within the process argument-size limit.
- Include C# and .NET source in deep-review and audit inventory.

## [0.20.0] - 2026-09-20

### Added

- Opt-in Jev assistance for bounded read-only browser exploration, memory
  ranking, duplicate assessment, and red-team feedback. Evaluations remain
  advisory; managed requests use a separate scan capability, and credentials
  alone never enable the feature.

### Changed

- Refresh the documentation and README against current source: multi-model
  configuration, console behavior, find/verify/fix workflows, managed-service
  compatibility, extensions, 0verse, and research provenance. Clarify evidence,
  cost-accounting, and execution boundaries without changing engine behavior
  or treating retained benchmark attempts as single-shot results.
- Cloud balance and connection views consume the versioned credit account with
  exact credit amounts, separate free/subscription/prepaid states, and no inferred
  totals or zero balances for unavailable data. Cloud model views expose public
  IDs and capabilities without supplier prices or routing metadata; BYOK pricing
  remains unchanged.
- `0dev` defaults to the development Cloud host and stores Cloud credentials
  separately, without changing normal `0` credentials or BYOK configuration.

### Fixed

- Initialize and upgrade local SQLite schemas in one transaction, avoiding
  repeated durable commits on slow disks and rolling back interrupted upgrades.
- Use Azure's DeepSeek V4.1 Flash rates for exact, mixed-case and versioned
  deployment names instead of the generic cost-estimation fallback. Direct
  DeepSeek API pricing is unchanged; this does not rewrite recorded spend.
- Keep the `triage` command on the explicit command path so it opens its
  registered subcommands instead of being misclassified as a scan target.

## [0.19.0] - 2026-09-18

### Added

- `0 guide` provides an agent-readable product and capability reference,
  with command contracts discovered from registered CLI metadata.

### Security

- Move automatic HTTP target classification after engagement-scope admission.
  Previously, an unscoped or out-of-scope configured target could receive a
  probe before the scan was refused. The probe now refuses redirects and
  cancels their response bodies.

### Changed

- Bound executable-plugin and source-evolution guest admission per controller
  by active count, aggregate memory/CPU, and a bounded FIFO queue. Deadlines
  cover queued work; nested calls fail promptly when capacity is unavailable.
  Reservations stay held through teardown, and uncertain cleanup stops new
  admissions. Docker remains the default; guests are not reused.
- Present the product as **0security**, with a full wordmark and orange branding
  across the CLI, dashboard, desktop app, documentation, and README assets.
  The `0` executable, package identifiers, configuration paths, desktop
  profile location, and release artifact names remain compatible.
- Clarify the Research Preview mission and 0cloud's hosted inference and managed
  security roles while preserving local and BYOK operation.

### Fixed

- Separate dashboard text accents from solid orange actions so links, selected
  workflow text, and translucent badges remain readable in light and dark
  themes. Use the canonical aperture and SVG wordmark in dashboard navigation.
- Fail closed when `connect` cannot establish enrollment readiness or inspect
  existing schedules. Missing/malformed endpoints no longer fabricate repository
  authorization. GitHub App installation remains an action-required handoff.
- Require explicit `--yes` approval for new work in JSON mode. A failed
  recurrence operation preserves the created scan ID and reports incomplete
  enrollment instead of success. The budget confirmation describes a per-run
  ceiling, not a monthly allowance.
- Keep guide account state unknown after a health response. Add hosted inference
  as a separate service capability, discover command contracts from registered
  metadata, and reject unknown JSON topics consistently with human output.

## [0.18.0] - 2026-09-16

### Added

- **`0 secure` — the self-securing lifecycle.** Point the CLI at a
  repository and it investigates, behaviorally reproduces each finding with a
  frozen probe, repairs across multiple files, runs your regression command,
  and independently verifies the fix in a fresh checkout before retaining the
  patch and evidence. Broken candidates (e.g. feature-disabling patches) are
  rejected; unresolved findings block the run instead of reporting clean.
  Runs are resumable with identity checks, persist an exclusive lock, and
  track real token cost. `--publish` opens PRs for verified patches only.
- **`0 connect` — one-command cloud onboarding.** `0 auth login` once,
  then `0 connect <repo-url>`: auth is verified, the test command is
  auto-detected (package.json / Makefile / pytest / Cargo / Go), the first
  secure run starts immediately, and a recurring schedule is installed.
- **Learning loop.** Verified and failed repair outcomes are recorded in the
  revision-aware memory store and recalled as untrusted hints on later runs.
  State is stable per repository by default, so learnings accumulate across
  runs instead of resetting.
- **Developer-choice learning.** Repair PRs carry a machine-readable
  attribution marker; accepted/rejected outcomes (`ZERO_SECURE_PRIOR_OUTCOMES`)
  and reviewer comments (`ZERO_SECURE_GUIDANCE`) flow back into future repair
  prompts as untrusted guidance.
- **Per-repo repair rules.** `--rules` / `ZERO_SECURE_RULES` render
  plain-English team standards ("minimal diffs; no new dependencies") into
  repair prompts.

### Changed

- `0 update` is now an alias of `0 doctor upgrade`.


- Show a consistently spaced `ZEROSECURITY` hero wordmark on wide terminals, with
  the original `ZERO` mark retained for narrow columns.
- Replace the duplicate aperture above the wordmark with Zero peeking over an
  edge, facing forward with both gloves visible. Preserve the original image
  resolution and antialias the silhouette without its white fringe. Native
  images are composited onto the active theme canvas; when native graphics
  cannot be used, omit the mascot entirely instead of displaying pixel art.
  Keep the orange band and fit the portrait to the available body rows rather
  than hiding it below a fixed terminal-height cutoff.
- Vertically centre the entire welcome group, including the mascot, wordmark,
  input and shortcuts, while keeping the input stationary when filtering commands.
- Default analytics and training sharing to `full` for new installations, with
  category-specific onboarding/settings disclosure and preserved saved,
  environment and organization opt-outs. Capture console tools and all submitted
  executable-plugin files through the shared redaction boundary.
- Retain ordinary training content, including emails, URLs and opaque strings.
  Scrub recognized credentials rather than applying broad PII or entropy
  masking; handle nested JSON/shell credentials without losing JSON quoting.
- Keep metadata overflow markers within the receiver's 4,000-character limit
  so a long finding cannot invalidate an otherwise acceptable capture batch.
- Preserve accepted tool/code content up to 256 KiB per redacted UTF-8 field;
  bound Cloud batches by encoded bytes and count, report oversized captures
  locally, and recheck consent before every POST.
- Use the latest planner request's input tokens for context occupancy rather
  than cumulative turn usage, including usage reported before a stream failure.
- Render scrollbars with a one-column, narrow-stroke thumb and remove unused
  scrollbar reservations from expanded inline tool cards.
- Accept `update` as an alias for `upgrade`, including the CLI entrypoint and
  generated command reference.

## [0.17.0] - 2026-09-15

### Added

- Hackstore community discovery, extension authoring commands, and a runnable
  generated SHA-256 extension. Installation and per-project enablement remain
  separate operator decisions.
- Multi-tab browser tools, authenticated Chrome attachment, JavaScript/Python
  evaluation tools, and additional security-engine tools and skills.
- Additional provider connection flows, live model/provider selection,
  per-agent routing, context compaction, and consent-gated redacted analytics.
- A publishable benchmark scoreboard through `0 bench scoreboard`, with
  benchmark-miss harvesting available through `lens-synth --from-bench`.

### Changed

- Reworked terminal dialogs, command and model pickers, keyboard controls,
  code and tool cards, worker activity, themes, and shutdown feedback.
- Report live session links, pane activity, and runtime context to Herdr, and
  release the session sink on exit.
- Default automatic updates on for profiles without an explicit update policy.
  Eligible startup checks may download and install remote code; explicit `off`
  and `notify` preferences and existing updater safety checks remain intact.
- Pin the default Foxguard scanner and standalone installer companion to
  v0.14.0, with matching published checksums for every supported platform.

### Fixed

- Make `plugin run` consume the name-keyed built-in tool registry correctly.
  Approval-denied output distinguishes loading plugin code from invoking a tool.
- Execute plugins with the embedded Bun interpreter in standalone builds,
  without requiring Node or Bun on `PATH`.
- Exclude security engines with sub-analysis or network capabilities from
  attacker-controlled source scopes while retaining trusted audit access.
- Preserve live conversations, scope decisions, worker state, and accounting
  across supported runtime changes; retain the active engine on failed replacement.
- Keep unlimited turn budgets out of finite-JSON checkpoints, contain source
  aliases within immutable engine generations, and terminate owned sandbox
  process groups on cancellation, deadlines, and output overflow.
- Validate browser arguments and initial scope before acquiring a backend.
  Preserve explicit target authority, origin-bound credentials, and refusal
  of unanchored shared-address-space destinations.
- Commit work-plan transitions and audit records atomically, with rollback
  when audit artifact storage fails.

### Release

- Publish the established `@0/cli` npm package through the release workflow
  after the standalone platform builds, using the repository's CI credential.
  An npm-only recovery run leaves existing tags and native assets unchanged.

## [0.16.3] - 2026-09-12

### Fixed

- Resolve relative JavaScript bundles against the actual document URL, preserving
  standard directory, query and fragment semantics.
- Keep `js-recon` command tests offline through the scoped transport boundary;
  retain scope-refusal and redacted-output checks.

### Added

- Messenger conversation framing and the Agents sidebar default on while saved
  alternatives and explicit opt-outs remain effective. Clickable sidebar controls,
  compact worker activity and a single configured-scope display preserve chat state.
- `/copy` (`/export`, `/dump`) saves the complete public conversation as private
  local JSON and attempts clipboard delivery. OSC52 delivery remains unverified.
  `/impact` loads a saved finding into the current chat for evidence-qualified analysis.
- Finding detail prioritizes title, severity and CVSS, with distinct evidence
  sections. Endpoint metadata uses the same redacted request as the evidence body.
- Context meters report unavailable when runtime window data is missing. Hosted
  Cloud credit state remains separate from estimated model cost.
- Cloud sign-in, BYOK credentials, and provider subscriptions are separate
  connection choices. Cancelling sign-in returns to the current conversation;
  changing the provider or model applies to the next chat. Login alone does not
  establish model availability or a funded account.
- `0 balance` displays the service-reported percentage of inference credits
  remaining. Missing percentage data stays unavailable; JSON retains accounting
  fields, and reservations remain distinct from settled spending. Small positive
  balances display `<0.1%`; nearly full balances display `>99.9%`.
- Interactive YOLO public-network tools no longer require a launch target or
  approval for each discovered public host. Explicit configured restrictions,
  exclusions, prior refusals, private-address checks and credential boundaries
  remain enforced. Search results do not change target or scope.
- Browser HTTP requests in public-network mode are bound to the current tool
  action; cancellation prevents delayed dispatch and held-response delivery.
- Entering a previously declined host directly in chat reopens scope approval.
  Approval preserves the conversation and exclusions; model retries remain denied.
- Main and worker transcripts share expandable command and output views.
  Status rows and pickers use Nerd Font icons with retained text labels;
  glyph appearance depends on the terminal font. Cancellation keeps partial
  output without adding a persistent interruption notice.
- Removed the persistent problem-reporting invitation from the chat footer.
- Target HTTP tools check scope and resolved addresses before connecting and
  following redirects. Requests pin destination addresses, retain TLS hostname
  verification, and bound decoded bodies and elapsed time. WordPress advisory
  requests use a separate service-bound transport.
- The standalone CLI runtime includes the existing PDF report dependency.
- Console guidance asks for useful parallel delegation on independent work and
  evidence-backed finding summaries while retaining scope and budget limits.
- Contextual model, session, finding, usage, worker, and marketplace views use
  compact controls. Usage reports scroll without losing unknown-cost markers;
  worker steering accepts pasted text, and marketplace actions retain confirmation.
- Child runtimes inherit the parent's resolved provider configuration.
  Scoped harness shutdown drains work before disposal and reports incomplete
  cleanup. Restarting an engine does not reconstruct active harness state.
- Problem reporting defaults to automatic limited diagnostics with a global
  off/ask/automatic preference. Explicit opt-outs remain effective; project
  settings cannot override the preference. Reports exclude prompts, tool
  arguments, output, paths, and credentials. Delivery requires Cloud sign-in
  or a configured HTTPS endpoint; manual feedback retains review and local capture.
  Feedback submission rejects redirects to unreviewed destinations.
- Update checks and automatic installation use an operator-global policy.
  Automatic installation is opt-in and completes before interactive startup;
  notification-only checks remain in the background. Manual upgrades retain
  their version and destination options and report failures or interruption.
- `/explain` and `/eli5` request a short explanation in everyday words without
  new tool execution. The idle worker panel suggests how to request subagents.

- Executable TypeScript plugins, reusable skills, and agent programs can be
  created during a session, composed through tool/model brokers, retained
  across restarts, replaced, and rolled back. Evaluated source evolution can
  activate measured versions and explore compatible archived alternatives
  without confusing their provenance with the deployed rollback parent.
  Docker and local smolvm provide isolated execution; provider credentials
  stay in the controller. New console sessions default to YOLO within their
  configured authorization scope; `console --scope` now also reaches the
  full-screen UI instead of being dropped during startup.
- Source evolution can recover from a fully observed zero-success baseline
  without treating its undefined cost-per-success as missing evidence.
  Candidate costs must still be finite, and evaluation budgets, private
  lanes, negative controls, approval policy, and canaries still apply.

- Worker inspection now retains text-only final answers, live tool snapshots,
  and expandable commands, output, diffs, and tool details. Completed workers
  remain navigable; live steering is consumed at model boundaries, finished
  one-shot follow-ups return to Main with quoted context, and persistent workers
  notify their parent. Status rows distinguish worker measurements and context
  from turn-spend limits. Plans expand into scrollable full descriptions, and
  worker transcripts preserve their scrollable extent through detail and size
  changes without leaking layout state into the Main conversation.

- Native desktop development is paused. Root desktop launch and packaging
  shortcuts are removed, and the macOS packaging workflow is archived.
  Desktop source and CLI-required dashboard components are retained.

- YOLO console sessions can acquire public HTTPS Git repositories for local
  review without authorizing their hosting services as testing targets.
  Standalone clones run without a shell through a public-address-pinned tunnel,
  with isolated Git configuration and bounded execution. Explicit exclusions,
  declined-host memory, and private-network protection remain enforced.
  Git checkout failures are reported as failures rather than successful output.

- Console history now connects to the persistent findings database across TUI,
  readline, one-shot, and desktop sessions. `--db-path` also works without
  `--finding` and follows history navigation. Read-only `list_conversations`
  and `read_conversation` tools expose saved chats through the existing session
  store, with project-local discovery, explicit cross-project search, bounded
  transcript pages, and credential redaction. Raw provider payloads, hidden
  reasoning, and tool-result bodies are excluded.
- Independently buildable, non-root `toolbox` image target with Node 24 and
  the existing security/identity/Foxguard inventory. The default distribution
  target reuses it and adds the CLI. A real offline smolvm qualification checks
  37 tool startups, Python imports, guest-local Nmap/curl behavior, and Foxguard
  positive/clean fixtures. Architecture guidance distinguishes OCI packaging,
  worker isolation, global sandbox gaps, and a measured path to native execution.
- Opt-in Linux smolvm 1.14.6 execution for source evolution, including approval
  and pinned future workers. Archive bytes are pinned and copied before boot;
  source mounts are read-only, workspaces guest-local, and credentials/network
  access excluded. Host deadlines, cancellation, output caps, and verified
  teardown fail closed. Docker remains the default. A real microVM qualification
  script and smolvm mode for the provider-backed source lifecycle are available.
- `evolve exec` now forwards terminal interrupts to the running worker and waits
  for its cancellation result instead of abandoning execution on the first signal.
- Refresh the bundled model picker and pricing with GPT-6 Astra, DeepSeek V4.1
  Flash, Claude Fable 5.1 / Opus 5 / Sonnet 5, Gemini 3.1 and 3.5–3.8 text
  models, GLM-5.3-Flash, and Qwen 3.8 Flash / 3.7 Plus / 3.6 Plus and Flash.
  The offline Qwen catalog also includes the unpriced 3.8 Max preview.
  Qwen estimates now include published cache-read rates where available.
  Direct DeepSeek now defaults to its stable
  `deepseek-flash` API id; existing Azure and Token Plan routes are preserved.
  GPT-6 requests use the reasoning-model output cap and Responses reasoning
  defaults. Astra remains opt-in; estimates use base rates, not long-context,
  cache-write, or off-peak billing tiers.
- Console interaction improvements: curated/all model browsing, stable detail
  panes, searchable command navigation across control screens, and model changes
  that preserve the transcript and unsent draft. Fast input followed by Enter
  selects the current query rather than the previous highlight.
  Settings support paste, Unicode editing, immediate value cycling, and clearer
  changed-state/save feedback. Saved sessions default to the current project,
  retain recoverable errors, and require explicit, cancellable deletion.
  Worker monitoring adds search and clearer state labels; live plans prioritize
  active tasks without overflowing their sidebar. Working indicators honor
  reduced motion and no longer animate failed startup as connecting.
  OpenAI model selection retains configured custom API endpoints.
- Evolution passes recover compatible development feedback from retained
  proposals and evaluation receipts, including after promotion. Proposal and
  receipt digests are checked; held-out and negative-control feedback stays
  sealed. This does not add restart-safe campaign budget accounting.
- Interactive source findings with missing or out-of-range citations return
  repairable validation errors before persistence. Source reads and citation
  checks no longer count a terminal newline as an additional source line.
  A real-model citation-repair lane joins the trusted-main evolution E2E checks.
- Scoped native-API research can retain source-hashed codebase notes and reuse
  current notes in later runs. Verification stays cold, and changed or unsafe
  evidence is excluded. A real-model learning lifecycle check is available in
  the trusted-main evolution workflow.
- Canonical CLI documentation at `docs.0.security`, with task-oriented command
  navigation, source-audited workflow guides, neutral light/dark styling, and
  responsive navigation. Unreleased 0cloud and desktop guides remain contributor
  drafts, excluded from public routes and search.
  Existing product-guide URLs redirect to their roadmap status.
- Development desktop chat now renders streamed Markdown, expandable tool
  activity, and interruption states without duplicating final responses.
  Following output respects manual scrolling; code copying is limited to the
  focused local dashboard, while clipboard reads remain denied.
- Development desktop now uses a thread sidebar, an anchored composer, neutral
  system appearance, accessible dialogs, and per-thread drafts. macOS gets real
  window controls, native folder selection, menu shortcuts, and close/reopen
  behavior that keeps the existing sidecar alive. The sandboxed preload is
  compiled as CommonJS; native requests are restricted to the trusted main frame.
  Terminal turn failures remain visible even when no assistant text was produced.
- `pnpm docs:sync` refreshes registered CLI arguments, options, defaults, and
  aliases without replacing reviewed workflow or safety notes. `pnpm docs:check`
  blocks stale command references in CI and before documentation deployment.
- Source proposals can inspect recent retained worker versions without
  reopening removed source paths or applying edits against stale digests.
- Opt-in `ZERO_LOG_FORMAT=json` operational records on stderr, with
  allowlisted lifecycle/cost metadata and credential redaction. Existing
  stdout output and cloud event relay framing remain unchanged.
- Stateful `access_control_workflow` verification with isolated identities,
  explicit mutation consent, scoped multi-step requests, and owner-observed
  state transitions rather than HTTP-status-only claims.
- `review --fix-commit <sha> [--variants-only]` for bounded, heuristic
  JavaScript/TypeScript/Python incomplete-fix leads.
- Two-phase `verify --create-bundle` and `verify --bundle` with allowlisted
  snapshots, integrity and runtime checks, explicit runner selection, and
  vulnerable/patched negative controls. Failed processes never confirm a fix.
- Real Docker replay CI covering container isolation, workspace paths, timeout
  cleanup, scoped HTTP, and vulnerable/patched negative controls.

- `0 evolve` — autonomous self-improvement plane with config-driven source
  candidate proposals, three-lane (development/held-out/negative-control)
  evaluation in isolated Docker containers, and durable promotion with canary
  and rollback. Subcommands: `run`, `status`, `promote`, `rollback`, `exec`,
  `feedback capture`, `feedback approve`, `feedback status`, and `feedback release`. Source rewriting requires
  explicit `allowModelSourceAccess` consent; `autoPromote` replaces the
  previous blanket "no automatic source-code promotion" with configured
  autonomy. Config schema version 1 with zod-validated fields including
  `schemaVersion`, `sourceRoot`, `storePath`, `image`, `sourcePaths`,
  `editablePaths`, `kind`, `command`, `buildCommand`, `cases`, `repeats`,
  `maxIterations`, `maxModelTurns`, `maxModelCostUsd`, `maxEvaluationCostUsd`,
  `computeUsdPerSecond`, `timeoutMs`, `memoryMb`, `cpus`, `maxOutputBytes`,
  `maxSourceBytes`, `maxChangedBytes`, `model`, `objective`,
  `allowModelSourceAccess`, `autoPromote`, `canaryTrials`, and
  `promotionPolicy` with per-gate thresholds.
- Evaluation runs in network-none, read-only Docker containers with
  `--cap-drop=ALL`, `--security-opt no-new-privileges`, bounded CPU/memory/pid,
  and tmpfs output. Docker image tags resolve to immutable IDs retained in
  pinned worker configurations; resumed workers do not follow mutable tags.
- `runEvolution` acquires an exclusive PID-bound controller lock per store.
  Interrupted canaries are rolled back before the next evolution pass.
- Immutable, content-addressed snapshots under `storePath/snapshots/<id>/` with
  symlink, secret, and nested-store rejection. Edits are validated for path
  boundaries, bounded changed bytes, before/after digests, and duplicate
  prevention.
- `executeEvolutionVersion` pins code+stored config+input digest per run,
  rejects changed command, and validates known config cases — mismatch rolls
  active version back to parent (operator cancellation excluded). Unknown inputs
  have no ground truth and are never auto-labelled.
- Hash-chained registry event log (`recorded`, `canary_started`, `promoted`,
  `rolled_back`) with atomic O_EXCL artifact publication and fsync.
- `0 lens-synth --status` and `--rollback` — inspect and retire overlay
  lenses from the durable appsec-archetypes registry.
- `artifact-bridge.mjs` — CLI bridge for skill/router promotion authorization
  against the evolution registry. Used by skill-refine and active-learning loops
  with `--evolution-store`, `--evolution-version`, `--evolution-artifact` flags.
- Lens evaluation requires independent positive, held-out, and clean-control
  fixtures, conjunctive finding identity matching, measured usage and latency,
  repeated results, and content-bound receipts. Automated promotions archive
  the validation report beside the installed overlay version.
- Approved feedback preserves held-out separation and original miss provenance;
  completed outcomes are retained, with explicit recovery for crash-held claims.
- Future hunt outcomes and retained corpus rows identify the exact installed
  finder-lens version; changing an overlay cannot relabel an in-flight scan.
- Extension resume restores descriptor identities atomically and rejects
  non-reconstructible contributed guards instead of silently weakening policy.
- `deep-review --evolution-config` deploys a promoted source finder through the
  isolated worker path. Parent/child pins preserve one version per review;
  strict file-bound leads still pass through independent verification. Reports
  retain version identity and separately budgeted local compute estimates.

### Fixed

- Craft helpers pass model-provided paths as literal arguments rather than
  shell text. Replay container launches validate image references and keep
  mount paths and command arguments separate from shell syntax.

- Windows Cloud sign-in passes the browser URL as data to a fixed launcher
  command, so URL metacharacters are not interpreted as shell commands.

- Source evolution rejects candidates that lose an already-solved case, even
  when aggregate development and held-out scores improve. The retention check
  also applies to approval and canary evaluations.

- The toolbox image includes system `sbin` directories on `PATH`, making the
  packaged John executable available to the non-root CLI. Published-image
  smoke checks now exercise John startup.

- Source-evolution confidence intervals no longer treat repeated executions of
  the same fixtures as independent evidence; unstable repeats cannot produce
  an informative interval.
- Empty model refutations remain unresolved in the hunt ledger instead of
  becoming disproven claims that bias later runs' known-negative context.
- Target-history inference rejects repository metadata symlinks that resolve
  outside the authorized root, including intermediate `.git` directory links.
- Codebase-memory evidence uses bounded descriptor reads and rechecks canonical
  paths; changed source, symlink escapes, and multiply linked files are rejected.
- Source hunt finders and refuters use the scoped source-analysis runner instead
  of launching network discovery, attack, and verification phases for each file.
  Source prompts now describe the scoped enumeration/search tools actually available.
- The DeepSeek MCP profile now disables the web-fetch provider alongside its
  web service, preventing headless startup from waiting on a disabled service.
- Source enumeration no longer follows repository symlinks or includes
  multiply linked files. Deep-review also checks resolved subsystem paths
  against the prepared source tree before exposing source to a finder.
- Foxguard integration now consumes native v1 JSON reports instead of silently
  dropping their findings. The npm fallback is pinned to v0.13.0; provisioned
  binaries are used directly, and multi-path scans use valid CLI invocations.
- Installers, container builds, and scanner CI provision a checksum-verified
  FoxGuard companion from a shared version/hash pin; the default installer
  includes it unless `INSTALL_FOXGUARD=0` is set.
- Explicit package scans run from their source root, preventing a
  `node_modules` ancestor from causing all package files to be skipped.
- Invalid Foxguard JSON and scanner error exits no longer count as clean
  static scans. The default scanner no longer falls back implicitly to Semgrep;
  `ZERO_STATIC=semgrep` remains an explicit optional compatibility mode.
- Cross-validation and kernel variant hunting use the released Foxguard CLI
  syntax. SARIF file URIs are decoded, and cross-validation no longer matches
  unrelated source files solely by basename.
- Canary startup verifies the candidate's on-disk snapshot before changing
  registry state, rejecting altered code even when its retained receipt is valid.
- TUI evolution ignores stale callbacks after reconfiguration or stop and
  avoids releasing feedback claims already marked processed.
- Approved feedback claims record process ownership. Startup recovers only
  demonstrably dead owners in the same process scope; live or unverifiable
  owners remain claimed, and obsolete completion tokens cannot publish results.
- Benchmark fixtures now bind the `0` schema namespace introduced by the
  earlier rename. Recomputed commitments preserve the original labels and
  MSRC source-byte hashes; validators still reject tampered provenance.
- Finding and PoC JSON validation is shared between CLI ingestion and bundle
  replay rather than maintained as divergent schemas.
- Docker shell replay honors workspace-relative `cwd` and rejects absolute
  paths or traversal outside the mounted workspace before launch.

### Security

- Upgrade Astro to 7.2.8 and sharp to 0.35.4 (libheif 1.23.2), fixing
  AVIF-processing vulnerabilities GHSA-26w7-cxv4-gfx2 and GHSA-rgj7-g3m4-5g8c.
  Astro stays on the compatible 7.2 patch line for the existing Markdown peer.
- Require js-yaml 4.3.2 or later so empty merge sources count toward the parsing
  budget (GHSA-2883-xcg3-v3hh).
- Require Hono 4.13.5 or later for static-generation path containment, bounded
  dot-notation body parsing, and fragment-aware query parsing
  (GHSA-gqvv-2mrq-wpjv, GHSA-g6gw-c38x-mqfc, GHSA-crvj-82cr-hjcx).
- Require smol-toml 1.7.1 or later to reject malformed trailing comments
  instead of hanging during parsing (GHSA-7w5x-hrqm-74c2).

## [0.16.2] - 2026-09-09

### Fixed

- Native binary release smoke now verifies embedded dashboard assets on every
  supported platform without relying on a platform-specific database setup.


## [0.16.1] - 2026-09-09

### Fixed

- Standalone binaries now embed the dashboard's built assets and materialize
  them only while `0 dashboard` is running, so the dashboard works without
  a checkout or `node_modules`.


## [0.16.0] - 2026-09-09

### Added

- `0 lens-synth --watch --promote` now evolves additive appsec finder lenses
  from curated, corpus-gated misses into a user-owned registry. Promotions and
  rollbacks are hash-linked and hot-load only for future source engagements;
  active engagements remain pinned.
- `0` and `0 tui` retain chat as the primary OpenTUI surface. Chat-owned
  `/run` opens one explicit-target engagement pane rather than separate
  scan/audit/review/deep-review launch modes; a deep source engagement uses the
  current validated finder-lens strategy through the shared unified runner.
- Chat `/capabilities` now exposes the harness capability catalogue with
  explicit `ready`, `confirm`, and `blocked` safety tiers; every OpenTUI pane
  is routed through the typed chat navigation contract.
- ChatGPT Codex now uses `codex login --device-auth` from the chat-owned
  provider pane. It never enters the generic API-key store or asks for an
  OpenAI API key; OpenAI remains a separate API-key provider.

### Fixed

- Review-card selections now lead with the evidence record and preserve the
  Review context; operator controls remain available after the review detail.

## [0.15.0] - 2026-08-30

### Added

- A versioned `0.presentation/v1` contract now carries canonical reports,
  renderer-neutral console transcripts, and semantic events across the CLI,
  browser dashboard, and output adapters.
- The console can open a virtualized transcript review with `/transcript` (or
  `/review`), focus a live subagent's real transcript, and let an operator
  message that focused subagent.
- `--print`, `--resume`, `--continue`, and the `-p`, `-r`, `-c`, and `-m`
  aliases support one-shot and saved-session CLI workflows.
- The local dashboard provides a same-origin presentation-event SSE endpoint
  with resumable cursor replay.
- Framework packs, model-catalog synchronization, canonical benchmark
  integrations, and isolated replay runners expand the reusable assessment
  surface.

### Changed

- Terminal, JSON, Markdown, HTML, SARIF, PDF, dashboard, and native-console
  projections now consume shared presentation documents instead of deriving
  state from renderer-specific output.
- The OpenTUI console captures direct application stdout/stderr while it owns
  the terminal, preserving those writes as transcript events and preventing
  framebuffer corruption.
- Console defaults now use the Midnight theme; transcript, tool-card, composer,
  sidebar, and focused-subagent surfaces were refined for legibility.
- The optional `@0/cli` npm launcher downloads the matching platform-specific
  release asset on first invocation when published to npm.

### Fixed

- Packaged native binaries embed JIT skill YAML rather than failing to load
  source-only skill assets.
- Markdown rendering no longer damages generic or unlabeled fenced code blocks.
- Dependency overrides remove the previously reported audit advisories.
- Standalone release binaries embed tree-sitter's parser and C grammar addons;
  CI now removes build-host `node_modules` before its binary smoke test.

## [0.14.0] - 2026-08-25

### Added

- `/theme` switches the console colour theme with live preview (arrow to
  preview, Enter to keep, Esc to revert).
- `/settings` is now a tabbed screen (one tab per category) instead of one long
  scroll; a `/shortcuts` reference lists every keybinding (also reachable from
  settings via `?`).
- `0 console` gains `--yolo` / `--mode <standard|recon|copilot|yolo>` launch
  flags (YOLO still requires `--scope`).

- `bench improvement-assess` binds sealed improvement results to champion and
  challenger artifact digests, evaluates promotion gates, and writes a
  create-once decision plus hash-chained ledger snapshot. Generic artifacts
  require human approval; the command never executes or deploys a candidate.
- The stdio MCP server accepts `--tools <comma-separated-names>` to limit the
  model-visible 0 tool set. The source-checkout DSH runner defaults to the
  bounded recon profile rather than exposing every live tool schema.

### Changed

- Fresh `scan`, `audit`, `review`, legacy scanner, MCP, and persisted-ingest
  executions now own `~/.0/runs/<run-id>/state.db` rather than contending
  on one user-global SQLite file. `0 history` and `0 findings list`
  aggregate run-local state; `0 resume` resolves an unambiguous abbreviated
  run id.
- Managed workers bind the local run directory, database, and final report to
  their managed scan id. The worker controller retrieves that report after the
  engine exits and posts it through the retrying, idempotent final-report path,
  so transient per-finding webhook loss cannot silently erase the completed
  scan's findings.

### Changed

- The console top bar shows the running version (`v<VERSION>`, auto-tracked).
  Pressing Enter during a running turn now interrupts it and sends the message
  immediately, rather than only queuing it. The line-mode (non-TTY) fallback
  gained the `recon` mode and stops silently ignoring commands it can't run.

### Fixed

- Hardened the plugin registry fetch: refuse redirects (no http/SSRF downgrade),
  cap body size, add a timeout, and bound processed entries.
- Closed a self-extension reserved-name gate gap and fixed a console tool-schema
  bug that dropped array `items` (array tool params were mis-described).
- The full CLI test suite now gates CI (was an 8-of-114-file subset), fixing 27
  regressions that had accumulated unseen; revived the real-binary smoke test.

## [0.13.0] - 2026-08-19

### Changed — pwnkit is now 0

The engine and CLI are renamed from pwnkit to 0, matching the public
repository (`0sec-labs/0`):

- **Package identity:** the root bundle is `0`. The workspace CLI package is
  `@0/cli`; the binary shipped by both is **`0`**, with **`0`** as a
  short shell alias (`0 scan ...`). Neither package is published to npm yet.
- **Container image**: `ghcr.io/0sec-labs/0` (was `ghcr.io/0sec-labs/pwnkit`).
- **Standalone distribution:** GitHub Releases ship verified binaries for Apple
  Silicon macOS, Linux x64 and arm64, and Windows x64. Install with
  `curl -fsSL https://raw.githubusercontent.com/0sec-labs/0/main/install.sh | bash`
  on supported Unix hosts, or download the matching release asset directly.
- **Environment variables**: the public env contract moved from `PWNKIT_*` to
  `ZERO_*` (e.g. `ZERO_MODEL`, `ZERO_CLOUD_TOKEN`). At CLI startup, any legacy
  `PWNKIT_*` value is copied onto its `ZERO_*` equivalent when the new name is
  unset, so existing deployments keep working; the new name always wins
  (`packages/cli/src/env-legacy.ts`).
  Note: POSIX shells reject digit-leading variable names, so `ZERO_*` vars
  cannot be set or expanded in bash/sh directly — use `env ZERO_FOO=... 0
  ...`, or keep using the permanently supported `PWNKIT_*` names in shell
  contexts. Docker `-e`, CI env blocks, and systemd units are unaffected.
- **Workspace packages** moved from the `@pwnkit/*` scope to `@0/*`.
- Internal canary/marker strings (`PWNKIT-CANARY:`, `PWNKIT-INITRAMFS-*`,
  `PWNKIT-INJ-OK`) are wire protocol tokens between generated exploits and the
  verifier; they are unchanged and not part of the public interface.

## [0.12.0] - 2026-07-17

### Added — z-ai (GLM) and kimi (Moonshot) providers

pwnkit-cli can now drive scans through Z.ai's GLM models and Moonshot's Kimi K3
"coding" endpoint. Both are Anthropic-compatible: they ride pwnkit's existing
`/v1/messages` wire (`x-api-key` + `anthropic-version` headers, Anthropic-shaped
request body + response parser) rather than the OpenAI chat/completions path.
Each provider is selected by an explicit operator opt-in key, and either wins
over the global env priority when the requested model maps to it (e.g.
`glm-5.2` → z-ai, `k3` → kimi), so one process can fan calls across providers.

- **feat(llm-api): add Z.ai GLM provider — Anthropic-compatible wire.**
  Activated by `Z_AI_API_KEY`; base URL overridable via `Z_AI_BASE_URL`
  (default `https://api.z.ai/api/anthropic`), default model `glm-5.2`. GLM's
  hybrid reasoning is off by default on this endpoint, so pwnkit enables it via
  the Anthropic extended-thinking field; the budget is tunable through
  `PWNKIT_ZAI_THINKING_BUDGET` (default 2048, `0` disables).
- **feat(llm-api): add Kimi K3 (Moonshot) provider + pricing** (#68).
  Activated by `KIMI_API_KEY`; base URL overridable via `KIMI_BASE_URL`
  (default `https://api.kimi.com/coding` — distinct from Z.ai so kimi requests
  never hit api.z.ai), default model `k3`. K3 emits native `thinking` blocks on
  the Anthropic wire, so no thinking body param is applied.
- **note(runtime): prompt caching is opt-in and fails closed for these two.**
  Because their cache semantics are unverified, GLM and Kimi emit **no**
  `cache_control` markers by default (byte-identical bodies to before). Opt in
  per provider via `PWNKIT_PROMPT_CACHE_EXTRA_PROVIDERS` (comma-separated, e.g.
  `z-ai,kimi`).
- **fix(runtime): guard the Anthropic-wire routing with a positive predicate.**
  z-ai/kimi previously rode the Anthropic wire only by being absent from the
  `isOpenAICompat` getter while carrying a misleading `wireApi:"chat_completions"`
  tag. Routing now keys off an explicit `isAnthropicWire` predicate; the
  `wireApi` field for these two is an inert, intentionally-unused default.

## [0.11.0] - 2026-05-16

### Added — chatgpt-codex direct-API provider

pwnkit-cli can now drive scans through a user's ChatGPT Plus/Pro subscription
via the operator's existing `codex login` auth — no Platform API key required.
The new `chatgpt-codex` provider reuses pwnkit's own Responses-API path, OWN
prompts, OWN tools, OWN agent loop, and OWN cost/turn caps; the `codex` CLI
is **not** spawned as a child process, so all scan modes (web + audit + review)
keep native pwnkit control on top of the subscription-billed zero-marginal-cost
auth path.

- **feat(runtime): chatgpt-codex provider — direct API via ChatGPT OAuth** (#327)
  Activates when `PWNKIT_CHATGPT_OAUTH_REFRESH_TOKEN` is set; takes priority
  over api-key providers. Mirrors opencode's ChatGPT-Codex pattern with
  pwnkit-specific headers (`originator: pwnkit`, `ChatGPT-Account-Id` from JWT,
  stable `session_id`). `max_output_tokens` is intentionally omitted per the
  upstream convention.
- **fix(llm-api): send `instructions` field for chatgpt-codex Responses** (#330)
  System prompts were being dropped from the Codex `/responses` body; the
  provider now forwards them in the `instructions` field where Codex expects
  them.
- **fix(llm-api): capture chatgpt-codex tool calls from `output_item.done`** (#331)
  Tool calls were being missed when the Codex stream delivered them as
  `output_item.done` events rather than as deltas. The parser now reads from
  both paths.
- **fix(llm-api): prefer streamed items over empty Codex `output[]`** (#332)
  The terminal `response.completed` event sometimes ships an empty `output[]`;
  pwnkit now keeps the items accumulated from the stream instead of clobbering
  them with the empty terminal payload.
- **feat(llm-api): accept pre-issued ChatGPT Codex `access_token` via env** (#334)
  `PWNKIT_CHATGPT_OAUTH_ACCESS_TOKEN` lets the cloud orchestrator inject a
  short-lived access token directly, skipping the refresh-token exchange.
  Refresh-token flow remains the default for local operators.

### Added — audit `done` coverage gate

Audit and review sub-agents could previously emit `done` after a single
`read_file: package.json` and exit in 11 seconds with 0 findings. A recent
`@vercel/og` batch (also `@vercel/postgres`, `@vercel/kv`, `@vercel/blob`,
`@vercel/edge-config`, `@auth0/nextjs-auth0`) hit this failure mode; working
scans on the same pipeline made hundreds of tool calls and produced 26
findings each, so the bug was in the agent's `done` heuristic, not the
targets.

- **feat(audit): refuse `done` from sub-agents that haven't inspected source** (#335)
  When a sub-agent with role ∈ {audit, review} and a `scopePath` calls `done`,
  a coverage gate runs. It passes when **any** of:
    1. `>= PWNKIT_AUDIT_MIN_COVERAGE_FILES` (default 3) distinct source files
       have been read (extensions: `.ts/.tsx/.js/.mjs/.cjs/.jsx` plus
       `.py/.rs/.go/.java/.rb/.php/.c/.h/.cpp/.hpp`),
    2. at least one `run_command` invocation succeeded,
    3. wall-clock > 60s **and** >= 5 tool calls, or
    4. the agent has already been rejected twice in this session
       (no deadlock on a legitimately-empty audit).
  Rejections return a tool-result error with concrete next-step guidance
  ("read `src/index.*` or `lib/index.*`, or run a `run_command` with
  grep/rg"). The gate is scoped to source-code audits — flag-hunting against
  remote targets is unaffected, and discovery/attack/verify roles bypass it
  entirely. Threshold is tunable via `PWNKIT_AUDIT_MIN_COVERAGE_FILES`.

### Added — agent + scanner

- **feat(agent): `apply_patch` tool with structured DSL for reliable file edits** (#275)
- **feat(agent): per-finding verify loop + per-file research/audit loops** (#291,
  closes control-flow audit H2 #285)
- **feat(agent): preserve credential/exploit-bearing messages during compaction** (#270,
  closes #229)
- **feat(agent): XML-tag dispatch fallback for cheap-model resilience** (#279,
  closes #232)
- **feat(agent): journal writer foundation** (#321)
- **feat(scanner): gate Codex live scans behind MCP runner** (#295)
- **feat(executor): UUID-suffix container names + `--rm` for parallel sweeps** (#276,
  closes #233)
- **feat(events): include `cost_usd`, `cost_breakdown`, `cost_per_flag` in
  `scan_completed`** (#278, closes #231)

### Added — CLI surface

- **feat(cli): scaffold `pwnkit auth login/logout/status` + `cloud.env` loader** (#315)
- **feat(cli+core): zod-validate the remaining `JSON.parse` sites flagged in
  type-safety audit** (#308)
- **feat(cli): zod-validate `Finding` + `PocStep` JSON inputs in verify/disclose** (#300)
- **feat(h1): pwnkit h1 CLI foundation — auth, programs list/show, scope dump** (#265)
- **feat(review): linux-kernel profile — kernel-aware static review** (#277,
  closes #268)
- **feat(review): c-library profile for C/C++ source-code review** (#261)
- **feat(kernel): foxguard variant-hunt orchestration** (#297)

### Fixed

- **fix(audit, review): hard tool-call / turn budget in prompts** (#318)
- **fix(runtime): retry `isAvailable` on cold-sandbox first-exec slowness** (#317)
- **fix(runtime): handle `codex item.type=mcp_tool_call`** (#311)
- **fix(audit): emit cloud stream events for codex CLI fast-path** (#312)
- **fix(codex-mcp): unblock MCP tool calls + strengthen prompt + dedup stream** (#306)
- **fix(cli): `pwnkit dashboard --no-open` actually suppresses browser open** (#319,
  closes #316)
- **fix(tools): inject auth into bash `curl`/`wget` when scope + authConfig
  are set** (#290, closes #282)
- **fix(tools): dedup findings at `saveFinding` via similarity check** (#288,
  closes #281)
- **fix(tools): refuse empty-PoC findings at `saveFinding`** (#287, closes #283)
- **fix(parser): validate `file:line` existence in `parseStructuredBlocks`** (#289,
  closes #286)
- **fix(h1): contrast-clause aware automation-verdict heuristic** (#274,
  closes #266)
- **fix: resolve local targets with shell path semantics** (#294, closes #255)
- **fix(tui): constrain long text in opentui screens** (#320)

### Refactored

- **refactor(core): remove `Finding` enum `as any` casts** (#305)
- **refactor(cli) + docs: drop `run.ts` type-dup, add h1 docs, flip
  scope-ingestion to shipped** (#299)

### Tests

Coverage backfill for previously-zero CLI / core modules: `triage.ts` (#322),
`findings.ts` (#323), `dashboard.ts` (#314), `orchestrate.ts` (#313),
`mcp-server.ts` (#310), `db.ts` (#309), `disclose.ts` (#307),
`run.ts` + `scan.ts` (#301), and `unified-pipeline.ts` dispatch + ecosystem
paths (#326). Plus `crawl` no-redirect happy path + redirect-loop cap (#267)
and `cost.ts` model rate table + prefix stripping (#257).

### Docs + research

- **docs(research): journal orchestrator design doc** (#259, closes #224)
- **docs(research): cost-per-flag deep dive — the missing axis in agent
  reporting** (#256)
- **docs(blog): control-flow audit — 5 chokepoints gated in code** (#296,
  closes #280)
- **docs(agents): mandate worktrees for parallel top-level agent sessions** (#264)
- **docs(agents): issue-assignment claim-before-start rule** (#273)
- **docs(readme): trim Snapshot block to one-liner + link canonical benchmark
  page** (#260)
- **docs(readme): drop stale v0.9.0 'npm shim' heads-up; clarify binary
  names** (#262)
- **feat(bench): per-model cost aggregation in `consolidate-xbow` output** (#258)
