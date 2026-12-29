---
title: Findings
description: Review a finding, check the evidence and decide what to fix.
tableOfContents:
  maxHeadingLevel: 2
---

## Review findings in the app

1. Open **Findings → Needs review**.
2. Select a finding. Compare the evidence with the file and line in **Code location**.
3. If you need more context, open the source conversation.

To review results in the terminal, replace `3f2a` with your finding ID.

```bash
0security findings --severity high --triage new
0security findings show 3f2a
```

## Choose an action

- **Verify in a conversation** if you’re unsure the issue is real. [Check the evidence](/finding-evidence/).
- **Fix in a conversation** to prepare a change. [Run tests before review](/finding-fixes/).
- **Accept** to record a risk or **Dismiss** to set it aside.

Use **Undo** to reset a [triage decision](/finding-triage/#triage-a-finding). Findings with the same fingerprint share that decision.

## Review the fix

Open **Fix** to see the diff, test results and pull request. Select **Refresh CI** for the latest checks.

## Share results

Select findings and choose **Export**. Check the report for source code and secrets before sharing it.

[Export formats](/finding-reports/#export-and-share) · [Import results](/finding-reports/)

<!-- Preserve links to sections that moved to dedicated guides. -->
<div class="moved-sections" data-pagefind-ignore>
  <a id="list-and-inspect-findings" href="/finding-triage/#list-and-inspect-findings">List and inspect findings</a>
  <a id="rank-findings-by-what-matters-to-you" href="/finding-triage/#rank-findings-by-what-matters-to-you">Rank findings by what matters to you</a>
  <a id="finding-categories" href="/finding-triage/#finding-categories">Finding categories</a>
  <a id="triage-a-finding" href="/finding-triage/#triage-a-finding">Triage a finding</a>
  <a id="accept-a-risk" href="/finding-triage/#accept-a-risk">Accept a risk</a>
  <a id="verified-and-not-verified" href="/finding-evidence/#verified-and-not-verified">Verified and Not verified</a>
  <a id="a-finding-cited-at-the-wrong-lines" href="/finding-evidence/#a-finding-cited-at-the-wrong-lines">A finding cited at the wrong lines</a>
  <a id="proof-by-reproduction" href="/finding-evidence/#proof-by-reproduction">Proof by reproduction</a>
  <a id="reproduce-a-path-traversal-locally" href="/finding-evidence/#reproduce-a-path-traversal-locally">Reproduce a path traversal locally</a>
  <a id="executed-proof-of-concept" href="/finding-evidence/#executed-proof-of-concept">Executed proof of concept</a>
  <a id="scan-a-folder" href="/scan-code/#scan-a-folder">Scan a folder</a>
  <a id="large-repositories" href="/scan-code/#large-repositories">Large repositories</a>
  <a id="entry-point-matchers" href="/scan-batches/#entry-point-matchers">Entry-point matchers</a>
  <a id="more-scan-options" href="/scan-batches/#more-scan-options">More scan options</a>
  <a id="running-batches-in-parallel" href="/scan-batches/#running-batches-in-parallel">Running batches in parallel</a>
  <a id="several-workers-one-budget-one-provider-quota" href="/scan-batches/#several-workers-one-budget-one-provider-quota">Several workers: one budget, one provider quota</a>
  <a id="workers-in-other-processes-or-on-other-machines---join" href="/scan-batches/#workers-in-other-processes-or-on-other-machines---join">Workers in other processes or on other machines (--join)</a>
  <a id="read-the-json-report" href="/finding-reports/#read-the-json-report">Read the JSON report</a>
  <a id="label-findings-by-declared-scope" href="/scan-code/#label-findings-by-declared-scope">Label findings by declared scope</a>
  <a id="plan-a-cryptography-migration" href="/scan-code/#plan-a-cryptography-migration">Plan a cryptography migration</a>
  <a id="scan-a-built-artifact" href="/scan-code/#scan-a-built-artifact">Scan a built artifact</a>
  <a id="scan-in-ci" href="/scan-code/#scan-in-ci">Scan in CI</a>
  <a id="import-findings-from-another-scanner" href="/finding-reports/#import-findings-from-another-scanner">Import findings from another scanner</a>
  <a id="migrate-from-sonarqube" href="/finding-reports/#migrate-from-sonarqube">Migrate from SonarQube</a>
  <a id="dependencies" href="/dependency-audit/">Dependencies</a>
  <a id="ai-written-code-and-invented-packages" href="/dependency-audit/#check-for-advisories-and-malicious-packages">AI-written code and invented packages</a>
  <a id="check-findings-for-false-positives" href="/finding-evidence/#check-findings-for-false-positives">Check findings for false positives</a>
  <a id="replay-a-finding-against-a-running-preview" href="/finding-evidence/#replay-a-finding-against-a-running-preview">Replay a finding against a running preview</a>
  <a id="fix-a-finding" href="/finding-fixes/#fix-a-finding">Fix a finding</a>
  <a id="check-a-kubernetes-fix" href="/finding-fixes/#check-a-kubernetes-fix">Check a Kubernetes fix</a>
  <a id="verified-fixes" href="/finding-fixes/#verified-fixes">Verified fixes</a>
  <a id="see-what-runs-cost" href="/finding-reports/#see-what-runs-cost">See what runs cost</a>
  <a id="export-and-share" href="/finding-reports/#export-and-share">Export and share</a>
  <a id="judge-findings-by-hand" href="/finding-reports/#judge-findings-by-hand">Judge findings by hand</a>
  <a id="limits" href="/findings/#choose-an-action">Limits</a>
</div>
