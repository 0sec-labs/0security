---
title: Self-hosted trial guide
description: "Install 0 from this repository on Docker or Helm, connect an OpenAI-compatible endpoint or Amazon Bedrock, check it with a five-minute smoke test, wire Bitbucket and GitHub, and run a first audit on a 40,000-line repository."
---

This guide takes an engineer from an empty machine to a working self-hosted 0 and a first audit. It covers Docker, Helm, Amazon Bedrock, Bitbucket and GitHub. It links to the full pages for each part and states what is not tested.

Real Amazon Bedrock calls are not qualified yet (see [Limits](#limits)). Run the [smoke test](#run-the-smoke-test) before you plan anything else.

## Size the machine

The minimum is 2 vCPU, 4 GB of memory and 30 GB of SSD. Add about 1 vCPU and 1 to 2 GB of memory for each Thread that runs at the same time. A benchmark at concurrency 3 needs about 5 vCPU and 7 to 10 GB.

Run one replica. See [Self-hosting on Azure and AWS](/self-hosting/#sizing) for larger sizes.

## Allow the network traffic

Open these destinations from the machine:

- `ghcr.io`, to pull the image.
- `github.com`, to clone this repository and download releases.
- Your model endpoint. For Amazon Bedrock that is the regional `bedrock-runtime` endpoint and the AWS credential endpoints for your credential source.
- Your Bitbucket or GitHub host, if you connect one.

Set `DO_NOT_TRACK=1` to stop every other automatic call, and limit the traffic to the list above in your firewall or proxy. See [Data flow](/data-flow/) for the full list.

## Start with Docker

Clone the repository and start the console:

```bash
git clone --depth 1 --branch v0.47.0 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env
docker compose up -d
```

`--branch v0.47.0` checks out the release you are trialling; without it you get the tip of `main`. Edit `.env` before `docker compose up`, and set `ZERO_IMAGE_TAG=v0.47.0` in it so the image matches (see [Tags](/server-mode/#one-shot-prompts)). Set `ZERO_ACCESS_TOKEN` with `openssl rand -base64 32`, and uncomment the provider settings from the next section. Without a provider key the console starts but no scan can run. Open `http://127.0.0.1:48123` and enter the token. To reach the console from another machine, see [Server mode and Docker](/server-mode/#start-it).

## Start with Helm

Create the namespace and the access token Secret, then install the chart:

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

The chart's default volume is 20Gi, which is below the 30 GB minimum, so the command sets `persistence.size`. Telemetry is on by default; add `DO_NOT_TRACK=1` under `extraEnv` to turn it off. For ingress, TLS and the other values, see [Run on Kubernetes with Helm](/self-hosting/#run-on-kubernetes-with-helm).

If `docker compose pull` fails on Apple Silicon or another arm64 machine with `no matching manifest for linux/arm64/v8`, your image tag is amd64 only. The `v0.47.0` image is: its release workflow built `linux/amd64` alone. Pull the amd64 image, which runs under emulation: set `DOCKER_DEFAULT_PLATFORM=linux/amd64` in the shell, or run `docker pull --platform linux/amd64 ghcr.io/0sec-labs/0security:v0.47.0`. The nightly `edge` image lists both `linux/amd64` and `linux/arm64`, and the release workflow on `main` is set up to publish both for later releases; check any tag with `docker buildx imagetools inspect ghcr.io/0sec-labs/0security:edge`.

## Connect an OpenAI-compatible endpoint

This works for OpenAI itself, for a gateway such as LiteLLM, and for a local server. Uncomment and fill these lines in `.env`:

```bash
ZERO_SELECTED_PROVIDER=openai
OPENAI_API_KEY=sk-your-key
OPENAI_BASE_URL=https://api.openai.com/v1
ZERO_MODEL=gpt-6-luna
```

For a gateway, put its URL with the version path in `OPENAI_BASE_URL`, its key in `OPENAI_API_KEY` and a model name it serves in `ZERO_MODEL`. 0 appends `/chat/completions`; add `OPENAI_WIRE_API=responses` if the server needs the Responses API. `ZERO_SELECTED_PROVIDER` makes this provider win even when other keys are set, and it needs `ZERO_MODEL` (or `OPENAI_MODEL`) with it. Start or restart with `docker compose up -d`, then run the [smoke test](#run-the-smoke-test).

## Connect Amazon Bedrock

Choose one of two ways.

### Use the AWS credential chain

0 calls Bedrock with the AWS SDK. Give the container an AWS role, or set the credentials in `.env`. Then pin the provider and name a model your account can invoke:

```bash
ZERO_SELECTED_PROVIDER=bedrock
ZERO_MODEL=eu.anthropic.claude-sonnet-4-5-20250929-v1:0
AWS_REGION=eu-central-1
```

The IAM role needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the inference profile and on the foundation model behind it. See the policy under [Amazon Bedrock](/models/#amazon-bedrock). A container on EC2 reaches the instance role only if the instance metadata hop limit is 2 or more.

### Use a LiteLLM gateway

Put a LiteLLM proxy in front of Bedrock. The proxy holds the AWS credentials and 0 never sees them. See [Enterprise gateway: Bedrock through LiteLLM](/models/#enterprise-gateway-bedrock-through-litellm).

## Run the smoke test

This takes about five minutes. It checks the model connection before you scan anything. Run it where 0 runs, with the settings above:

```bash
0security doctor
0security -p "Reply with the single word ready"
```

`doctor` checks the machine and the engine. The prompt makes one model request. If it answers, the provider, credentials and model work. If it fails with an access error, check the model ID, the region and the IAM resources first. This is the same for an OpenAI-compatible endpoint and for Bedrock, and it costs a fraction of a cent, so run it before a long scan.

In Docker, the one-command version is below. `doctor` in the container reports the OS sandbox as unavailable because the image has no `bwrap`. That sandbox only confines extension scripts and MCP servers (see [Sandboxing](/extensions/#sandboxing)); a scan does not need it, but an extension that requires it will not run in the container.

```bash
docker compose exec zero 0security -p "Reply with the single word ready"
```

A scan prints a line near its start, such as `model provider: openai, model gpt-6-luna (selected explicitly with ZERO_SELECTED_PROVIDER); resolved from this shell, a console that was already running uses its own settings`. It names the provider and model the shell running `scan` resolves, and why. A console that was already running keeps its own settings, so the smoke test below is the proof for that console. To see which provider and model the prompt used, add `ZERO_RUNTIME_TRACE=1`. It prints them on stderr. If it names another provider than the one you set up, fix that before you go on. Pass `--model` with an exact model ID on `scan`, `findings verify` and `findings fix` when you pin Bedrock, and see [Amazon Bedrock](/models/#amazon-bedrock) for how 0 picks the model.

Amazon Bedrock prices are unknown to 0 for models other than Anthropic Claude and Amazon Nova. The cost limit works from known prices, so do not rely on `--budget` alone to bound Bedrock spend. Also set `--timeout` and `--concurrency`, and an AWS budget alarm.

## Connect Bitbucket and GitHub

For Bitbucket, create a token that can read pull requests, write comments and write Code Insights reports. A repository access token works on Cloud and an HTTP access token on Data Center. Check your setup before the first review:

```bash
export BITBUCKET_TOKEN=...
0security sentinels bitbucket doctor --platform dc --repo PROJECT/repo --url https://bitbucket.example.com --checkout ~/code/repo
```

0 sends the Bitbucket token as a bearer token. App passwords and email-and-token basic authentication do not work. The pull request is fetched with git, not with the token. Git uses the machine's own credentials, and `BITBUCKET_TOKEN` never reaches it. In a container, mount a clone whose `origin` is the Bitbucket repository, read-only, and give git credentials yourself. If the mounted files belong to another user than the container's, git refuses them with `dubious ownership`, and `scan --diff` then wrongly says the branch "is not a git ref". Fix it with `git config --global --add safe.directory /path/in/container`, or make the clone owned by the container's user. Do this only for a clone you made yourself: `safe.directory` tells git to trust the repository's own `.git/config`, which can name programs git will run, so never use it on a checkout that someone else can write to. `sentinels bitbucket doctor` checks this with `--checkout`.

For GitHub, the token or `gh` login needs the access each feature uses:

- Pull request checks with the Action: the job permission `security-events: write`.
- Code scanning uploads from a Sentinel: the `security_events` scope for a classic token.
- Pull request comments: permission to comment on pull requests.
- Commit statuses: the status permission.

See [Pull request checks](/ci/) and [Sentinels](/sentinels/).

## Trial in an afternoon

This is the path for a security engineer who wants to judge 0 on a repository of about 40,000 lines. Plan for two to three hours, most of it waiting.

Prerequisites:

- A machine sized as above, with 0 installed (a [signed, pinned install](/#install-a-specific-version); see [Verify a release](/self-hosting/#verify-a-release)) and a model provider set up from one of the sections above. The [smoke test](#run-the-smoke-test) must pass.
- A model budget of about $8 for each command on a 40,000-line repository (the budget applies per command), and a spending cap at your provider.
- A checkout of the repository on a clean branch. Use a public project such as WebGoat at a pinned commit (35,209 Java lines) if you do not want to use your own code yet:

```bash
git clone https://github.com/WebGoat/WebGoat && cd WebGoat
git checkout 4e98f1cbbf896fdd06edcc9930515ebe0ade7c69
```

Step 1: check the size of the work. `--plan` lists the entry points, the batches and a rough cost range, and makes no model request:

```bash
0security scan . --plan
```

Step 2: the first command. It uses `--concurrency 1` because in v0.47.0 a run with `--concurrency 3` failed some batches with `Invalid console request payload.`; a fix for higher concurrency is in progress. It prints the whole-scan time limit at the start. Without `--timeout`, the limit is the larger of 3600 seconds and the number of batches times 180 seconds counted at concurrency 1 (58 batches get 10440 seconds). A first run on a flaky network may still need a resume. With `--concurrency` above 1, the scan lowers the concurrency by one when 2 of the last 4 batches end unreviewed after their retries, and raises it again after 2 reviewed batches in a row or 120 seconds without a failed batch.

```bash
0security scan . --batches on --concurrency 1 --budget 8 --format json -o first.json
```

Step 3: find out whether it finished. Read the last line and the exit code. Exit code 0 means every batch was reviewed. Exit code 3 means the scan did not fail but covers only the batches it reviewed. The last line of a partial batched scan is the exact resume command, not the `Spent` line; copy it. `--budget` applies to each command, and the `Spent` line shows the scan total. Exit code 130 (SIGINT) or 143 (SIGTERM) means you interrupted the scan: it wrote a partial report and printed one `scan interrupted ... resume with: <command>` line. Any other non-zero exit code is a failure. The line before says why it stopped: the time limit, the budget, a batch ceiling, a failed batch or an interrupt. See [When a run stops](/cost/#when-a-run-stops) for what to do for each.

Step 4: the resume command, if the last line gave you one. A first run of 35,000 to 40,000 lines may need none or one:

```bash
0security scan . --resume latest --batches on --concurrency 1 --budget 8 --format json -o second.json
```

Batches already reviewed are not run or paid for again. Repeat until the exit code is 0 or you are happy with the coverage. Entry points are reviewed first, so a partial result already covers the most exposed code.

Step 5: export SARIF for your tools. Ask the scan for it:

```bash
0security scan . --resume latest --batches on --concurrency 1 --budget 8 --format sarif -o scan.sarif
```

Batches already reviewed are not run again, so this only writes the report. In v0.47.0, `findings export --scan` does not accept the scan id (`scan-0d2a7c47`) or `latest`: it prints `Scan not found.` It takes a thread id and exports only that thread's findings, not the whole batched scan. A later change on `main` makes `--scan` accept a scan id and merge all its batches; use it only after you upgrade to a release that has it.

`--format` takes json, md, sarif, html or pdf. Use json for the agent's verdicts and guidance.

### What to expect

Measured on 2026-12-01 with `gpt-6-luna`, one run each on one network on one day, so treat these as rough and not guaranteed. A small sample of 19 files (about 1,500 lines of WebGoat) took 8 minutes 26 seconds at `--concurrency 1` and cost $0.09. The whole of WebGoat (35,209 lines, 58 batches) was measured on a flaky network with 13 connection drops at `--concurrency 1`: 34 of 58 batches in 60 minutes for $1.79, then 52 of 58 after the second command at 108 minutes and $5.96 in total. That was before the adaptation and time-limit fixes, so a first run may still need a resume. Earlier single runs at `--concurrency` 3 to 8 took about 12 to 30 minutes for $1 to $1.8; they were single runs and were not repeated. `--plan` shows the cost range for your own repository before you spend anything, and the time depends mostly on the rate limit of your model endpoint. At `--concurrency 1` expect a longer run than those larger-concurrency figures. See [Plan the cost of a large estate](/cost/) for the conditions and a table for choosing a budget. Bedrock costs and speed differ.

### How to judge the results

The method we used, in short:

1. Export JSON. List the findings with their severity and verdict.
2. Draw a random sample of 20 to 25 findings with a fixed seed, so you can repeat it. Do not choose the interesting ones.
3. Read each finding against the code at the cited line. Mark it true, false, or unclear. Treat a finding as true only if the described path exists and the impact is as stated.
4. Precision is true findings divided by the findings you marked true or false. Report unclear ones separately.

On random samples from deliberately vulnerable repositories we measured 76 to 96 percent. Those projects are full of planted bugs, so expect lower precision on your own code and sample at least 20 findings before you trust a number. Recall is not measured: this method does not tell you what 0 missed.

### What 0 does not do yet

- Bitbucket support has not been verified against a live Bitbucket instance.
- A single-thread scan (without `--batches on`) that stops partway has no resume command. Use `--batches on` for a large repository.
- `findings export` of a single-thread scan reads stored rows and does not deduplicate them.
- Adaptive concurrency uses fixed thresholds that have not been tuned (2 of the last 4 batches unreviewed; restore after 2 reviewed or 120 seconds).
- Real interrupt signals against a live console, and a real full-size run after the latest time-limit and adaptation fixes, have not been verified. The tests call no model.
- Totals come from one definition and should agree across outputs. A late result from a retried batch thread was a known cause of disagreement and is fixed, but real scans after the fix are not yet verified.
- Duplicates can still survive when category labels differ. Some pairs, such as a hardcoded JWT secret reported under two CWEs, stay separate on purpose.
- A run on a large repository can still be partial on the first command, for example at the budget or the time limit. That is normal, but check it as in step 3.

## Limits

- Real Amazon Bedrock calls are not qualified. The Bedrock path is tested against a local stand-in and with unit tests, not against the AWS service.
- The stock image has no Docker, JDK or Maven. `findings fix --sandbox docker` and `sbom generate --resolve` need them. Run those on a host that has them. See [Server mode and Docker](/server-mode/).
- Bitbucket, Jenkins and Azure Pipelines integrations are tested with stand-in programs, not on live instances.
- The Terraform and Helm files have not been applied to a real AWS account or cluster.
- 0 runs on one node with one volume. It has no high availability.
- Dependency reachability labels are evidence from import lines. They are an estimate, not proof that vulnerable code runs.
- The cost and time figures come from two repositories. Precision comes from hand-read samples. Recall is not measured.
