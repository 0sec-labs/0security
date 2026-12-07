---
title: Use Nuclei, ZAP or Strix with 0security
description: Run a dynamic scanner on your staging app, import its results, and triage and fix them in one list with the findings from your code.
---

Run Nuclei, ZAP or Strix against a running web app, then import the result file. The findings join your code findings in one list. 0security sends no requests in the import flow: you run the other tool, and 0security reads the file it wrote.

Test only systems you own or have written permission to test. Use staging, not production: dynamic scanners send real requests and can change data.

## Import Nuclei results

```bash
nuclei -u https://staging.example.com -jsonl-export nuclei.jsonl
0security findings import nuclei.jsonl
```

The JSON Lines file names the matched URL, CWE and severity. Nuclei's SARIF export (`-sarif-export`) also imports, but it names only the host, so prefer JSON Lines.

## Run Nuclei from 0security

Install Nuclei, then name the target and what you may test:

```bash
echo "staging.example.com" > scope.txt
0security scan --scanner nuclei --target-url https://staging.example.com --acknowledge-host staging.example.com --scope-file scope.txt
```

Nuclei sends the requests, not 0security. The run uses 10 requests per second by default (`--rate-limit`, 1 to 150), skips intrusive, dos and fuzz templates, and turns off out-of-band callbacks. See [scan](/commands/#scan) for all flags and refusals.

## Import ZAP results

Add a report job with the `sarif-json` template to your automation plan:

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

Strix writes `findings.sarif` in each run folder under `strix_runs`:

```bash
strix -n --target https://staging.example.com
0security findings import strix_runs/<run-name>/findings.sarif
```

The file has no exploit script. 0security stores the proof-of-concept description as evidence and skips Strix's coverage notes.

## Triage and fix

Imported findings are marked unverified. A web finding shows the method and URL where a code finding shows a file and line.

```bash
0security findings list
```

Set a triage state and fix it in code like any other finding. See [Findings](/findings/).

## What 0security keeps

Each finding keeps the tool name, rule id, CWE, severity, method, URL and any proof text. Importing the same file twice changes nothing. Credentials in a URL, URL fragments and non-http(s) addresses are dropped, and secret-looking query values are replaced with `REDACTED`.

## Limits

0security does not re-test imported findings or check that the tool was pointed at your app. The ZAP and Strix formats are read from their documented output and have not been checked against a live ZAP run. Nuclei was run against a local test server.
