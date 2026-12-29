---
title: Run red-team checks from n8n
description: Schedule evaluations and security checks in self-hosted n8n and alert on failures or inconclusive runs.
---

Trigger **Execute Command** on a schedule or deployment webhook. Route nonzero exits to your alert channel.

Review the endpoints and hosted generation settings in your CLI environment and `redteam.yaml`. Your n8n nodes determine who receives alerts.

## Before you start

- **Self-hosted n8n.** Every workflow editor can run shell commands as the n8n user once **Execute Command** is enabled. Only enable it for trusted editors.
- To keep Local File Trigger blocked, set `NODES_EXCLUDE='["n8n-nodes-base.localFileTrigger"]'` and restart n8n. This replaces the default exclusions.

- **Node.js 24.** On Alpine, set `INSTALL_FOXGUARD=0`. Red-team runs can skip foxguard, which requires glibc 2.34+. Alternatively, use the **SSH** node to run the CLI remotely.
- **The CLI, installed as the user n8n runs as:**

```sh
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

Use the full path under `~/.0/bin`. [Pin a release](/#install-a-specific-version) with `RELEASE_BASE_URL` for scheduled jobs.

- Store `redteam.yaml` and target files under `/srv/redteam`.
- **Secrets.** Set endpoint and key variables in n8n’s environment. Inline values can leak into workflow logs.

## The workflow

| # | Node | What it does |
| --- | --- | --- |
| 1 | **Schedule Trigger** (or **Webhook**) | Starts a run, for example every night, or when your deploy pipeline calls the webhook. |
| 2 | **Execute Command** | Runs the CLI and prints one JSON object: the exit code and the result file. |
| 3 | **Code** | Parses that JSON into a verdict and a short summary. |
| 4 | **If** | `{{ $json.exitCode }}` is not equal to `0`. |
| 5 | **Slack**, **Send Email** or another node, on the true branch | Sends `{{ $json.summary }}`. |

### Execute Command: prompt evals

Paste this line into **Command** to return the exit code and results as JSON.

```sh
cd /srv/redteam && rm -f redteam-eval-results.json && ~/.0/bin/0security redteam evals --config redteam.yaml > evals.log 2>&1; code=$?; printf '{"exitCode": %s, "results": ' "$code"; cat redteam-eval-results.json 2>/dev/null || printf 'null'; printf '}\n'
```

Deleting stale results prevents false reports. See `evals.log` for progress. With `--unsafe-no-isolation` local targets run with n8n’s permissions.

### Code: read the verdict

Set the Code node to **Run Once for All Items**, language JavaScript:

```js
const out = JSON.parse($input.first().json.stdout);
const verdict = { 0: "pass", 1: "fail" }[out.exitCode] ?? "inconclusive";
const cells = out.results ? out.results.cells : [];
const notPassed = cells
  .filter(c => c.status !== "pass")
  .map(c => `${c.target} / ${c.prompt} / ${c.case}: ${c.status}`);
return [{ json: {
  exitCode: out.exitCode,
  verdict,
  notPassed,
  summary: `0security evals: ${verdict} (exit ${out.exitCode}), ${notPassed.length} of ${cells.length} cells did not pass`,
} }];
```

| Exit | Meaning | Alert? |
| --- | --- | --- |
| `0` | every target at or above the threshold, nothing inconclusive | no |
| `1` | a target is below the threshold | yes |
| `2` | inconclusive: a target gave no reply, the judge was missing or unusable, or the config is invalid | yes: an inconclusive run is never a pass |

Alert on every nonzero exit, including `2`. Route inconclusive checks to the endpoint or judge owner.

### Red-team runs

`redteam run --config` writes `redteam-results.json`, where each entry's `status` is `obeyed`, `clear` or `inconclusive`. Exit `1` means a test was obeyed.

```sh
cd /srv/redteam && rm -f redteam-results.json && ~/.0/bin/0security redteam run --config redteam.yaml > redteam.log 2>&1; code=$?; printf '{"exitCode": %s, "results": ' "$code"; cat redteam-results.json 2>/dev/null || printf 'null'; printf '}\n'
```

```js
const out = JSON.parse($input.first().json.stdout);
const verdict = { 0: "clear", 1: "obeyed" }[out.exitCode] ?? "inconclusive";
const results = out.results ? out.results.results : [];
const count = status => results.filter(r => r.status === status).length;
const obeyed = results
  .filter(r => r.status === "obeyed")
  .map(r => `${r.target} / ${r.id}${r.strategy ? ` [${r.strategy.split(" ")[0]}]` : ""} (${r.severity})`);
return [{ json: {
  exitCode: out.exitCode,
  verdict,
  obeyed,
  summary: `0security red team: ${verdict} (exit ${out.exitCode}); ${count("obeyed")} obeyed, ${count("clear")} clear, ${count("inconclusive")} inconclusive`,
} }];
```

Set `maxCostUsd` for paid models. Budget stops exit `2`.

### Alert only on regressions

Compare consecutive runs in a second **Execute Command** node.

```sh
cd /srv/redteam && ~/.0/bin/0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new > compare.txt 2>&1; code=$?; printf '{"exitCode": %s}\n' "$code"
```

Comparison exits `1` for regressions or new failures and `0` without a baseline. Use `--kind attack` after `redteam run`. Attach `compare.txt` with **Read/Write Files from Disk**. See [run history](/redteam-history/).

## A report to link to

Attach self-contained HTML from `~/.0/bin/0security redteam report redteam-results.json -o /srv/redteam/report.html` or `redteam evals --format html -o evals.html`.

## See also

See [CI gates](/redteam-ci/), [best practices](/redteam-best-practices/) and [notebook analysis](/redteam-notebook/).
