---
title: Run red-team checks from n8n
description: Schedule prompt evals and red-team runs from a self-hosted n8n workflow with the Execute Command node, and send an alert when the exit code says a check failed or was inconclusive.
---

An n8n workflow can run `0security redteam evals` or `redteam run --config` on a schedule, or when a webhook fires after a deploy, and alert you when a check fails. The workflow runs the CLI with the **Execute Command** node, reads the exit code and the JSON result file, and sends the alert with any n8n node you like (Slack, e-mail, a ticket).

Nothing in this setup contacts a 0security service. The CLI talks only to the targets, judge and attacker named in your `redteam.yaml`; the alert goes where your own n8n nodes send it.

## Before you start

- **Self-hosted n8n.** The Execute Command node runs a shell command on the machine n8n runs on, so it exists only in self-hosted n8n.
- **The Execute Command node is blocked by default.** n8n leaves it out unless you change `NODES_EXCLUDE`. Setting the variable replaces n8n's default list, so to allow only Execute Command and keep the Local File Trigger blocked, set `NODES_EXCLUDE='["n8n-nodes-base.localFileTrigger"]'` and restart n8n. Anyone who can edit workflows can then run commands as the n8n user: only do this on an instance where every editor may do that.
- **Node.js 24 on the n8n host.** `0security` is a Node.js 24 package. The install script also adds the foxguard scanner, which needs glibc 2.34 or newer and is not used by red-team runs: on the Alpine-based official n8n Docker image, install with `INSTALL_FOXGUARD=0` (and Node.js 24 if the image has an older one). Or run 0security on a separate machine and call it with n8n's **SSH** node using the same command as below.
- **The CLI, installed as the user n8n runs as:**

```sh
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

It installs to `~/.0/bin`. n8n's command environment may not have that on its `PATH`, so the commands below use the full path. Pin a version with `RELEASE_BASE_URL` (see [install a specific version](/#install-a-specific-version)) so a scheduled job does not change under you.

- **A folder for the config,** such as `/srv/redteam`, holding `redteam.yaml` and whatever its targets need. Runs are saved in `.redteam/runs/` there, so keep it between executions.
- **Keys in the environment.** The config holds only names of environment variables (`endpointEnv: CHAT_BASE_URL`, `ZERO_JUDGE_URL` and so on). Set them in the environment n8n starts with, not in the command text, so they do not show up in the workflow or its execution log.

## The workflow

| # | Node | What it does |
| --- | --- | --- |
| 1 | **Schedule Trigger** (or **Webhook**) | Starts a run, for example every night, or when your deploy pipeline calls the webhook. |
| 2 | **Execute Command** | Runs the CLI and prints one JSON object: the exit code and the result file. |
| 3 | **Code** | Parses that JSON into a verdict and a short summary. |
| 4 | **If** | `{{ $json.exitCode }}` is not equal to `0`. |
| 5 | **Slack**, **Send Email** or another node, on the true branch | Sends `{{ $json.summary }}`. |

### Execute Command: prompt evals

The Execute Command node treats a non-zero exit as a node error and stops the workflow. A failed check is a result you want to route, not a crash, so the command catches the exit code and prints it, together with the result file, as one JSON object. Put it on one line in the node's **Command** field:

```sh
cd /srv/redteam && rm -f redteam-eval-results.json && ~/.0/bin/0security redteam evals --config redteam.yaml > evals.log 2>&1; code=$?; printf '{"exitCode": %s, "results": ' "$code"; cat redteam-eval-results.json 2>/dev/null || printf 'null'; printf '}\n'
```

- `rm -f` first, so a run that stops before writing results (an invalid config, exit `2`) never reports the previous run's file; `results` is then `null`.
- The progress log goes to `evals.log` in the folder, so stdout stays valid JSON.
- Add `--unsafe-no-isolation` only when the config has a `command` or `script` target; it runs on the n8n host with the n8n user's access.
- The node's own errors (the CLI not found, the folder missing) still fail the node, which is what you want.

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

Alert on any non-zero exit. If you route `2` to a different channel (for example to whoever owns the endpoint or the judge), keep it alerting: a target that stopped answering looks the same as a target that was never tested.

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

Set `maxCostUsd` in the config for a scheduled run against a paid model, so a large selection cannot run up a bill unnoticed; a run stopped by the budget exits `2`.

### Alert only on regressions

A nightly run against a model that sometimes fails one known case alerts every night. To alert only when something got worse, add a second Execute Command node after the run that compares it with the one before:

```sh
cd /srv/redteam && ~/.0/bin/0security redteam history compare previous latest --kind eval --config redteam.yaml --fail-on-new > compare.txt 2>&1; code=$?; printf '{"exitCode": %s}\n' "$code"
```

It exits `1` when a test that passed in the previous run now fails, or a new test fails, and `0` when there is no earlier run. Use `--kind attack` after `redteam run`. Send `compare.txt` with a **Read/Write Files from Disk** node, or the result file, if the alert should carry details. See [run history](/redteam-history/).

## A report to link to

Add `~/.0/bin/0security redteam report redteam-results.json -o /srv/redteam/report.html` after a red-team run to write one self-contained HTML file (no scripts, no external requests). Attach it to the alert or serve the folder from a host your team can reach. `redteam evals --format html -o evals.html` does the same for prompt evals.

## See also

- [Red-team CI gate](/redteam-ci/): the same checks in a pipeline, with JUnit output.
- [Red-team best practices](/redteam-best-practices/): what to put in the config before you schedule it.
- [Red team from a notebook](/redteam-notebook/): explore the result files with pandas.
