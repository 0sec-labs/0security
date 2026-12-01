---
title: Self-hosted trial guide
description: "Install 0 from this repository on Docker or Helm, connect an OpenAI-compatible endpoint or Amazon Bedrock, check it with a five-minute smoke test, wire Bitbucket and GitHub, and run a 40,000-line benchmark."
---

This guide takes an engineer from an empty machine to a working self-hosted 0 and a first benchmark. It covers Docker, Helm, Amazon Bedrock, Bitbucket and GitHub. It links to the full pages for each part and states what is not tested.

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
git clone --depth 1 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env
docker compose up -d
```

Edit `.env` before `docker compose up`. Set `ZERO_ACCESS_TOKEN` with `openssl rand -base64 32`, and uncomment the provider settings from the next section. Without a provider key the console starts but no scan can run. Open `http://127.0.0.1:48123` and enter the token. To reach the console from another machine, see [Server mode and Docker](/server-mode/#start-it).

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

If `docker compose pull` fails on Apple Silicon or another arm64 machine with `no matching manifest for linux/arm64/v8`, your image tag was published before multi-architecture images. Pull the amd64 image, which runs under emulation: set `DOCKER_DEFAULT_PLATFORM=linux/amd64` in the shell, or run `docker pull --platform linux/amd64 ghcr.io/0sec-labs/0security:latest`. Current releases and the nightly `edge` image list both `linux/amd64` and `linux/arm64`; check with `docker buildx imagetools inspect ghcr.io/0sec-labs/0security:edge`.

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

In Docker, the one-command version is:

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

0 sends the Bitbucket token as a bearer token. App passwords and email-and-token basic authentication do not work. The pull request is fetched with git, not with the token. Git uses the machine's own credentials, and `BITBUCKET_TOKEN` never reaches it. In a container, mount a clone whose `origin` is the Bitbucket repository, read-only, and give git credentials yourself. `sentinels bitbucket doctor` checks this with `--checkout`.

For GitHub, the token or `gh` login needs the access each feature uses:

- Pull request checks with the Action: the job permission `security-events: write`.
- Code scanning uploads from a Sentinel: the `security_events` scope for a classic token.
- Pull request comments: permission to comment on pull requests.
- Commit statuses: the status permission.

See [Pull request checks](/ci/) and [Sentinels](/sentinels/).

## Run a 40,000-line benchmark

Use a public Java project of about 40,000 lines so the result does not depend on your code. WebGoat at a pinned commit has 35,209 Java lines:

```bash
git clone https://github.com/WebGoat/WebGoat && cd WebGoat
git checkout 4e98f1cbbf896fdd06edcc9930515ebe0ade7c69
```

Check the size of the work first. `--plan` lists the entry points, the batches and a rough cost range, and makes no model request:

```bash
0security scan . --plan
```

Then run the audit in batches at concurrency 3, with a budget (the whole-scan time limit grows with the number of batches; add --timeout only to cap it):

```bash
0security scan . --batches on --concurrency 3 --budget 5 --format json -o webgoat.json
```

If it stops at the budget or the time limit, it exits with code 3 and keeps its findings. Continue it:

```bash
0security scan . --resume latest --batches on --concurrency 3 --budget 5 --format json -o webgoat.json
```

`--format` takes json, md, sarif, html or pdf. Use json for the agent's verdicts and guidance, and sarif for tools that read it.

Plan on about $1.1 to $1.3 and 11 to 13 minutes for each 10,000 lines with `gpt-6-luna` on OpenAI (measured 2026-11-30, default settings). That puts this 35,209-line audit at roughly $4 to $5 and 40 to 45 minutes, and one full-default run of it was still unfinished at 40 minutes and $3.87 (40 of 58 batches). Expect to use `--resume` once. Bedrock costs and speed differ. See [Plan the cost of a large estate](/cost/) for the conditions and for how `--budget` and `--resume` work.

## Limits

- Real Amazon Bedrock calls are not qualified. The Bedrock path is tested against a local stand-in and with unit tests, not against the AWS service.
- The stock image has no Docker, JDK or Maven. `findings fix --sandbox docker` and `sbom generate --resolve` need them. Run those on a host that has them. See [Server mode and Docker](/server-mode/).
- Bitbucket, Jenkins and Azure Pipelines integrations are tested with stand-in programs, not on live instances.
- The Terraform and Helm files have not been applied to a real AWS account or cluster.
- 0 runs on one node with one volume. It has no high availability.
- Dependency reachability labels are evidence from import lines. They are an estimate, not proof that vulnerable code runs.
- The benchmark above measures cost and time. It does not measure precision or recall.
