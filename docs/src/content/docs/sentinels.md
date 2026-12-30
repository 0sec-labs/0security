---
title: Automations
description: Set up a profile, schedule recurring checks and review pull requests automatically.
---

Create a profile for the environment, an automation for the task and a trigger for timing.

<a id="create-a-sentinel"></a>

## Create a profile

1. Run `0security` and open **Code Security → Automations**.
2. Choose **Create profile** or **Profile settings → New profile**.
3. Name the profile, confirm the folder, environment and model, then save.

<a id="automations"></a>

## Create an automation

1. Choose **New automation**, select a **Profile** and click **Create**.
2. Enter a name and **Instructions**.
3. Under **Runs in**, select a new or shared profile conversation. Click **Save**.

In **Profile settings → Triggers**, add and review a [trigger](#triggers) or [schedule from the terminal](#create-a-sentinel-with-a-schedule-from-the-terminal).

A proposed patch still needs your approval. See [how fixes are verified](/finding-evidence/#verified-and-not-verified).

<a id="work-with-a-sentinel"></a>

## Open the profile conversation

Select a profile in **Profile settings**.

**Pause** stops triggers until **Resume**. Messages still work. Model or skill changes start a fresh conversation.

### Review gate

Activate reviewed profiles before automated runs. Reapprove model, skill or engine changes.

### Limits

Limit shell access with SmolVM, Docker or [command approvals](/configuration/#ask-before-running-commands) (off by default).

### Spend limits

Set daily or monthly UTC budgets per profile or trigger. Reaching either stops new unattended runs.

```bash
0security sentinels set SENTINEL_ID --daily-budget 5 --monthly-budget 60
0security sentinels set SENTINEL_ID --daily-budget none
```

Manual runs still count. Active runs may exceed limits. Check **Settings → Usage**.

## Triggers

Keep the app running. Branch pushes and new findings cannot trigger runs.

Use `manual` for one run or `schedule` for intervals of five minutes or longer, calendar schedules or cron. Use an IANA timezone (default UTC). [Trigger options](/commands/#sentinels-triggers-add) also cover the events below.

The first poll records existing events without starting a run.

### GitHub pull request trigger

```bash
0security sentinels set <sentinel> --trigger add --automation <automation> --kind github-pr --repo owner/name --comment --include-forks
0security sentinels set <sentinel> --trigger check <trigger>   # poll now
```

Sign in to `gh` and review the trigger before `--trigger enable <trigger> --yes`. Edits disable it. Reviews skip drafts and use `gh pr diff` without checking out PR branches.

- `--comment` posts a summary. Only non-forks get inline fixes (up to 10).
- `--include-forks` accepts untrusted fork diffs. Both options default to off.
- Commands run on the host unless sandboxed. Keep the default environment allowlist. For offline verification use a [Linux microVM](/linux-microvm/).

#### Faster with a GitHub webhook (server mode)

For immediate polling, expose [`0security --server-mode`](/server-mode/) over public HTTPS.

1. Open **Code Security → Automations**, choose **Set up webhook** and copy the secret (shown once).
2. Configure the supplied URL, secret, `application/json` and **Pull requests** on GitHub. For release or check triggers include **Releases**, **Pushes**, **Check runs** or **Check suites**.

Trigger settings override payloads. Bodies over 1 MB fail. Rotate secrets with five minutes of overlap.

```bash
0security sentinels webhook secret rotate --yes
```

### Bitbucket pull request trigger

[Bitbucket reviews](/ci/#review-bitbucket-pull-requests-on-your-own-machine) require a [paid license](/server-mode/#free-and-paid). Set `BITBUCKET_TOKEN` on the host.

```bash
export BITBUCKET_TOKEN=...
0security sentinels triggers add <sentinel> --kind bitbucket-pr --platform cloud --repo workspace/repo --checkout ~/code/repo
# Data Center: --platform dc --repo PROJECT/repo --url https://bitbucket.example.com
```

Use a matching `--checkout` clone. Reviews skip drafts, forks and PRs over 50 files by default. Poll now with `0security sentinels triggers check <sentinel> <trigger-id>`.

In server mode, send PR creation and update events to `https://<your server>/api/webhooks/trigger/<trigger-id>` using a [webhook secret](#webhook-trigger).

```bash
0security sentinels triggers secret <sentinel> <trigger-id> --yes
```

Use a disposable machine and capped model key for untrusted changes.

### Release and check completed triggers

Both poll every five minutes by default.

- `release` matches published releases or tags (`tagPrefix` defaults to `v`).
- `check-completed` matches checks at the branch tip. Filter by `checkName` or `conclusion: failure`. PR commits require a webhook.

### Deployment status trigger

Filter GitHub deployments by repository, state and optional environment.

```json
{ "kind": "deployment-status", "deploymentStatus": { "repo": "owner/name", "environment": "production", "states": ["success"] } }
```

Each status ID runs once. Use [server mode](/server-mode/) with a GitHub webhook secret for immediate updates. Otherwise `gh` polls the latest 10 deployments every two minutes by default.

### Webhook trigger

In [server mode](/server-mode/), create a trigger and save its one-time secret. Rotation allows five minutes of overlap.

```bash
0security sentinels triggers add <sentinel> --kind webhook --label ci
0security sentinels triggers secret <sentinel> <trigger-id> --yes
```

POST JSON to `https://<your server>/api/webhooks/trigger/<trigger-id>` with a supported header.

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

Keep bodies under 256 KB and timestamps within five minutes. Invalid signatures return 401. Replays start one run.

### Post results to GitHub

For GitHub PR, release and check triggers, choose `sarif`, `comment` or `both` (default `off`). Release and check triggers also accept `report: commit-status` for counts.

```bash
0security sentinels triggers add <sentinel> --kind github-pr --repo owner/name --results sarif
```

Grant `gh` the `security_events` scope. Uploads require public repositories or GitHub Code Security and skip forks. Comments and SARIF exclude evidence and local paths. Posting errors leave run status unchanged.

## Red team monitoring

Select **Add red team** or **Add trigger → Red team** to schedule a [red team config](/redteam-ui/).

1. Choose a project YAML file, `run` or `evals`, and a schedule. Agent, command and script targets require `--unsafe-no-isolation`.
2. Set a regression, maximum hit rate or minimum pass rate threshold. Optionally add an HTTPS alert URL. Protect `sentinel-redteam.json` because it stores credentials.
3. Enable the watch and activate the profile. Owner changes to configuration, kind, isolation or URL disable the watch.

Quiet profiles skip alerts. Failure notifications exclude inputs, replies and evidence.

<a id="create-a-sentinel-with-a-schedule-from-the-terminal"></a>

## Schedule an automation from the terminal

Save `.0/sentinels/nightly.yaml` and sync it.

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

Save one plain YAML file per profile under `.0/sentinels/`. Unknown fields fail validation.

```bash
0security sentinels sync .0/sentinels            # show what would change
0security sentinels sync .0/sentinels --apply --commit "$(git rev-parse HEAD)"
0security sentinels export "PR reviewer" --out .0/sentinels
```

Stop any console sharing the database. [Sync](/commands/#sentinels-sync) preserves existing profiles. Use `--check` in CI (exit 1 on differences). After merge, apply reviewed changes and repeat the [review gate](#review-gate) when required.

<a id="manage-sentinels-from-the-cli"></a>

## Manage profiles from the CLI

List presets with `0security sentinels list --presets`. Manage saved tasks with `0security automation`.

```bash
0security sentinels set --create --preset dependency-watcher --name "Nightly check"
0security sentinels run SENTINEL_ID --task "Re-test the login flow" --yes
0security sentinels set SENTINEL_ID --state deleted --yes
```

Running, deleting or enabling triggers requires `--yes`. For console profiles use `--engine-url` and `--engine-token-env`. See [Environments](/environments/) and [Commands](/commands/).

## Next steps

- [Skills](/skills/): instructions a profile loads.
- [Extensions](/extensions/): connect GitHub and other services.
