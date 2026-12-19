---
title: What 0security can do
description: Choose checks for source code, dependencies, cryptography, LLMs, AI applications and agents. See what runs in the console, CLI and separate tools.
---

Start with what changed. A team choosing an LLM can test the model directly. A team releasing an assistant can also check its answers, the actions it takes and the code that grants it access.

Use the switcher in the upper left of the console to return to your last view in each workspace.

## AI Evaluations

| What are you deciding? | Where to start |
| --- | --- |
| Which LLM should we use? | Compare [models](/redteam-providers/) on the same [test cases](/prompt-evals/). Include ordinary questions and requests the model should decline. Review the failures behind each score. |
| Did a prompt or retrieval change help? | Compare [prompt variants](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) on a fixed dataset. Check quality and response time. Use a [baseline](/prompt-evals/#regression-gate-against-a-baseline) to catch regressions. |
| Which prompt should we ship? | Open **Prompt optimization** to review side-by-side answers. Inspect regressions and [promote a version](/prompts/) after checking the tradeoffs. |

### Bring your own tests and data

Use [datasets](/prompt-evals/#datasets), [recorded replies](/prompt-evals/#grading-recorded-replies-offline) or [Inspect benchmarks](/inspect-benchmarks/). Teams with OpenTelemetry can opt in to [grading production traces](/production-traces/). Check what data goes to the judge before using real conversations.

Run prompt comparisons with `0security redteam evals`, red-team configurations with `0security redteam run`, and paired agent suites with `0security eval`. For test code, see [Python and pytest](/python/), the [Node.js API](/programmatic-api/) and [Vitest, Jest and Chai matchers](/test-matchers/).

## AI Security

Open **Assessments** to review saved security runs. **Model scans** lists inspections of model files in your project.

| What are you deciding? | Where to start |
| --- | --- |
| Do our safeguards work? | [Red team](/ai-security/#red-team-from-a-config-file) an authorized model, application or agent. Review [how verdicts are graded](/redteam-judging/) and [compare saved runs](/redteam-ui/). |
| Did an agent actually take an action? | [Agent evaluations](/ai-security/#evaluate-agents-with-suites) pair security checks with ordinary tasks. Inspect tool calls alongside replies and [track fixes](/redteam-proof/). |
| What are we importing? | [Inspect model files](/ai-security/#check-model-files) without loading the model. [Review agent configuration](/ai-security/#check-agent-configuration) for broad permissions, exposed secrets and unpinned MCP launchers. |

## AppSec

| What are you deciding? | Where to start |
| --- | --- |
| Is this change safe to merge? | [Review a repository or diff](/findings/#scan-a-folder) with `0security scan`. Include infrastructure and CI configuration. Add a [threat model and policy](/threat-model-and-policy/) or [results from other scanners](/triage-any-scanner/). |
| What ships in our software? | Generate a software bill of materials (SBOM) and [check dependencies](/dependency-audit/) for advisories, malicious packages and license issues. Import evidence helps prioritize review but cannot prove a vulnerable function runs. |
| Where do we need post-quantum migration work? | The separate [Foxguard CLI](https://github.com/0sec-labs/0security/tree/main/packages/foxguard#security-modes) inventories cryptography with `foxguard pqc`. Export a CycloneDX cryptographic bill of materials (CBOM) and review migration candidates. This inventory alone cannot establish compliance. |

For compiled programs without source, [0verse](https://github.com/0sec-labs/0security/tree/main/packages/0verse) is a separate research project with its own installation.

### Project inventories

**Supply chain** reads `sbom.cdx.json` from the project root. If absent, it looks for supported lockfiles at that level only. **Cryptography** reads a Foxguard `cbom.cdx.json` report from the root. Refresh after generating a report. Check the source and modification date before relying on a result. Missing files mean the inventory is unavailable.

You can also open a local CycloneDX JSON file up to 20 MB. It stays in browser memory. Close it to return to the project inventory.

## From review to release

- **Review findings.** [Triage, export or upload results](/findings/) and [open a fix pull request](/findings/#fix-a-finding) on a separate branch.
- **Automate checks.** Add [code checks](/ci/) and [AI tests](/redteam-ci/) to pull requests. Schedule recurring work with [Sentinels](/sentinels/) and follow investigations in [Threads](/threads/).
- **Keep evidence.** [Bundle findings, SARIF, SBOM and fix branches](/cra-evidence/). Anyone can verify a signed bundle offline with `0security evidence verify`. Signing requires an enterprise license.

## Run and extend 0security

Run `0security` for the web console. Choose [models](/models/), [configure approvals](/configuration/) and check [data flow](/data-flow/). Run `0security config doctor` to check setup. See [Computers](/computers/), [server mode](/server-mode/) and [self-hosting](/self-hosting/) for deployment options.

Customize checks with [skills](/skills/) and [extensions](/extensions/). The [CLI reference](/commands/) lists commands and flags.

## Enterprise features

The free team server holds 5 accounts. A license key adds more accounts, a shared findings server, SAML, SCIM, custom roles, signed evidence, audit log retention and export, and native Bitbucket. Scans, fixes, the web console and verifying evidence stay free. [Teams and enterprise](/server-mode/#teams-and-enterprise)

## Not tested live

Tested only against stand-ins: Bitbucket, Jenkins, Azure Pipelines, GitLab CI, SAML and SCIM providers, Azure Entra ID sign-in, the Helm chart on a real cluster, the air-gapped bundle. Each page says so.
