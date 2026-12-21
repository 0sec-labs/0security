---
title: Self-hosted trial guide
description: "Install 0 from this repository on Docker or Helm, connect an OpenAI-compatible endpoint or Amazon Bedrock, check it with a five-minute smoke test, wire Bitbucket and GitHub, and run a first audit on a 40,000-line repository."
---

Install 0 on Docker or Helm, connect a model, smoke-test it, then run a first audit. 0 covers code, dependencies and SBOM, AI apps and agents, infrastructure and CI configuration, and built artifacts; it triages findings, opens fix pull requests and produces evidence.

## Size the machine

Minimum 2 vCPU, 4 GB memory, 30 GB SSD; add about 1 vCPU and 1 to 2 GB per concurrent conversation. One replica. Larger sizes: [Sizing](/self-hosting/#sizing).

## Allow the network traffic

Open `ghcr.io`, `github.com`, your model endpoint (Bedrock: regional `bedrock-runtime` and AWS credential endpoints) and your Bitbucket or GitHub host. Set `DO_NOT_TRACK=1` to stop every other automatic call. See [Data flow](/data-flow/).

## Start with Docker

```bash
git clone --depth 1 --branch v0.49.0 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env
docker compose up -d
```

Before `up`, edit `.env`:

- `ZERO_IMAGE_TAG=v0.49.0`, to match the checkout.
- `ZERO_ACCESS_TOKEN`, from `openssl rand -base64 32`.
- One provider block (below). Without a provider key no scan can run.

Open `http://127.0.0.1:48123` and enter the token. Remote access: [Server mode](/server-mode/#start-it).

On arm64, `no matching manifest` means the tag is amd64 only: `export DOCKER_DEFAULT_PLATFORM=linux/amd64`.

## Start with Helm

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"
helm install zero deploy/helm/zero -n zero \
  --set secrets.existingSecret=zero-secrets \
  --set persistence.size=50Gi \
  --set model.provider=bedrock \
  --set model.name=eu.anthropic.claude-sonnet-5-5 \
  --set model.awsRegion=eu-central-1
helm test zero -n zero
kubectl port-forward svc/zero 48123:80 -n zero
```

The chart default volume (20Gi) is below the 30 GB minimum. Telemetry is on by default; add `DO_NOT_TRACK=1` under `extraEnv`. More values: [Run on Kubernetes with Helm](/self-hosting/#run-on-kubernetes-with-helm).

## Connect an OpenAI-compatible endpoint

For OpenAI, a gateway such as LiteLLM, or a local server, set in `.env`:

```bash
ZERO_SELECTED_PROVIDER=openai
OPENAI_API_KEY=sk-your-key
OPENAI_BASE_URL=https://api.openai.com/v1
ZERO_MODEL=gpt-6-luna
```

For a gateway, use its URL with the version path. 0 appends `/chat/completions`; set `OPENAI_WIRE_API=responses` if the server needs the Responses API.

## Connect Amazon Bedrock

Give the container an AWS role or credentials in `.env`, then:

```bash
ZERO_SELECTED_PROVIDER=bedrock
ZERO_MODEL=eu.anthropic.claude-sonnet-5-5
AWS_REGION=eu-central-1
```

The role needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the inference profile and its foundation model ([policy](/models/#amazon-bedrock)). On EC2 the instance metadata hop limit must be 2 or more.

To keep AWS credentials away from 0, put a LiteLLM proxy in front: [Bedrock through LiteLLM](/models/#enterprise-gateway-bedrock-through-litellm).

Pass `--model` with an exact ID on `scan`, `findings verify` and `findings fix`. 0 has no Bedrock prices except for Anthropic Claude and Amazon Nova, so `--budget` does not bound spend: also set `--timeout`, `--concurrency` and an AWS budget alarm.

## Run the smoke test

```bash
0security doctor
0security -p "Reply with the single word ready"
```

In Docker, prefix with `docker compose exec zero`. In the container `doctor` reports the OS sandbox unavailable (no `bwrap`); scans do not need it, but extensions that do will not run ([Sandboxing](/extensions/#sandboxing)).

Set `ZERO_RUNTIME_TRACE=1` to print the provider and model a prompt used.

## Connect Bitbucket and GitHub

**Bitbucket.** Create a token that reads pull requests, writes comments and writes Code Insights reports (repository access token on Cloud, HTTP access token on Data Center):

```bash
export BITBUCKET_TOKEN=...
0security sentinels bitbucket doctor --platform dc --repo PROJECT/repo --url https://bitbucket.example.com --checkout ~/code/repo
```

- The token is sent as a bearer token; app passwords and basic authentication do not work.
- `BITBUCKET_TOKEN` never reaches git; git uses the machine's own credentials.
- In a container, mount a read-only clone with Bitbucket as `origin`, and supply git credentials.
- `dubious ownership` (shown by `scan --diff` as "is not a git ref"): run `git config --global --add safe.directory /path`, only for a clone you made, since it trusts `.git/config`.

**GitHub.** Action checks need job permission `security-events: write`; code scanning uploads from profiles need the `security_events` scope; comments and commit statuses need their own permissions. See [Pull request checks](/ci/) and [Profiles](/sentinels/).

## Trial in an afternoon

A first audit of about 40,000 lines takes two to three hours. Use a [pinned install](/#install-a-specific-version), a budget of about $8 per command (`--budget` is per command, default $5) and a spending cap at your provider. Use a clean branch, or WebGoat at a pinned commit:

```bash
git clone https://github.com/WebGoat/WebGoat && cd WebGoat
git checkout 4e98f1cbbf896fdd06edcc9930515ebe0ade7c69
```

**1. Plan** (no model request):

```bash
0security scan . --plan
```

**2. Scan.** A scan of more than 10 batches runs 4 at a time by default and slows down by itself on rate limits and dropped connections. On a provider with a tight rate limit, pass `--concurrency 1`; at 3, some batches failed on v0.47.0, before that slowdown existed.

```bash
0security scan . --batches on --budget 8 --format json -o first.json
```

Without `--timeout`, the limit is the larger of 3600 seconds and batches times 180 seconds, printed at the start.

**3. Read the exit code.** 0: every batch reviewed. 3: partial; the last line is the resume command. 130 or 143: interrupted, partial report written, resume line printed. Other: failure. See [When a run stops](/cost/#when-a-run-stops).

**4. Resume** if given a command. Reviewed batches are not rerun or paid for again; entry points go first.

```bash
0security scan . --resume latest --batches on --budget 8 --format json -o second.json
```

**5. Export SARIF.** Only writes the report:

```bash
0security scan . --resume latest --batches on --budget 8 --format sarif -o scan.sarif
```

Formats: json, md, sarif, html, pdf. `findings export --scan <id>` merges all batches.

### What to expect

Measured on 2026-12-01 with `gpt-6-luna`, one run each. Precision on deliberately vulnerable repositories was 76 to 96 percent by hand-read samples; recall is not measured.

| Run | Time | Cost |
| --- | --- | --- |
| 19 files (about 1,500 lines), concurrency 1 | 8 min | $0.09 |
| All of WebGoat (35,209 lines, 58 batches), concurrency 1, flaky network: 52 of 58 batches after two commands | 108 min | $5.96 |

More: [Plan the cost of a large estate](/cost/).

## Limits

- Real Amazon Bedrock calls are not qualified: tested against a local stand-in only.
- The Bitbucket Pipelines, Jenkins and Azure Pipelines templates have not run in a live pipeline. The Code Insights upload and the pull request review ran on one Bitbucket Cloud test repository; Data Center is untested. See [What ran live](/ci/#what-ran-live).
- The Terraform and Helm files have not been applied to a real AWS account or cluster.
- The stock image has no Docker, JDK or Maven, which `findings fix --sandbox docker` and `sbom generate --resolve` need.
- One node, one volume.
- Reachability labels for dependencies come from import lines: an estimate, not proof.
