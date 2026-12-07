---
title: What 0 can do
description: Every command family in 0security with one line each and a link to where you use it.
---

0security covers code, dependencies and SBOM, AI apps and agents, infrastructure and CI configuration, and built artifacts. It triages findings, opens fix pull requests and produces evidence. Every flag is in the [CLI reference](/commands/).

- **Scan:** `0security scan` reviews a folder or repo; `--diff` reviews a branch's changes. [Scan a folder](/findings/#scan-a-folder). Add [dynamic scanners](/use-dynamic-scanners/), a [threat model and policies](/threat-model-and-policy/), a [dependency audit](/dependency-audit/) (`0security sbom`) or [AI security](/ai-security/) checks.
- **Triage:** `0security findings` lists, shows and triages. Import SARIF, Nuclei output and GitHub alerts; export or upload them. [Findings](/findings/)
- **Fix:** `findings fix` opens a pull request and never pushes to your base branch. [Fix a finding](/findings/#fix-a-finding)
- **Prove:** `findings evidence` bundles findings, SARIF, SBOM and fix branches; `--sign` signs (enterprise); `0security evidence verify` checks offline and is free. [Evidence](/cra-evidence/)
- **Automate:** [pull request checks](/ci/), [Sentinels](/sentinels/), [Threads](/threads/).
- **Extend:** [Skills](/skills/), [Extensions](/extensions/), [Models](/models/).
- **Configure:** `0security config` sets models, approvals, team and updates; `config doctor` checks setup. [Configuration](/configuration/)
- **Run anywhere:** run `0security` for the web console; use [Computers](/computers/), [Server mode](/server-mode/) or [Self-hosting](/self-hosting/). `DO_NOT_TRACK=1` stops every automatic call. [Data flow](/data-flow/)

## Enterprise features

The free team server holds 5 accounts. A license key adds more accounts, a shared findings server, SAML, SCIM, custom roles, signed evidence, audit log retention and export, and native Bitbucket. Scans, fixes, the web console and verifying evidence stay free. [Teams and enterprise](/server-mode/#teams-and-enterprise)

## Not tested live

Tested only against stand-ins: Bitbucket, Jenkins, Azure Pipelines, GitLab CI, SAML and SCIM providers, Azure Entra ID sign-in, the Helm chart on a real cluster, the air-gapped bundle. Each page says so.
