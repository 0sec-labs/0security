---
title: What 0security can do
description: Compare AI outputs, inspect model files, and review code in the 0security console.
---

Choose a workspace for the task you want to run. To open the console, run this command.

```sh
0security
```

Switch workspaces from the top-left corner. Each workspace opens to the view you last used there.

## AI Testing

- **Choose a model.** Compare [models](/redteam-providers/) on the same [test cases](/prompt-evals/). Include normal questions and requests the model should decline. Inspect failures behind each score.
- **Check a prompt or retrieval change.** Compare [prompt variants](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) on a fixed dataset. Measure quality and response time, and [use a baseline](/prompt-evals/#regression-gate-against-a-baseline) to catch regressions.
- **Choose a version to ship.** Open **Prompt optimization**. Compare answers and check regressions before you [promote a version](/prompts/).

### Bring your own tests and data

Run an evaluation with [datasets](/prompt-evals/#datasets), [recorded replies](/prompt-evals/#grading-recorded-replies-offline) or [Inspect benchmarks](/inspect-benchmarks/). If you use OpenTelemetry, you can opt in to [grading production traces](/production-traces/). Check what data goes to the judge before you use real conversations.

Run prompt comparisons with `0security redteam evals`, red-team configurations with `0security redteam run`, and paired agent suites with `0security eval`. For test code, see [Python and pytest](/python/), the [Node.js API](/programmatic-api/) and [Vitest, Jest and Chai matchers](/test-matchers/).

## AI Security

Open **Assessments** to review saved security runs. **Model scans** lists inspections of model files in your project.

| What are you deciding? | Where to start |
| --- | --- |
| Do our safeguards work? | [Red team](/ai-security/#red-team-from-a-config-file) an authorized model, application or agent. Review [how verdicts are graded](/redteam-judging/) and [compare saved runs](/redteam-ui/). |
| Did an agent actually take an action? | [Agent evaluations](/ai-security/#evaluate-agents-with-suites) pair security checks with ordinary tasks. Inspect tool calls alongside replies and [track fixes](/redteam-proof/). |
| What are we importing? | [Inspect model files](/ai-security/#check-model-files) without loading the model. [Review agent configuration](/ai-security/#check-agent-configuration) for broad permissions, exposed secrets and unpinned MCP launchers. |

<span id="appsec"></span>

## Code Security

| What are you deciding? | Where to start |
| --- | --- |
| Is this change safe to merge? | [Review a repository or diff](/findings/#scan-a-folder) with `0security scan`. Include infrastructure and CI configuration. Add a [threat model and policy](/threat-model-and-policy/) or [results from other scanners](/triage-any-scanner/). |
| What ships in our software? | Generate a software bill of materials (SBOM) and [check dependencies](/dependency-audit/) for advisories, malicious packages and license issues. Import evidence helps prioritize review but cannot prove a vulnerable function runs. |
| Where do we need post-quantum migration work? | The separate [Foxguard CLI](https://github.com/0sec-labs/foxguard#security-modes) inventories cryptography with `foxguard pqc`. Export a CycloneDX cryptographic bill of materials (CBOM) and review migration candidates. This inventory alone cannot establish compliance. |

For compiled programs without source, [0verse](https://github.com/0sec-labs/0security/tree/main/packages/0verse) is a separate research project with its own installation.

### Project inventories

- **Supply chain** reads `sbom.cdx.json` at the project root or looks for supported lockfiles at that level.
- **Cryptography** reads a Foxguard `cbom.cdx.json` from the project root.
- **Local file** opens a CycloneDX JSON file up to 20 MB in browser memory. Close the file to return to the project inventory.

After you generate a report, refresh the inventory. Check the report’s source and modification date. If the inventory is unavailable, check that its input files exist.

## From review to release

- **Review findings.** [Triage, export or upload results](/findings/) and [open a fix pull request](/findings/#fix-a-finding) on a separate branch.
- **Automate checks.** Add [code checks](/ci/) and [AI tests](/redteam-ci/) to pull requests. Schedule recurring work in [Automations](/sentinels/) and follow investigations in [Conversations](/threads/).
- **Keep evidence.** [Bundle findings, SARIF, SBOM and fix branches](/cra-evidence/). Anyone can verify a signed bundle offline with `0security evidence verify`. Signing requires an enterprise license.

## Run and extend 0security

- **Set up.** Choose [models](/models/), [configure approvals](/configuration/) and review [data flow](/data-flow/).
- **Deploy.** See [Computers](/computers/), [server mode](/server-mode/) and [self-hosting](/self-hosting/).
- **Customize.** Add [skills](/skills/) and [extensions](/extensions/), or look up commands and flags in the [CLI reference](/commands/).

Check your setup from the terminal.

```sh
0security config doctor
```

## Enterprise features

- **Free** includes a team server with up to 5 accounts, scans, fixes, the web console and evidence verification.
- **Licensed** adds accounts, a shared findings server, SAML, SCIM, custom roles, signed evidence, audit log retention and export, and native Bitbucket.

See [teams and enterprise](/server-mode/#teams-and-enterprise).

## Not tested live

Tested only against stand-ins: Bitbucket, Jenkins, Azure Pipelines, GitLab CI, SAML and SCIM providers, Azure Entra ID sign-in, the Helm chart on a real cluster, the air-gapped bundle. Each page says so.
