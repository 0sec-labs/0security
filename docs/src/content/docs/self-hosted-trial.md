---
title: Self-hosted trial guide
description: Try 0security with Docker or Helm and verify your model connection.
---

Choose Docker or Helm, connect a model, then run a smoke test and your first audit.

## Size the machine

Use one replica, 2 vCPUs, 4 GB RAM and 30 GB SSD minimum. See [Sizing](/self-hosting/#sizing).

## Allow the network traffic

Allow `ghcr.io`, `github.com`, model and git hosts. Bedrock needs regional runtime and credential endpoints. Disable automatic calls with `DO_NOT_TRACK=1` ([Data flow](/data-flow/)).

## Start with Docker

```bash
git clone --depth 1 --branch v0.49.0 https://github.com/0sec-labs/0security && cd 0security/deploy/compose
cp .env.example .env
```

Edit `.env` before you start the container.

- Set `ZERO_IMAGE_TAG=v0.49.0` to match the checkout.
- Generate `ZERO_ACCESS_TOKEN` with `openssl rand -base64 32`.
- Configure one model provider using the examples below. Scans require provider credentials.

```bash
docker compose up -d
```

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

Increase storage from 20Gi to at least 30 GB. Set `extraEnv.DO_NOT_TRACK=1` to disable telemetry. See [Run on Kubernetes with Helm](/self-hosting/#run-on-kubernetes-with-helm).

## Connect an OpenAI-compatible endpoint

For OpenAI, a gateway such as LiteLLM, or a local server, set in `.env`:

```bash
ZERO_SELECTED_PROVIDER=openai
OPENAI_API_KEY=sk-your-key
OPENAI_BASE_URL=https://api.openai.com/v1
ZERO_MODEL=gpt-6-luna
```

Include the gateway version path. 0 appends `/chat/completions` unless `OPENAI_WIRE_API=responses`.

## Connect Amazon Bedrock

Give the container an AWS role or credentials in `.env`, then:

```bash
ZERO_SELECTED_PROVIDER=bedrock
ZERO_MODEL=eu.anthropic.claude-sonnet-5-5
AWS_REGION=eu-central-1
```

Grant `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on both profile and model ([policy](/models/#amazon-bedrock)). EC2 metadata needs ≥2 hops.

To keep AWS credentials away from 0, put a LiteLLM proxy in front: [Bedrock through LiteLLM](/models/#enterprise-gateway-bedrock-through-litellm).

Pass an exact model ID with `--model` on `scan`, `findings verify` and `findings fix`.

:::caution[Bedrock spending]
Only Claude and Nova have Bedrock prices. For others, supplement `--budget` with `--timeout`, `--concurrency` and AWS budget alerts.
:::

## Run the smoke test

```bash
0security doctor
0security -p "Reply with the single word ready"
```

Prefix Docker commands with `docker compose exec zero`. Missing `bwrap` affects sandbox-dependent extensions only ([Sandboxing](/extensions/#sandboxing)).

Set `ZERO_RUNTIME_TRACE=1` to print the provider and model a prompt used.

## Connect Bitbucket and GitHub

**Bitbucket.** Allow PR reads, comments and Code Insights reports. Use Cloud repository or Data Center HTTP tokens.

```bash
export BITBUCKET_TOKEN=...
0security sentinels bitbucket doctor --platform dc --repo PROJECT/repo --url https://bitbucket.example.com --checkout ~/code/repo
```

- The token is sent as a bearer token; app passwords and basic authentication do not work.
- `BITBUCKET_TOKEN` never reaches git; git uses the machine's own credentials.
- In a container, mount a read-only clone with Bitbucket as `origin`, and supply git credentials.
- For `dubious ownership`, use `git config --global --add safe.directory /path` only on your own trusted clone.

**GitHub.** Grant Actions `security-events: write` and profiles `security_events`. Authorize comments and statuses separately. See [Pull request checks](/ci/) and [Profiles](/sentinels/).

## Trial in an afternoon

Allow 2–3 hours for 40,000 lines. Use a [pinned install](/#install-a-specific-version), a provider spending cap and about $8 per command (`--budget` defaults to $5). Start on a clean branch or pinned WebGoat.

```bash
git clone https://github.com/WebGoat/WebGoat && cd WebGoat
git checkout 4e98f1cbbf896fdd06edcc9930515ebe0ade7c69
```

**1. Plan** (no model request):

```bash
0security scan . --plan
```

**2. Scan.** For tight rate limits, set `--concurrency 1`.

```bash
0security scan . --batches on --budget 8 --format json -o first.json
```

Default timeout is 3,600 seconds or 180 seconds per batch, whichever is longer.

**3. Check the exit code.** See [When a run stops](/cost/#when-a-run-stops).

| Code | Result |
| --- | --- |
| `0` | All batches reviewed. |
| `3` | Partial review. The last line shows the resume command. |
| `130` or `143` | Interrupted. The CLI writes a partial report and prints the resume command. |
| Other | The scan failed. |

**4. Resume.** Completed batches incur no new charges.

```bash
0security scan . --resume latest --batches on --budget 8 --format json -o second.json
```

**5. Export SARIF.** Only writes the report:

```bash
0security scan . --resume latest --batches on --budget 8 --format sarif -o scan.sarif
```

Formats: json, md, sarif, html, pdf. `findings export --scan <id>` merges all batches.

### What to expect

One `gpt-6-luna` run each (2026-12-01). Manual samples showed 76–96% precision. Recall remains unmeasured.

| Run | Time | Cost |
| --- | --- | --- |
| 19 files (about 1,500 lines), concurrency 1 | 8 min | $0.09 |
| All of WebGoat (35,209 lines, 58 batches), concurrency 1, flaky network: 52 of 58 batches after two commands | 108 min | $5.96 |

More: [Plan the cost of a large estate](/cost/).

## Limits

- Real Amazon Bedrock calls are not qualified: tested against a local stand-in only.
- Only Bitbucket Cloud tested live. See [What ran live](/ci/#what-ran-live).
- The Terraform and Helm files have not been applied to a real AWS account or cluster.
- The stock image has no Docker, JDK or Maven, which `findings fix --sandbox docker` and `sbom generate --resolve` need.
- One node, one volume.
- Reachability labels for dependencies come from import lines: an estimate, not proof.
