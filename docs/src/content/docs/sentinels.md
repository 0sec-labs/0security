---
title: Automations
description: Set up a profile, schedule recurring checks and review pull requests automatically.
---

A **profile** sets the folder, computer, model and skills. An **automation** defines the task. A **trigger** determines when it runs.

<a id="create-a-sentinel"></a>

## Create a profile

1. Run `0security` and open **Code Security → Automations**.
2. Select **Create profile**, or choose **New profile** under **Profile settings** if you already have profiles.
3. Name the profile, check the folder, computer and model, then select **Create profile**.

Schedules start disabled. Keep the engine running for triggers to fire.

<a id="automations"></a>

## Create an automation

1. On **Automations**, select **New automation**. Choose the **Profile**, then select **Create**.
2. Name the automation and enter its **Instructions**.
3. Under **Runs in**, choose **A new conversation** for each run or **Profile conversation** to keep the history together.
4. Select **Save**.

To set when the automation runs, select the profile in **Profile settings**, then add a [trigger](#triggers) under **Triggers**. You can also [configure a schedule from the terminal](#create-a-sentinel-with-a-schedule-from-the-terminal). Review the trigger before enabling it.

A proposed patch still needs your approval. See [how fixes are verified](/findings/#verified-and-not-verified).

<a id="work-with-a-sentinel"></a>

## Open the profile conversation

Select a profile under **Profile settings** to open its conversation. Its files include instructions (`AGENTS.md`), notes (`NOTES.md`), `handoffs/` and `reports/`.

Use **Pause** or **Resume** in the conversation menu to control the profile's schedules and triggers. You can still send messages while it is paused. If you change the model or skills, the next wake-up starts a fresh conversation.

### Review gate

Review and activate the profile before scheduled or polled runs. Changes to the model, skills or engine require another review. You can still send messages.

### Limits

The profile has shell access. An optional sandbox (SmolVM or Docker) and **Settings → Helpers → Ask before running commands** (off by default) limit it: [Configuration](/configuration/#ask-before-running-commands).

### Spend limits

Each profile and trigger can have a daily and monthly USD limit (UTC). Once spent, new unattended runs are refused and recorded with the reason.

```bash
0security sentinels set SENTINEL_ID --daily-budget 5 --monthly-budget 60
0security sentinels set SENTINEL_ID --daily-budget none
```

Your own messages and manual runs are never refused but count toward spend. A run can pass the limit it started under. **Settings → Usage** shows spend.

## Triggers

A schedule fires only while the app runs. There is no trigger for a branch push or a new finding.

| Trigger | Behavior |
| --- | --- |
| `schedule` | Every N minutes (5 or more), hourly, daily, weekdays, weekly or cron, in an IANA timezone (default UTC). |
| `manual` | Run it now. |
| `github-pr` | Polls open pull requests through the connected `gh` account, at least every 60 seconds. |
| `bitbucket-pr` | Bitbucket Cloud and Data Center pull requests. |
| `release` | A published GitHub release, or a pushed tag with a prefix such as `v`. |
| `check-completed` | A finished check run or suite. |
| `deployment-status` | A GitHub `deployment_status` webhook event matching a repository, optional environment, and state. |
| `webhook` | A signed call from another system. Server mode only. |

### GitHub pull request trigger

```bash
0security sentinels set <sentinel> --trigger add --automation <automation> --kind github-pr --repo owner/name --comment --include-forks
0security sentinels set <sentinel> --trigger check <trigger>   # poll now
```

- A new trigger is off; turn it on after review (`--trigger enable <trigger> --yes`). The first poll only records open pull requests. Without a signed-in `gh`, the trigger shows blocked.
- A new commit replaces a waiting older turn. Reviews run one at a time. Drafts are reviewed once marked ready.
- The run gets the diff through `gh pr diff` as untrusted data. 0 never checks out or executes the pull request branch.
- Changing a trigger's repository, branch or options turns it off. Turning on comments or forks needs fresh approval.

A run posts nothing to GitHub by default.

- `--comment`: one summary comment with commit, and each finding's severity, title and repository-relative location. No proof-of-concept steps, evidence or local paths. Findings with a fix also get inline suggestions (at most 10 per run, none on forks). Comments appear as the `gh` account's user.
- `--include-forks`: fork pull requests are skipped without it, and marked untrusted with it.

Because the pull request is untrusted and the run has shell access:

- The shell gets an allowlisted environment; provider keys and tokens are removed. `ZERO_BASH_ENV_ALLOW` adds comma-separated names; `ZERO_BASH_ENV_PASSTHROUGH_ALL=1` turns the allowlist off.
- The run uses the container sandbox if enabled; otherwise it runs on the host and the profile detail says so.
- On a Linux KVM host, `ZERO_SANDBOX_BACKEND=smolvm` runs verification steps in an offline microVM, or fails them. See [Linux microVM profile](/linux-microvm/).

#### Faster with a GitHub webhook (server mode)

Optional. With `0security --server-mode` behind public HTTPS ([Server mode](/server-mode/)), a webhook makes triggers react right after a push; a delivery only asks the trigger to poll now.

1. Open **Code Security → Automations**, choose **Set up webhook** and copy the secret (shown once).
2. On GitHub, add a webhook with the card's payload URL, content type `application/json`, that secret and the **Pull requests** event. For release and check triggers also add **Releases**, **Pushes** and **Check runs** or **Check suites**.

A delivery matches the trigger's own settings, never the payload; bodies over 1 MB are refused. Rotate the secret (the old one works 5 minutes):

```bash
0security sentinels webhook secret rotate --yes
```

### Bitbucket pull request trigger

`bitbucket-pr` is part of the paid native Bitbucket integration (see [Free and paid](/server-mode/#free-and-paid)). Without a license key the trigger is `blocked`. If the key lapses past its grace period, it stops and posts nothing.

It runs [`0security sentinels bitbucket`](/ci/#review-bitbucket-pull-requests-on-your-own-machine). Put the token in an environment variable named `BITBUCKET_*` (default `BITBUCKET_TOKEN`) on the machine that runs 0; the trigger stores only the name.

```bash
export BITBUCKET_TOKEN=...
0security sentinels triggers add <sentinel> --kind bitbucket-pr --platform cloud --repo workspace/repo --checkout ~/code/repo
# Data Center: --platform dc --repo PROJECT/repo --url https://bitbucket.example.com
```

`--checkout` is a local clone whose `origin` is the Bitbucket repository; 0 fetches into a temporary worktree and never changes it. Plain `http://` to a Data Center server on another machine is refused unless `allowInsecureHttp` is true. The first poll only records open pull requests.

Defaults: `pollMs` 120000 (minimum 60000), `maxFiles` 50 (larger pull requests are skipped), `maxInline` 10, `budgetUsd` 2 per scan. Drafts and forks are skipped. Poll now with `0security sentinels triggers check <sentinel> <trigger-id>`.

For a webhook (server mode), create the secret, then point Bitbucket at `https://<your server>/api/webhooks/trigger/<trigger-id>` for pull request created and updated events. Signatures follow the [webhook trigger](#webhook-trigger).

```bash
0security sentinels triggers secret <sentinel> <trigger-id> --yes
```

The scan reads the author's files: use a machine that holds nothing you cannot lose and a spend-capped model key.

### Release and check completed triggers

`release` fires on a published release (drafts skipped) or a pushed tag starting with `tagPrefix` (default `v`; `on: release|tag`). `check-completed` fires when a check run or suite finishes; `conclusion: failure` limits it to failures, `checkName` to one check. Polling reads the tip of `branch`; checks on pull request commits arrive only by webhook. Both poll every 300000 ms by default and the first poll only records existing ones.

### Deployment status trigger

A `deployment-status` trigger starts a run when GitHub delivers a `deployment_status` (`created`) webhook matching `repo`, optional `environment`, and one of `states` (`success`, `failure`, `error`, `inactive`, `pending`, `in_progress`).

```json
{ "kind": "deployment-status", "deploymentStatus": { "repo": "owner/name", "environment": "production", "states": ["success"] } }
```

A webhook delivers it at once ([server mode](/server-mode/) with a GitHub webhook secret). Without a webhook the trigger polls through `gh` every `pollMs` (default 120000 ms): the latest 10 deployments of `environment` (all environments when unset) and the statuses of each, so at most 11 `gh api` reads per poll. The first poll only records existing statuses. A status id runs once, whether the poll or the webhook saw it first.

### Webhook trigger

Needs [server mode](/server-mode/). Create the trigger, then its secret (shown once; a new one leaves the old working for five minutes).

```bash
0security sentinels triggers add <sentinel> --kind webhook --label ci
0security sentinels triggers secret <sentinel> <trigger-id> --yes
```

POST JSON to `https://<your server>/api/webhooks/trigger/<trigger-id>`, proving the secret one of four ways:

| Header | Sender |
| --- | --- |
| `X-Hub-Signature-256: sha256=<hex>` | GitHub: HMAC-SHA256 of the raw body. |
| `X-Hub-Signature: sha256=<hex>` | Bitbucket: the same HMAC. |
| `X-Gitlab-Token: <secret>` | GitLab: the secret as plain text. |
| `X-0-Signature-256: sha256=<hex>` and `X-0-Timestamp: <unix seconds>` | Your scripts: HMAC-SHA256 of timestamp, a dot and the raw body. |

```bash
ts=$(date +%s)
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST "$URL" -H 'Content-Type: application/json' -H "X-0-Timestamp: $ts" -H "X-0-Signature-256: sha256=$sig" -d "$body"
```

- Body at most 256 KB. A timestamp over five minutes off is refused. Repeats start one run; a wrong signature gets 401.
- The run sees only the sender, event name and the `message`, `ref` and `url` fields, sanitized and marked as outside data.

### Post results to GitHub

On `release` or `check-completed`, `report` is `none` (default), `commit-status` (context `0/sentinel/<name>`, counts only) or `comment`. On `github-pr`, `release` or `check-completed`, `results` is `off` (default), `sarif` (code scanning upload), `comment` or `both`.

```bash
0security sentinels triggers add <sentinel> --kind github-pr --repo owner/name --results sarif
```

- Comments and SARIF hold only severity, title, category and repository path and line per finding; no evidence, proof-of-concept steps or local paths.
- The upload uses your `gh` login, which needs the `security_events` scope. Fork pull requests are never uploaded.
- A failed post shows on the run and does not fail it. Code scanning needs a public repository or GitHub Code Security.

## Red team monitoring

A profile can run a [red team config](/redteam-ui/) on a schedule and alert on regressions. In its pane, **Add red team** (or **Add trigger → Red team**):

| Field | |
| --- | --- |
| Config | A `.yaml` file inside the console's project folder. |
| Kind | `run` (attacks) or `evals`. |
| Schedule | Same schedules as triggers. |
| Fail on | Regressions vs the previous run of the config, max hit rate (%), min pass (%). Any one fails the run. |
| Alert URL | Optional https URL (Slack incoming webhook or your own); plain http only to localhost. |
| Unsafe | Passes `--unsafe-no-isolation`. Agent, command and script targets need it; off by default. |

- A watch is created off. It fires only while it is on and the profile is active; **Pause** stops it. **Run now** starts it by hand.
- Each run goes through the console's job table (at most two at once, one per config) and is compared with the previous run of the same config (`compareRuns`, as in **Compare**).
- The profile lists the last runs: status, pass rate, new failures by category, and a link to `/redteam/runs/<id>?config=<config>`.
- A failed condition sends one POST: Slack-style `text` plus pass rate before and after, new failures by category, reasons and the run link. No inputs, replies or evidence. Nothing is sent on a pass, or when the profile's notifications are quiet.
- Changing the config, kind, unsafe option or alert URL turns the watch off. Changes need a workspace owner.
- Watches are kept in `sentinel-redteam.json` in the 0 state folder, not the project (the alert URL is a credential), and fire only in the project folder they were made in.

<a id="create-a-sentinel-with-a-schedule-from-the-terminal"></a>

## Schedule an automation from the terminal

`sentinels set --create` makes a profile without a schedule. For a schedule, sync a file such as `.0/sentinels/nightly.yaml`:

```yaml
name: Nightly dependency check
mission: Watch lockfiles and advisories
instructions: |
  Check the lockfiles for risky package changes. Report what you find.
automations:
  - name: Nightly check
    template: repository-review
    triggers:
      - kind: schedule
        schedule: { frequency: daily, time: "09:00", timezone: Europe/Zurich }
```

```bash
0security sentinels sync .0/sentinels --apply
0security sentinels set SENTINEL_ID --trigger list
0security sentinels set SENTINEL_ID --trigger enable TRIGGER_ID --yes
0security sentinels set SENTINEL_ID --state active --acknowledge
```

New profiles start paused. Review the configuration before you enable the trigger and activate the profile.

<a id="sentinels-as-files"></a>

## Manage profiles in YAML

Each `*.yaml` file in a folder such as `.0/sentinels/` is one profile, so a team can keep them in git. The schedule example above is the format; trigger settings go under `schedule`, `github`, `bitbucket`, `release`, `check` or `webhook`, and `dailyBudgetUsd` and `monthlyBudgetUsd` work on a profile and a trigger. Plain YAML only; unknown fields are refused.

```bash
0security sentinels sync .0/sentinels            # show what would change
0security sentinels sync .0/sentinels --apply --commit "$(git rev-parse HEAD)"
0security sentinels export "PR reviewer" --out .0/sentinels
```

- Sync deletes nothing. New profiles are paused with triggers disabled; the approver runs `--apply` after merge, with `--enable` for reviewed triggers.
- A changed model or skill list sends an active profile back to the [review gate](#review-gate).
- Stop any console using the same database before you sync. In CI, `--check` exits 1 when files and database differ.

<a id="manage-sentinels-from-the-cli"></a>

## Manage profiles from the CLI

Use `0security sentinels` for profiles and `0security automation` for saved tasks. List profile presets with `0security sentinels list --presets`.

```bash
0security sentinels set --create --preset dependency-watcher --name "Nightly check"
0security sentinels run SENTINEL_ID --task "Re-test the login flow" --yes
0security sentinels set SENTINEL_ID --state deleted --yes
```

`sentinels set --purpose "<text>"` sets the one-line purpose, next to `--name`.

Deleting, running and enabling a trigger need `--yes`. To manage a profile in the console, attach with `--engine-url` and `--engine-token-env` ([Computers](/computers/)). All flags: [Commands](/commands/).

## Next steps

- [Skills](/skills/): instructions a profile loads.
- [Extensions](/extensions/): connect GitHub and other services.
