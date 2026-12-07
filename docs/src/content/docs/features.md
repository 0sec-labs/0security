---
title: What 0 can do
description: Every command family in 0security with one line each and a link to where you use it.
---

Seventeen commands and a web console. Every flag is in the [CLI reference](/commands/).

## Find problems

- `0security scan`: pattern scanner plus model review of a folder or repo, in resumable batches with a coverage report. `--diff` reviews only a branch's changes. [Scan a folder](/findings/#scan-a-folder)
- foxguard, Semgrep, OpenGrep, gitleaks, Trivy, OSV-Scanner and Checkov feed the scan; Nuclei tests one running app. [Nuclei, ZAP or Strix](/use-dynamic-scanners/)
- `0security threat-model` (`--interview` sets scope) and `scan --policy` (Markdown policies, pass or fail). [Threat model and policies](/threat-model-and-policy/)
- `0security sbom`: SBOM, advisories, malicious packages, newer versions, licenses. [Dependency audit](/dependency-audit/)
- Model files, agent config, LLM apps, MCP servers, live endpoints. [AI security](/ai-security/)

## Findings

- `0security findings`: list, show, triage. Accept a risk with a reason and expiry, or mark a false positive. [Findings](/findings/)
- Import SARIF, Nuclei output and GitHub alerts. Export SARIF, JSON, Markdown; `findings upload` to GitHub code scanning, Bitbucket Code Insights or a shared server. [Export and share](/findings/#export-and-share)
- `findings verify` (experimental) re-checks each finding in a fresh thread. `findings metrics` shows run cost; `findings rollup` counts open findings across repos.

## Fix and prove

- `findings fix`: branch, pull request and your tests, optionally in a Docker sandbox. Never pushes to your base branch. [Fix a finding](/findings/#fix-a-finding)
- `findings burndown` fixes in batches within a budget; `findings export-fixes` reports pull request outcomes.
- `findings evidence`: findings, SARIF, SBOM and fix branches with a README stating what they do not show. `--sign` signs with your key; `0security evidence verify` checks offline. [Cyber Resilience Act evidence](/cra-evidence/)
- `findings report-draft`: draft early warning, notification or final report. Nothing is sent.

## Automate

- [Pull request checks](/ci/): GitHub Action; GitLab, Bitbucket, Jenkins and Azure Pipelines templates.
- [Sentinels](/sentinels/): named jobs on a schedule, pull request, release, check run or signed webhook.
- [Threads](/threads/): `0security threads` starts, follows and stops agent threads.

## Extend

- [Skills](/skills/): instructions the agent loads per task.
- [Extensions](/extensions/): pinned git folders bundling skills, scripts, MCP servers and connections, with a process sandbox.
- [Models](/models/): any provider with your key, including Azure OpenAI with Entra ID.

## Run it where you need it

- Web console: run `0security` for Threads, Findings, Sentinels, Skills, Extensions, Computers and Settings in a browser on your machine. [Threads](/threads/)
- [Computers](/computers/): run threads on a VM or SSH host.
- [Server mode and Docker](/server-mode/), [Self-hosting](/self-hosting/): team workspace in Docker, Helm or Terraform, OIDC sign-in.
- Air-gapped: `DO_NOT_TRACK=1` stops every automatic call; firewall the network for a true air gap. [Data flow](/data-flow/)
- `0security config` sets models, approvals, team and updates; `config doctor` checks setup. [Configuration](/configuration/)

## Enterprise features

The free team server holds 5 accounts. A license key adds more accounts, a shared findings server, SAML, SCIM, custom roles, signed evidence, the audit log chain and retention, audit export and SIEM push, and native Bitbucket (pull request review, fix pull requests). Free regardless: verifying evidence and the audit log, the Bitbucket Pipe, scans in Bitbucket Pipelines, Code Insights upload. [Teams and enterprise](/server-mode/#teams-and-enterprise)

## Not tested live

Tested only against stand-ins: Bitbucket, Jenkins, Azure Pipelines, GitLab CI, SAML and SCIM providers, Azure Entra ID sign-in, the Helm chart on a real cluster, the air-gapped bundle on an isolated network. The page for each says so.
