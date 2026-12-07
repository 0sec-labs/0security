---
title: Self-hosted trial guide
description: "Install 0 from this repository on Docker or Helm, connect an OpenAI-compatible endpoint or Amazon Bedrock, check it with a five-minute smoke test, wire Bitbucket and GitHub, and run a first audit on a 40,000-line repository."
---

Install 0 on Docker or Helm, connect a model, run a smoke test, then run a first audit. Real Amazon Bedrock calls are not qualified yet (see [Limits](#limits)).

## Size the machine

Minimum 2 vCPU, 4 GB memory, 30 GB SSD. Add about 1 vCPU and 1 to 2 GB for each Thread running at once; a benchmark at concurrency 3 needs about 5 vCPU and 7 to 10 GB. Run one replica. Larger sizes: [Self-hosting on Azure and AWS](/self-hosting/#sizing).

## Allow the network traffic

Open these destinations:

- `ghcr.io` (image) and `github.com` (clone, releases).
- Your model endpoint. For Amazon Bedrock: the regional `bedrock-runtime` endpoint and the AWS credential endpoints for your credential source.
- Your Bitbucket or GitHub host, if connected.

Set `DO_NOT_TRACK=1` to stop every other automatic call, and restrict traffic to this list in your firewall or proxy. See [Data flow](/data-flow/).

## Start with Docker

```bash
git clone --depth 1 --branch v0.48.0 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env
docker compose up -d
```

Without `--branch` you get the tip of `main`. Before `docker compose up`, edit `.env`:

- `ZERO_IMAGE_TAG=v0.48.0`, so the image matches the checkout (see [Tags](/server-mode/#one-shot-prompts)).
- `ZERO_ACCESS_TOKEN`, from `openssl rand -base64 32`.
- One provider block from the next sections. Without a provider key the console starts but no scan can run.

Open `http://127.0.0.1:48123` and enter the token. For access from another machine, see [Server mode and Docker](/server-mode/#start-it).

On Apple Silicon or another arm64 machine, `no matching manifest for linux/arm64/v8` means the tag is amd64 only (`v0.47.0` is). Use the amd64 image under emulation: `export DOCKER_DEFAULT_PLATFORM=linux/amd64`, or `docker pull --platform linux/amd64 ghcr.io/0sec-labs/0security:v0.48.0`. Check a tag with `docker buildx imagetools inspect ghcr.io/0sec-labs/0security:edge`.

## Start with Helm

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"
helm install zero deploy/helm/zero -n zero \
  --set secrets.existingSecret=zero-secrets \
  --set persistence.size=50Gi \
  --set model.provider=bedrock \
  --set model.name=eu.anthropic.claude-sonnet-4-5-20250929-v1:0 \
  --set model.awsRegion=eu-central-1
helm test zero -n zero
kubectl port-forward svc/zero-zero 48123:80 -n zero
```

The chart's default volume (20Gi) is below the 30 GB minimum, hence `persistence.size`. Telemetry is on by default; add `DO_NOT_TRACK=1` under `extraEnv` to turn it off. Ingress, TLS and other values: [Run on Kubernetes with Helm](/self-hosting/#run-on-kubernetes-with-helm).

## Connect an OpenAI-compatible endpoint

Works for OpenAI, a gateway such as LiteLLM, or a local server. Uncomment and fill in `.env`:

```bash
ZERO_SELECTED_PROVIDER=openai
OPENAI_API_KEY=sk-your-key
OPENAI_BASE_URL=https://api.openai.com/v1
ZERO_MODEL=gpt-6-luna
```

- For a gateway, use its URL with the version path, its key, and a model it serves. 0 appends `/chat/completions`; set `OPENAI_WIRE_API=responses` if the server needs the Responses API.
- `ZERO_SELECTED_PROVIDER` makes this provider win when other keys are set. It needs `ZERO_MODEL` (or `OPENAI_MODEL`).

Run `docker compose up -d`, then the [smoke test](#run-the-smoke-test).

## Connect Amazon Bedrock

### Use the AWS credential chain

Give the container an AWS role, or set credentials in `.env`, then pin the provider and a model your account can invoke:

```bash
ZERO_SELECTED_PROVIDER=bedrock
ZERO_MODEL=eu.anthropic.claude-sonnet-4-5-20250929-v1:0
AWS_REGION=eu-central-1
```

The role needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the inference profile and the foundation model behind it (policy: [Amazon Bedrock](/models/#amazon-bedrock)). A container on EC2 reaches the instance role only if the instance metadata hop limit is 2 or more.

### Use a LiteLLM gateway

A LiteLLM proxy in front of Bedrock holds the AWS credentials, so 0 never sees them. See [Enterprise gateway: Bedrock through LiteLLM](/models/#enterprise-gateway-bedrock-through-litellm).

## Run the smoke test

Run this where 0 runs, before any scan (about five minutes, a fraction of a cent):

```bash
0security doctor
0security -p "Reply with the single word ready"
```

In Docker: `docker compose exec zero 0security -p "Reply with the single word ready"`.

`doctor` checks the machine and the engine; the prompt makes one model request. On an access error, check the model ID, region and IAM resources first. In the container, `doctor` reports the OS sandbox unavailable because the image has no `bwrap`. The sandbox only confines extension scripts and MCP servers ([Sandboxing](/extensions/#sandboxing)); scans do not need it, but extensions that require it will not run there.

- A scan prints near its start the provider and model its own shell resolves, and why (for example `model provider: openai, model gpt-6-luna (selected explicitly with ZERO_SELECTED_PROVIDER)`). A console that was already running keeps its own settings, so the prompt above is the proof for it.
- Set `ZERO_RUNTIME_TRACE=1` to print the provider and model a prompt used on stderr. If it names another provider than the one you set up, fix that first.
- When you pin Bedrock, pass `--model` with an exact model ID on `scan`, `findings verify` and `findings fix` ([how 0 picks the model](/models/#amazon-bedrock)).
- 0 does not know Bedrock prices for models other than Anthropic Claude and Amazon Nova, so `--budget` alone does not bound Bedrock spend. Also set `--timeout` and `--concurrency`, and an AWS budget alarm.

## Connect Bitbucket and GitHub

**Bitbucket.** Create a token that can read pull requests, write comments and write Code Insights reports: a repository access token on Cloud, an HTTP access token on Data Center. Then check the setup:

```bash
export BITBUCKET_TOKEN=...
0security sentinels bitbucket doctor --platform dc --repo PROJECT/repo --url https://bitbucket.example.com --checkout ~/code/repo
```

- 0 sends the token as a bearer token. App passwords and email-and-token basic authentication do not work.
- The pull request is fetched with git using the machine's own credentials; `BITBUCKET_TOKEN` never reaches git.
- In a container, mount read-only a clone whose `origin` is the Bitbucket repository, and give git credentials yourself.
- If the mounted files belong to another user, git refuses them with `dubious ownership`, and `scan --diff` wrongly says the branch "is not a git ref". Fix: `git config --global --add safe.directory /path/in/container`, or make the clone owned by the container's user. Only do this for a clone you made yourself: `safe.directory` trusts the repository's `.git/config`, which can name programs git will run. Never use it on a checkout someone else can write to.

**GitHub.** The token or `gh` login needs:

| Feature | Access |
| --- | --- |
| Pull request checks with the Action | job permission `security-events: write` |
| Code scanning uploads from a Sentinel | `security_events` scope (classic token) |
| Pull request comments | permission to comment on pull requests |
| Commit statuses | status permission |

See [Pull request checks](/ci/) and [Sentinels](/sentinels/).

## Trial in an afternoon

A first audit of a repository of about 40,000 lines takes two to three hours, mostly waiting. You need:

- The [smoke test](#run-the-smoke-test) passing, with 0 installed from a [signed, pinned install](/#install-a-specific-version) ([Verify a release](/self-hosting/#verify-a-release)).
- A model budget of about $8 per command (`--budget` applies per command; the default is $5) and a spending cap at your provider.
- A checkout on a clean branch. To try a public project instead, use WebGoat at a pinned commit (35,209 Java lines):

```bash
git clone https://github.com/WebGoat/WebGoat && cd WebGoat
git checkout 4e98f1cbbf896fdd06edcc9930515ebe0ade7c69
```

**1. Plan.** Lists entry points, batches and a rough cost range; makes no model request:

```bash
0security scan . --plan
```

**2. First scan.** `--concurrency` defaults to 1, which is safest: a run at `--concurrency 3` on v0.47.0 failed some batches with `Invalid console request payload.`

```bash
0security scan . --batches on --budget 8 --format json -o first.json
```

Without `--timeout`, the whole-scan limit is the larger of 3600 seconds and batches times 180 seconds (58 batches get 10440 seconds); it is printed at the start. With `--concurrency` above 1, the scan lowers it by one when 2 of the last 4 batches end unreviewed after retries, and raises it after 2 reviewed batches in a row or 120 seconds without a failed batch.

**3. Read the exit code and last line.**

| Exit code | Meaning |
| --- | --- |
| 0 | Every batch was reviewed. |
| 3 | No failure, but only the reviewed batches are covered. The last line is the exact resume command; copy it. |
| 130, 143 | You interrupted (SIGINT, SIGTERM). A partial report was written and a `scan interrupted ... resume with: <command>` line printed. |
| other | Failure. |

The line before says why it stopped: time limit, budget, batch ceiling, failed batch or interrupt. See [When a run stops](/cost/#when-a-run-stops). The `Spent` line shows the scan total.

**4. Resume**, if the last line gave you a command (a first run of 35,000 to 40,000 lines needs none or one):

```bash
0security scan . --resume latest --batches on --budget 8 --format json -o second.json
```

Reviewed batches are not run or paid for again. Repeat until exit code 0 or the coverage is enough. Entry points are reviewed first, so a partial result covers the most exposed code.

**5. Export SARIF.** Rerun with a different format; it only writes the report:

```bash
0security scan . --resume latest --batches on --budget 8 --format sarif -o scan.sarif
```

`--format` takes json, md, sarif, html or pdf. Use json for the agent's verdicts and guidance. `findings export --scan <id>` also accepts a scan id (such as `scan-0d2a7c47`) or a thread id, and merges all batches of a batched scan.

### What to expect

Measured on 2026-12-01 with `gpt-6-luna`, one run each on one network on one day. Treat them as rough.

| Run | Time | Cost |
| --- | --- | --- |
| 19 files (about 1,500 lines of WebGoat), `--concurrency 1` | 8 min 26 s | $0.09 |
| All of WebGoat (35,209 lines, 58 batches), `--concurrency 1`, flaky network with 13 connection drops: first command | 34 of 58 batches in 60 min | $1.79 |
| Same, after the second command | 52 of 58 batches at 108 min | $5.96 total |
| Earlier single runs at `--concurrency` 3 to 8 | about 12 to 30 min | $1 to $1.8 |

The WebGoat run predates the adaptation and time-limit fixes, so a first run may still need a resume. Time depends mostly on your endpoint's rate limit; `--plan` shows the cost range for your repository. Bedrock costs and speed differ. Conditions and a budget table: [Plan the cost of a large estate](/cost/).

### How to judge the results

1. Export JSON and list findings with severity and verdict.
2. Draw a random sample of 20 to 25 findings with a fixed seed. Do not pick interesting ones.
3. Read each against the code at the cited line and mark it true, false or unclear. A finding is true only if the described path exists and the impact is as stated.
4. Precision is true divided by (true plus false). Report unclear ones separately.

On random samples from deliberately vulnerable repositories we measured 76 to 96 percent. Those projects are full of planted bugs, so expect lower precision on your own code. Recall is not measured, so this does not tell you what 0 missed.

### What 0 does not do yet

- Bitbucket support is not verified against a live instance.
- A single-thread scan (without `--batches on`) that stops partway has no resume command. Use `--batches on` for a large repository.
- `findings export` of a single-thread scan reads stored rows and does not deduplicate them.
- Adaptive concurrency thresholds are fixed and untuned.
- Real interrupt signals against a live console, and a full-size run after the latest time-limit and adaptation fixes, are not verified. The tests call no model.
- Totals should agree across outputs; real scans after the fix for a late retried-batch result are not yet verified.
- Duplicates can survive when category labels differ. Some pairs, such as a hardcoded JWT secret reported under two CWEs, stay separate on purpose.
- A first run on a large repository can still end partial (budget, time limit). Check it as in step 3.

## Limits

- Real Amazon Bedrock calls are not qualified. The path is tested against a local stand-in and unit tests, not the AWS service.
- The stock image has no Docker, JDK or Maven. `findings fix --sandbox docker` and `sbom generate --resolve` need them; run those on a host that has them ([Server mode and Docker](/server-mode/)).
- Bitbucket, Jenkins and Azure Pipelines integrations are tested with stand-in programs, not live instances.
- The Terraform and Helm files have not been applied to a real AWS account or cluster.
- 0 runs on one node with one volume, with no high availability.
- Dependency reachability labels come from import lines. They are an estimate, not proof that vulnerable code runs.
- Cost and time figures come from two repositories, precision from hand-read samples. Recall is not measured.
