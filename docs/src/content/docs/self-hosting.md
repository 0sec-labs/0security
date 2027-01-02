---
title: Self-hosting on Azure and AWS
description: Deploy 0security on Azure or AWS with TLS, persistent storage and backups.
---

Deploy `ghcr.io/0sec-labs/0security` in Azure or AWS to keep scan records, findings, and conversations on your infrastructure.

:::caution[Cloud steps are untested]
Test cloud steps, Helm and EKS Terraform in a scratch account.
:::

Run one replica behind TLS. Mount dedicated storage for `/data/.0/0.db`.

## Sizing

Minimum 2 vCPUs, 4 GB RAM and 30 GB disk (60 GB recommended). Add 1 vCPU and 1–2 GB per concurrent scan or fix conversation.

### Measured container sizing

WebGoat benchmark (#1068, v0.48.0, ~570 files, native arm64 Ubuntu 24.04). Measure your own repository.

| Scan | Time | Memory and cost | Completes at |
| --- | --- | --- | --- |
| Scanner only | about 5 s at 4 CPUs, 13-14 s at 1 CPU | about 200 MB at 4 CPUs | 1 CPU / 2 GiB, and 512 MiB |
| Model scan of a pull request (3 batches, 40 files changed) | about 3 minutes | about $0.02, peak process memory about 300 MB | 1 CPU / 2 GiB |
| Model scan of the whole repository (56-58 batches) | about one batch per minute, so about an hour | keep 4 GiB for it | 4 GiB recommended |

- Do not size from amd64 under emulation: it is about 10 times slower.
- Allow 180 MB installed or 1.51 GB for the image (~355 MB compressed).
- Estimate with `0security scan --plan`. Budget exhausted (exit 3)? Increase `--budget` or use `--resume`.

## AWS

### Run on EC2 with Docker Compose

Terraform, source build, OIDC and a teardown script: [Reference deployment on AWS](/aws-reference/).

Attach blank 50 GB `gp3` storage to Ubuntu 24.04. **Verify the device before formatting.**

```bash
sudo mkfs -t ext4 /dev/nvme1n1
sudo mkdir -p /data && sudo mount /dev/nvme1n1 /data
echo "/dev/nvme1n1 /data ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
sudo chown -R 1000:1000 /data && sudo chmod 700 /data
```

Keep secrets in SSM Parameter Store, never in git (untested). The instance role needs `ssm:GetParametersByPath` on `parameter/zero/*`:

```bash
aws ssm put-parameter --name "/zero/ZERO_ACCESS_TOKEN" --type SecureString --value "$(openssl rand -base64 32)"
aws ssm put-parameter --name "/zero/ANTHROPIC_API_KEY" --type SecureString --value "sk-ant-..."
mkdir -p /opt/zero
aws ssm get-parameters-by-path --path "/zero/" --with-decryption \
  --query "Parameters[*].[Name,Value]" --output text | \
  while read -r name val; do echo "$(basename "$name")=${val}"; done > /opt/zero/.env
chmod 600 /opt/zero/.env
```

Fetch the compose files:

```bash
cd /opt/zero
BASE=https://raw.githubusercontent.com/0sec-labs/0security/main/deploy/compose
for f in docker-compose.yml Caddyfile docker-compose.data-disk.yml; do curl -fsSL $BASE/$f -o $f; done
```

Append to `/opt/zero/.env` (`COMPOSE_FILE` puts the database on `/data`):

```bash
ZERO_DOMAIN=zero.internal.yourcompany.com
ZERO_PUBLIC_URL=https://zero.internal.yourcompany.com
ZERO_ALLOWED_HOSTS=zero.internal.yourcompany.com
ZERO_IMAGE_TAG=v0.50.0
COMPOSE_FILE=docker-compose.yml:docker-compose.data-disk.yml
ZERO_DATA_DIR=/data
```

Start with automatic TLS (Caddy):

```bash
docker compose --profile proxy up -d
curl -fsS http://127.0.0.1:48123/readyz     # {"status":"ready"}
```

`/readyz` returns 503 while starting or stopping.

### Run on ECS (untested)

Run one EC2 task with `ghcr.io/0sec-labs/0security`.

- Mount the host’s `/data` directory at `/data`.
- Supply `ZERO_ACCESS_TOKEN` and model keys through `secrets` from Secrets Manager or SSM.
- Set `desiredCount: 1`, minimum healthy `0` and maximum `100`.
- Use `curl -fsS http://127.0.0.1:48123/healthz || exit 1` for the health check.

### Run on Kubernetes with Helm

`deploy/helm/zero` runs one StatefulSet replica and rejects more unless you enable the [shared database preview](/high-availability/).

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"

helm install zero deploy/helm/zero -n zero \
  --set secrets.existingSecret=zero-secrets \
  --set model.provider=bedrock \
  --set model.name=global.anthropic.claude-sonnet-5-5 --set model.awsRegion=eu-central-1 \
  --set ingress.enabled=true --set ingress.className=nginx --set ingress.host=0.example.com \
  --set ingress.tlsSecretName=zero-tls
helm test zero -n zero
```

Without an ingress: `kubectl port-forward svc/zero 48123:80 -n zero` (release name `zero`).

| Value | Purpose |
|---|---|
| `ingress.tlsSecretName` | TLS Secret. Behind a load balancer that terminates TLS, set `ingress.tlsTerminatedUpstream=true` instead. An ingress with neither is refused. |
| `trustedProxy` | Ingress controller addresses. |
| `networkPolicy.ingressFrom` | Ingress controller namespace or pods. Default `ingress-nginx`. |
| `networkPolicy.egressCIDRs` | Port 443 egress. Narrow to your model endpoints. |
| `team.config` | [OIDC sign-in](/server-mode/#oidc-sign-in). Client secret goes in the Secret as `ZERO_TEAM_OIDC_SECRET`. |
| `serviceAccount.annotations` | IRSA role ARN (EKS) or Azure workload identity client ID. For keyless Azure OpenAI set `model.azureEntra=true` ([Models](/models/)). |
| `persistence.size` | Default `20Gi`: raise to 30 GB or more. |
| `persistence.storageClassName` | Storage class for the volume claim. Empty uses the cluster default. |
| `model.provider` / `model.name` / `model.baseUrl` | Model endpoint (`ZERO_SELECTED_PROVIDER`, `ZERO_MODEL`, and `BEDROCK_BASE_URL` or `AZURE_OPENAI_BASE_URL`). |
| `extraEnv` | Telemetry is on by default: add `DO_NOT_TRACK=1`. |

Customize `deploy/helm/zero/values.example.yaml`. Take a [backup](#scheduled-backups-and-restore) before `helm upgrade`. Rollback requires restoring data and pinning the previous tag. Uninstall retains the volume claim.

Offline smoke tests (run in CI): `helm lint`, `helm template`, and `node --test scripts/helm-chart.test.mjs`.

### Create the cluster on EKS with Terraform

Copy `terraform.tfvars.example` to `terraform.tfvars` under `deploy/terraform/eks` or supply `-var`.

```bash
cd deploy/terraform/eks
terraform init
terraform plan -var region=eu-central-1 \
  -var access_token="$(openssl rand -base64 32)" \
  -var 'bedrock_model_arns=["arn:aws:bedrock:eu-central-1:111122223333:inference-profile/*","arn:aws:bedrock:*::foundation-model/*"]'
```

Run `terraform apply` with matching variables. `access_token` provisions the Secret.

- Restrict both Bedrock ARNs to your models ([Amazon Bedrock](/models/#amazon-bedrock)).
- Use `cluster_endpoint_public_access_cidrs` to allow access to the Kubernetes API.
- Pass model and OIDC settings in `chart_values`.

Run `terraform fmt -check`, `terraform validate` and `node --test scripts/eks-terraform.test.mjs` to test offline.

## Azure

### Run on a VM with Docker Compose

Attach a 64 GB Premium SSD to Ubuntu 24.04. Repeat the [EC2 steps](#run-on-ec2-with-docker-compose) for `/data`, Compose and `.env`.

Grant Key Vault Secrets User to the managed identity. Use `az keyvault secret show` to populate `/opt/zero/.env` (600) with `ZERO_ACCESS_TOKEN` and optional `AZURE_OPENAI_API_KEY`.

Allow TCP 80 and 443 for `docker compose --profile proxy up -d`. For Application Gateway or Front Door, trust only its subnet via `ZERO_TRUSTED_PROXY`.

## Scheduled backups and restore

For named volumes, use [Server mode: Back up](/server-mode/#back-up). The steps below require a mounted `/data` disk.

Use SQLite `.backup` on `/data/.0/0.db` to create `/opt/zero/zero-backup.db`. Never copy live SQLite files. See also [volume backup instructions](/server-mode/#back-up).

```bash
mv ./zero-backup.db ./zero-backup-$(date +%F).db
```

Upload daily from cron (untested). Backups contain findings: encrypt them.

```bash
aws s3 cp ./zero-backup-$(date +%F).db s3://my-org-zero-backups/ --sse aws:kms --sse-kms-key-id alias/zero-backup-key
az storage blob upload --account-name zeroorgbackups --container-name db-backups \
  --file "./zero-backup-$(date +%F).db" --auth-mode login
```

Stop before snapshotting. Live snapshots provide crash consistency only.

### Restore

Needs `sqlite3`. Run from `/opt/zero`.

```bash
docker compose stop zero
sudo mv /data/.0/0.db /data/.0/0.db.before-restore    # ignore failure if no database yet
sudo rm -f /data/.0/0.db-wal /data/.0/0.db-shm        # stale journals corrupt the restored database
sudo cp ./zero-backup-2026-11-21.db /data/.0/0.db
sudo chown 1000:1000 /data/.0/0.db && sudo chmod 600 /data/.0/0.db
sudo sqlite3 /data/.0/0.db 'PRAGMA integrity_check'   # must print exactly: ok
```

If the check prints anything else, restore another backup instead. Then:

```bash
docker compose up -d zero
for i in $(seq 1 30); do curl -fsS http://127.0.0.1:48123/readyz && break; sleep 2; done
```

Delete `0.db.before-restore` once the data looks right: it contains findings.

## Upgrades and rollbacks

[Back up](#scheduled-backups-and-restore), set `ZERO_IMAGE_TAG=v<new version>` in `/opt/zero/.env`, then ([Server mode: Upgrade](/server-mode/#upgrade)):

```bash
docker compose pull zero && docker compose up -d zero
```

To roll back, pin the previous image and [restore](#restore) your backup.

## Supported Linux systems

Use Node.js 24 or later. The installer downloads a native binary from the [foxguard releases](https://github.com/0sec-labs/foxguard/releases).

- Use glibc 2.34+ on arm64 or x86_64 (Ubuntu 22.04+, Debian 12+, Amazon Linux 2023+).
- **Slim images** need `curl` and `ca-certificates` before installation.
- For musl or older glibc, use Docker or `INSTALL_FOXGUARD=0`. Otherwise installation fails.

Standalone workers need `ps` on `PATH` (`procps` on Debian and Ubuntu).

## Verify a release

v0.49.0 installs a standalone binary. For releases with `0security.tgz`, choose a setup below.

- **Script** installs `0security` and `0` in `~/.0/bin`. Use `--modify-path` to update shell files.
- **npm** optionally installs `@0security/foxguard-<platform>`.
- **Source** users fetch [Foxguard](https://github.com/0sec-labs/foxguard) via `bash scripts/fetch-foxguard.sh ~/.0/bin foxguard-<platform>`. Set `ZERO_FOXGUARD_PATH` or update `PATH`.

Use these environment variables with the [install script](/#install-a-specific-version).

| Variable | Effect |
| --- | --- |
| `RELEASE_BASE_URL` | Download checksums, the package and Foxguard from a release folder or mirror. |
| `INSTALL_DIR` | Change the install directory from `~/.0/bin`. The package lives in its `.0security` subdirectory. |
| `INSTALL_FOXGUARD` | Set to `0` to skip Foxguard or `force` to replace a manually installed copy. |

The script includes Foxguard on Apple Silicon macOS and x64 or ARM64 [Linux with glibc 2.34+](#supported-linux-systems).

Verify build provenance for `0security.tgz`, `foxguard-<platform>`, `install.sh`, `checksums.txt` and `0-sbom.cdx.json` with an authenticated [GitHub CLI](https://cli.github.com/).

```bash
gh attestation verify 0security.tgz --repo 0sec-labs/0security
gh attestation verify checksums.txt --repo 0sec-labs/0security
sha256sum --check --ignore-missing checksums.txt    # macOS: shasum -a 256 --check --ignore-missing checksums.txt
```

`install.sh` checks SHA-256. Attestations need authenticated `gh` 2.49+. Set `INSTALL_ATTESTATION=require` to enforce or `INSTALL_ATTESTATION=0` to skip.

### Verify the signature

`checksums.txt` and the SBOM carry a keyless [Sigstore](https://docs.sigstore.dev) signature (`<file>.sigstore.json`):

```bash
cosign verify-blob --bundle checksums.txt.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/0sec-labs/0security/\.github/workflows/release\.yml@refs/(tags/v[0-9].*|heads/main)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  checksums.txt
```

Since v0.45.0, `install.sh` rejects invalid signatures when `cosign` is installed. Require it with `INSTALL_SIGNATURE=require` or skip with `INSTALL_SIGNATURE=0`.

Verify the [foxguard release](https://github.com/0sec-labs/foxguard/releases) pinned in `deploy/foxguard.pin`.

```bash
gh attestation verify foxguard-linux-x64 --repo 0sec-labs/foxguard
```

### Verify the container image

Images are signed by digest, with a signed SBOM attestation:

```bash
IMAGE=ghcr.io/0sec-labs/0security:v0.50.0
ID='^https://github\.com/0sec-labs/0security/\.github/workflows/docker-publish\.yml@refs/heads/main$'
ISSUER=https://token.actions.githubusercontent.com
cosign verify "$IMAGE" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
cosign verify-attestation --type cyclonedx "$IMAGE" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
```

Pin the verified digest. Check lockfile dependencies with `0security sbom check 0-sbom.cdx.json`. Report vulnerabilities via the [security policy](https://github.com/0sec-labs/0security/security/policy).

## Air-gapped installation

Block external traffic. Use `DO_NOT_TRACK=1` and an internal model endpoint ([data flow](/data-flow/)).

- `verify-no-egress.mjs` checks only version, SBOM generation and one prompt.
- Verify archive hashes separately.
- Offline mode excludes updates, public prices, advisories, `web_search` and remote extensions.
- Real isolated deployments remain untested. `pnpm test:airgap-offline` uses a disconnected container.

Choose a release newer than v0.49.0. `build-bundle.sh` requires `0security.tgz` and rejects earlier standalone releases.

Install Node.js 24, npm, `cosign` and Docker (`--image`) on a connected machine. Replace `0.50.0` below.

Choose `linux-x64` or `linux-arm64` to match your target.

```bash
scripts/airgap/build-bundle.sh --version 0.50.0 --out ./bundle --platform linux-x64 --image --chart
tar cf 0-airgap-0.50.0.tar -C bundle . && shasum -a 256 0-airgap-0.50.0.tar
```

On the isolated host, install Node.js 24 and npm. Verify hashes. Use Docker or Podman for images.

```bash
mkdir 0-bundle && tar xf 0-airgap-0.50.0.tar -C 0-bundle
sh 0-bundle/install-bundle.sh
```

For clusters, publish internally and set [Helm chart](#run-on-kubernetes-with-helm) values `image.repository` and `image.tag`.

Point every environment or pod at an in-network OpenAI-compatible gateway ([Custom and local providers](/models/#custom-and-local-providers)):

```bash
export DO_NOT_TRACK=1
export OPENAI_BASE_URL=https://models.internal.example/v1
export OPENAI_API_KEY=your-internal-gateway-key
export ZERO_SELECTED_PROVIDER=openai
export ZERO_MODEL=your-internal-model
```

The model must support tool calls.

After `pnpm build`, test `dist/0.js` for non-loopback connections. To check an installed copy, pass `--cli ~/.0/bin/.0security/lib/node_modules/0security/bin/0.js`.

```bash
node scripts/airgap/verify-no-egress.mjs
```

Strongest check, in the image with no network:

```bash
docker run --rm --network none --tmpfs /tmp:size=300m --entrypoint node \
  -v "$PWD/scripts/airgap:/airgap:ro" \
  ghcr.io/0sec-labs/0security:v0.50.0 /airgap/verify-no-egress.mjs --cli /app/dist/0.js
```

To update, [back up](#scheduled-backups-and-restore) and reinstall a fresh bundle. Restore the previous bundle and data to roll back.

## Security hardening checklist

- Run as uid 1000, never `user: root`. Host volume mode `0700`, owner `1000:1000`.
- Bind port 48123 to `127.0.0.1` behind a TLS proxy. Never expose it on `0.0.0.0` without TLS.
- Set `ZERO_ALLOWED_HOSTS` to exactly your public hostname (other `Host` headers get 403).
- Set `ZERO_PUBLIC_URL=https://...` so session cookies carry `Secure`.
