---
title: Use Nuclei, ZAP or Strix with 0security
description: Run or import Nuclei, ZAP or Strix results and triage them with your other findings.
---

Use staging because these scanners send real requests. Test only systems you own or have written permission to test.

## Import Nuclei results

```bash
nuclei -u https://staging.example.com -jsonl-export nuclei.jsonl
0security findings import nuclei.jsonl
```

SARIF export (`-sarif-export`) also imports but names only the host.

## Run Nuclei from 0security

```bash
echo "staging.example.com" > scope.txt
0security scan --scanner nuclei --target-url https://staging.example.com --acknowledge-host staging.example.com --scope-file scope.txt
```

Findings are saved for triage as unverified imports. Defaults: 10 requests per second (`--rate-limit`, 1 to 150), no intrusive, dos or fuzz templates. Install Nuclei and its templates yourself. See [scan](/commands/#scan).

## Import ZAP results

Add a SARIF report job to your ZAP automation plan.

```yaml
jobs:
  - type: report
    parameters:
      template: sarif-json
      reportDir: .
      reportFile: zap.sarif
```

```bash
zap.sh -cmd -autorun plan.yaml
0security findings import zap.sarif
```

## Import Strix results

```bash
strix -n --target https://staging.example.com
0security findings import strix_runs/<run-name>/findings.sarif
```

## Triage and fix

[Review imported findings](/findings/) by method and URL. Reimports deduplicate. URLs omit credentials and fragments, mask likely secrets and require HTTP(S).

## Limits

Imports remain unverified. ZAP and Strix imports lack live testing.
