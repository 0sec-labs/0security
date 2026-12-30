---
title: What 0security can do
description: 0security is an open-source CLI and web console for testing AI applications and reviewing code for security issues.
tableOfContents:
  maxHeadingLevel: 2
---

- **Compare prompts and [models](/redteam-providers/)** on the same [test cases](/datasets/). Track quality, latency and cost.
- **Test an agent** to see whether it [uses tools or accesses data](/ai-security/#evaluate-agents-with-suites) outside its permissions.
- **Review code and dependencies** in a [repository](/scan-code/) or [pull request](/ci/).
- **Verify a fix** with your own [tests](/finding-fixes/#fix-a-finding). Rerun them in [CI](/redteam-ci/).

:::tip[Get started]
[Compare saved replies](/ai-evals/#run-a-test-offline) without an API key or [scan a folder](/scan-code/#scan-a-folder) with a configured model.
:::

## AI Evals

The [offline example](/prompt-evals/#try-the-offline-example) compares two prompts on two cases. Only the second prompt gets both right.

| Case | Original prompt | Revised prompt |
| --- | --- | --- |
| Duplicate charge | Billing ✓ | Billing ✓ |
| Password reset | Billing ✗ | Access ✓ |

[Compare runs](/eval-results/) to see which cases changed. [Generate prompt variants](/eval-generation/#compare-prompt-variants) and test them before you [publish a version](/prompts/).

### Bring your own tests and data

Use [recorded replies](/eval-results/#grading-recorded-replies-offline), [Inspect benchmarks](/inspect-benchmarks/) or [production traces](/production-traces/). Check what data you send to the judge.

Write tests in [Python or pytest](/python/), [Node.js](/programmatic-api/), [Vitest, Jest or Chai](/test-matchers/).

## AI Security

- [Assess an app](/ai-security/#red-team-from-a-config-file) you have permission to test. [Review results](/redteam-ui/), [check verdicts](/redteam-judging/) and [verify fixes](/redteam-proof/).
- [Check agent settings](/ai-security/#check-agent-configuration) for exposed secrets and risky permissions.
- [Inspect model files](/ai-security/#check-model-files) without loading the model.

<span id="appsec"></span>

## Code Security

[Scan code](/scan-code/) against your [policies](/threat-model-and-policy/) or [import another scanner’s findings](/triage-any-scanner/). [Audit dependencies](/dependency-audit/) for advisories and license issues. A package match alone doesn’t prove your code calls the affected function.

### Project inventories

Open **Supply chain** for lockfiles or `sbom.cdx.json`. **Cryptography** reads `cbom.cdx.json` from [Foxguard](https://github.com/0sec-labs/foxguard#security-modes). Keep both files in the project root and refresh after generation.

**Local file** opens CycloneDX JSON up to 20 MB in your browser. Close it to return to the project inventory.

## From review to release

[Triage findings](/findings/), [propose fixes](/finding-fixes/) and [schedule reviews](/sentinels/). Follow the investigation in [Conversations](/threads/). [Export evidence](/cra-evidence/) for offline verification. Signing requires an enterprise license.

## Run and extend 0security

- **Configure** [models](/models/) and [approvals](/configuration/). Review [data flow](/data-flow/) before connecting services.
- **Deploy** on [another environment](/environments/) or [your own servers](/self-hosting/).
- **Extend** the [CLI](/commands/) with [skills](/skills/) and [extensions](/extensions/). For binary research, install [0verse](https://github.com/0sec-labs/0security/tree/main/packages/0verse) separately.

## Enterprise features

The free [team server](/server-mode/#teams-and-enterprise) supports five accounts. A license adds more accounts, SAML, SCIM, custom roles, audit log retention and export, a shared findings server, signed evidence and native Bitbucket support.

### Not tested live

Tests used stand-ins for Bitbucket, Jenkins, Azure Pipelines, GitLab CI, SAML, SCIM, Entra ID, Helm on a real cluster and the air-gapped bundle.
