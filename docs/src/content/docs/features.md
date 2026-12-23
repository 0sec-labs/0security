---
title: What 0security can do
description: Compare AI outputs, inspect model files, and review code in the 0security console.
---

Run `0security` and choose a workspace.

## AI Testing

- Compare [models](/redteam-providers/) on the same [test cases](/prompt-evals/).
- Measure quality and latency against a [baseline](/prompt-evals/#regression-gate-against-a-baseline).
- Review [prompt variants](/prompt-evals/#suggesting-prompt-variants-with-your-own-model) in **Prompt optimization** before you [promote a version](/prompts/).

### Bring your own tests and data

Use [datasets](/prompt-evals/#datasets), [recorded replies](/prompt-evals/#grading-recorded-replies-offline) or [Inspect benchmarks](/inspect-benchmarks/). Before [grading OpenTelemetry traces](/production-traces/), check which data the judge receives.

Write tests with [Python and pytest](/python/), [Node.js](/programmatic-api/) or [Vitest, Jest and Chai](/test-matchers/).

## AI Security

- [Test an authorized app](/ai-security/#red-team-from-a-config-file). Open **Assessments** to [compare runs](/redteam-ui/) and [check verdicts](/redteam-judging/).
- [Evaluate agent actions](/ai-security/#evaluate-agents-with-suites) and [verify fixes](/redteam-proof/).
- [Inspect model files](/ai-security/#check-model-files) without loading them. Review results in **Model scans**.
- [Check agent permissions, secrets and MCP launchers](/ai-security/#check-agent-configuration).

<details>
<summary>Choose a CLI command</summary>

- `0security redteam evals` compares prompts.
- `0security redteam run` runs a red-team config.
- `0security eval` runs paired agent suites.

</details>

<span id="appsec"></span>

## Code Security

- [Review code](/scan-code/#scan-a-folder) with `0security scan`. Add a [threat model and policy](/threat-model-and-policy/) or [other scanners’ findings](/triage-any-scanner/).
- [Check dependencies](/dependency-audit/) for advisories, malicious packages and license issues. An import alone doesn’t prove a vulnerable function runs.
- Inventory cryptography with [Foxguard](https://github.com/0sec-labs/foxguard#security-modes). Run `foxguard pqc` to review migration candidates and export a CycloneDX CBOM. An inventory alone cannot establish compliance.

For binary research, install [0verse](https://github.com/0sec-labs/0security/tree/main/packages/0verse) separately.

### Project inventories

- **Supply chain** reads `sbom.cdx.json` or supported lockfiles at the project root.
- **Cryptography** reads a Foxguard `cbom.cdx.json` from the project root.
- **Local file** opens a CycloneDX JSON file up to 20 MB in browser memory. Close the file to return to the project inventory.

Refresh after generation. For missing or stale reports, check input paths and dates.

## From review to release

- [Triage, export or upload results](/findings/) and [open a fix pull request](/finding-fixes/#fix-a-finding) on a separate branch.
- Add [code checks](/ci/) and [AI tests](/redteam-ci/) to pull requests. Schedule recurring work in [Automations](/sentinels/) and follow investigations in [Conversations](/threads/).
- [Bundle findings, SARIF, SBOM and fix branches](/cra-evidence/). Verify offline with `0security evidence verify`. Signing requires an enterprise license.

## Run and extend 0security

- **Set up.** Choose [models](/models/), [configure approvals](/configuration/) and review [data flow](/data-flow/).
- **Deploy.** See [Computers](/computers/), [server mode](/server-mode/) and [self-hosting](/self-hosting/).
- **Customize.** Add [skills](/skills/) and [extensions](/extensions/), or look up commands and flags in the [CLI reference](/commands/).

```sh
0security config doctor
```

## Enterprise features

- **Free** includes a team server with up to 5 accounts, scans, fixes, the web console and evidence verification.
- **Licensed** adds accounts, a shared findings server, SAML, SCIM, custom roles, signed evidence, audit log retention and export, and native Bitbucket.

See [teams and enterprise](/server-mode/#teams-and-enterprise).

## Not tested live

Tests used stand-ins for Bitbucket, Jenkins, Azure Pipelines, GitLab CI, SAML and SCIM providers, Azure Entra ID sign-in, Helm on a real cluster, and the air-gapped bundle.
