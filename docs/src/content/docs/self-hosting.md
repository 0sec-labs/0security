---
title: Self-hosting on Azure and AWS
description: Deploy the 0security container on Azure and AWS with persistent volumes, cloud secret stores, TLS ingress, automated backups, and upgrades.
---

Deploy the official image (`ghcr.io/0sec-labs/0security`) in your Azure or AWS tenant to keep scan records, findings, and conversation data on infrastructure you control.

:::caution[Cloud steps are untested]
Steps marked untested, the Helm chart and the EKS Terraform have not run on real accounts. Try them in a scratch account.
:::

For this single-replica setup, run the container as uid 1000 on `127.0.0.1:48123` behind a TLS proxy. Use a persistent disk for SQLite at `/data/.0/0.db`. Give the container exclusive access to that volume.

## Sizing

Start with at least 2 vCPU, 4 GB RAM, and 30 GB disk. Add about 1 vCPU and 1 to 2 GB RAM for each concurrent scan or fix conversation. For most teams, use 60 GB disk.

### Measured container sizing

Use these results as a starting point, then measure your own repository. The v0.48.0 end-to-end test used a pinned Java repository (WebGoat, about 570 files) on native arm64 Ubuntu 24.04. The test limited the container to the CPU and memory shown. The release was dated 2026-12-03 and the results were recorded in #1068 on 2026-12-08.

| Scan | Time | Memory and cost | Completes at |
| --- | --- | --- | --- |
| Scanner only | about 5 s at 4 CPUs, 13-14 s at 1 CPU | about 200 MB at 4 CPUs | 1 CPU / 2 GiB, and 512 MiB |
| Model scan of a pull request (3 batches, 40 files changed) | about 3 minutes | about $0.02, peak process memory about 300 MB | 1 CPU / 2 GiB |
| Model scan of the whole repository (56-58 batches) | about one batch per minute, so about an hour | keep 4 GiB for it | 4 GiB recommended |

- Do not size from amd64 under emulation: it is about 10 times slower.
- Install footprint is about 180 MB. The official image is 1.51 GB uncompressed (about 355 MB compressed per architecture).
- `0security scan --plan` prints an estimate of the batches and the cost before the scan. The default budget of $5 can stop a full scan early (exit code 3, findings so far kept); raise `--budget` or use `--resume`.

## AWS

### Run on EC2 with Docker Compose

Terraform, source build, OIDC and a teardown script: [Reference deployment on AWS](/aws-reference/).

Attach a 50 GB `gp3` EBS volume to an Ubuntu 24.04 instance (untested):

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
ZERO_IMAGE_TAG=v0.49.0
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

One EC2-launch-type task (`ghcr.io/0sec-labs/0security`, `secrets` from Secrets Manager or SSM mapped to `ZERO_ACCESS_TOKEN` and model keys) with host `/data` mounted at `/data`, `desiredCount: 1`, minimum healthy `0`, maximum `100`. Health check: `curl -fsS http://127.0.0.1:48123/healthz || exit 1`.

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

A filled-in example lives at `deploy/helm/zero/values.example.yaml`. Upgrade with `helm upgrade` and `image.tag` after a [backup](#scheduled-backups-and-restore); to roll back, restore it and pin the older tag. Deleting the release keeps the volume: delete the volume claim to remove the data.

Offline smoke tests (run in CI): `helm lint`, `helm template`, and `node --test scripts/helm-chart.test.mjs`.

### Create the cluster on EKS with Terraform

`deploy/terraform/eks` creates a VPC, an EKS cluster, an encrypted gp3 storage class, an IRSA role and the Helm release. Copy `terraform.tfvars.example` to `terraform.tfvars` and edit it, or pass `-var` flags.

```bash
cd deploy/terraform/eks
terraform init
terraform plan -var region=eu-central-1 \
  -var access_token="$(openssl rand -base64 32)" \
  -var 'bedrock_model_arns=["arn:aws:bedrock:eu-central-1:111122223333:inference-profile/*","arn:aws:bedrock:*::foundation-model/*"]'
```

Then `terraform apply` with the same variables. When `access_token` is set, Terraform creates the namespace Secret before the Helm release. Narrow both Bedrock ARNs to your models ([Amazon Bedrock](/models/#amazon-bedrock)). `cluster_endpoint_public_access_cidrs` opens the Kubernetes API; `chart_values` passes model and OIDC settings. Offline smoke tests: `terraform fmt -check`, `terraform validate`, and `node --test scripts/eks-terraform.test.mjs`.

## Azure

### Run on a VM with Docker Compose

Attach a 64 GB Premium SSD data disk to an Ubuntu 24.04 VM, then format, mount at `/data` (owner `1000:1000`, mode `700`) and add it to `/etc/fstab` as in the [EC2 steps](#run-on-ec2-with-docker-compose). Fetch the compose files and set the same `.env` variables.

Secrets (untested): give the VM a managed identity with the Key Vault Secrets User role, read `ZERO-ACCESS-TOKEN` with `az keyvault secret show`, and write it to `/opt/zero/.env` (mode `600`) as `ZERO_ACCESS_TOKEN`, plus `AZURE_OPENAI_API_KEY` if you use Azure OpenAI.

Ingress (untested): allow inbound TCP 80 and 443, then `docker compose --profile proxy up -d`. Or put Application Gateway or Front Door in front of port 48123 and set `ZERO_TRUSTED_PROXY` to its subnet.

## Scheduled backups and restore

With the plain compose file (named volume), use [Server mode: Back up](/server-mode/#back-up) only.

Never `cp` a live SQLite file. Take the online backup from [Server mode: Back up](/server-mode/#back-up), then date it:

```bash
mv ./zero-backup.db ./zero-backup-$(date +%F).db
```

Upload daily from cron (untested). Backups contain findings: encrypt them.

```bash
aws s3 cp ./zero-backup-$(date +%F).db s3://my-org-zero-backups/ --sse aws:kms --sse-kms-key-id alias/zero-backup-key
az storage blob upload --account-name zeroorgbackups --container-name db-backups \
  --file "./zero-backup-$(date +%F).db" --auth-mode login
```

Disk snapshots of a running service are crash-consistent only: add them behind the database backup, or stop the service first.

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

Migrations run on start and only go forward. To roll back, pin the previous tag and [restore](#restore) the pre-upgrade backup.

## Supported Linux systems

0security runs on Node.js 24 or newer. The foxguard scanner the installer adds is a native binary from the [foxguard releases](https://github.com/0sec-labs/foxguard/releases) and needs glibc 2.34 or newer (Ubuntu 22.04, Debian 12, Amazon Linux 2023 and later, arm64 and x86_64). Slim images need `curl` and `ca-certificates` installed first. On older or musl systems the installer removes foxguard and exits non-zero: use the container image, or set `INSTALL_FOXGUARD=0`.

For standalone console workers on Linux, make sure `ps` is on the service account’s `PATH`. On Debian and Ubuntu, it comes from `procps`, which the 0security engine image already includes. The host uses `ps` to confirm process ownership before starting or stopping the worker.

## Verify a release

- **Install script.** Find the package in `~/.0/bin/.0security` and the executables in `~/.0/bin`. Use `--modify-path` to update your shell startup files. Use `0` as an alias for `0security`. If your platform has no Foxguard release, the script installs 0security alone.
- **npm.** On Windows, macOS, and Linux, npm can add the matching `@0security/foxguard-<platform>` package as an optional dependency. It has no install scripts.
- **Source.** Fetch [Foxguard](https://github.com/0sec-labs/foxguard) with `bash scripts/fetch-foxguard.sh ~/.0/bin foxguard-<platform>`. The script verifies the checksum for the release in `deploy/foxguard.pin`. Set `ZERO_FOXGUARD_PATH` to the binary or put it on `PATH` as `foxguard`.

Use these environment variables with the [install script](/#install-a-specific-version).

| Variable | Effect |
| --- | --- |
| `RELEASE_BASE_URL` | Download checksums, the package and Foxguard from a release folder or mirror. |
| `INSTALL_DIR` | Change the install directory from `~/.0/bin`. The package lives in its `.0security` subdirectory. |
| `INSTALL_FOXGUARD` | Set to `0` to skip Foxguard or `force` to replace a manually installed copy. |

The script includes Foxguard on Apple Silicon macOS and x64 or ARM64 [Linux with glibc 2.34+](#supported-linux-systems).

Every release asset (the npm package `0security.tgz`, the `foxguard-<platform>` scanners, `install.sh`, `checksums.txt`, CycloneDX SBOM `0-sbom.cdx.json`) has a build-provenance attestation. With a logged-in [GitHub CLI](https://cli.github.com/):

```bash
gh attestation verify 0security.tgz --repo 0sec-labs/0security
gh attestation verify checksums.txt --repo 0sec-labs/0security
sha256sum --check --ignore-missing checksums.txt    # macOS: shasum -a 256 --check --ignore-missing checksums.txt
```

`install.sh` always checks the checksum. It verifies the attestation with an authenticated `gh` 2.49+ or prints offline verification commands and the package SHA-256. Set `INSTALL_ATTESTATION=require` to fail if verification is unavailable or `INSTALL_ATTESTATION=0` to skip it.

### Verify the signature

`checksums.txt` and the SBOM carry a keyless [Sigstore](https://docs.sigstore.dev) signature (`<file>.sigstore.json`):

```bash
cosign verify-blob --bundle checksums.txt.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/0sec-labs/0security/\.github/workflows/release\.yml@refs/(tags/v[0-9].*|heads/main)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  checksums.txt
```

`install.sh` runs this when `cosign` is installed and stops on a bad signature. `INSTALL_SIGNATURE=require` also stops when `cosign` is missing; `=0` skips it. Releases v0.45.0 and later are signed.

The `foxguard-<platform>` assets are copies of a pinned [foxguard release](https://github.com/0sec-labs/foxguard/releases): the release workflow checks each against the SHA-256 in `deploy/foxguard.pin` and the foxguard release's own attestation before it lists them in `checksums.txt`. To check one against its origin as well:

```bash
gh attestation verify foxguard-linux-x64 --repo 0sec-labs/foxguard
```

### Verify the container image

Images are signed by digest, with a signed SBOM attestation:

```bash
IMAGE=ghcr.io/0sec-labs/0security:v0.49.0
ID='^https://github\.com/0sec-labs/0security/\.github/workflows/docker-publish\.yml@refs/heads/main$'
ISSUER=https://token.actions.githubusercontent.com
cosign verify "$IMAGE" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
cosign verify-attestation --type cyclonedx "$IMAGE" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
```

In production, pin the digest `cosign verify` prints, not the tag. Audit dependencies with `0security sbom check 0-sbom.cdx.json` (lockfile dependencies only). Report vulnerabilities via the [security policy](https://github.com/0sec-labs/0security/security/policy).

## Air-gapped installation

With `DO_NOT_TRACK=1` and an in-network model endpoint, 0 makes no automatic call and contacts only that endpoint and hosts you name ([data flow](/data-flow/)). Limits:

- `verify-no-egress.mjs` covers the version, SBOM generation and a one-shot prompt only: also block outbound traffic.
- The offline installer checks file hashes only: compare the archive hash you recorded.
- Unavailable offline: update checks, public model prices, `sbom check` advisory lookups, `web_search`, remote extension sources.
- The bundle and Helm install are untested on a real isolated network. `pnpm test:airgap-offline` builds a bundle from a local build and installs and checks it in a container with no network.

The bundle needs a release that ships the npm package `0security.tgz`, so it must be newer than v0.49.0. `build-bundle.sh` refuses v0.49.0 and older, which shipped standalone binaries.

On a connected machine (needs Node.js 24 with npm and `cosign`; `docker` for `--image`), build a bundle. It holds the verified npm package, the Foxguard binary for the platform, an npm cache with every dependency, and optionally the image and chart. `--image` pulls the image for `--platform`: `linux/amd64` for `linux-x64`, `linux/arm64` for `linux-arm64`. Replace `0.50.0` with the release you bundle:

```bash
scripts/airgap/build-bundle.sh --version 0.50.0 --out ./bundle --platform linux-x64 --image --chart
tar cf 0-airgap-0.50.0.tar -C bundle . && shasum -a 256 0-airgap-0.50.0.tar
```

On the isolated machine (needs Node.js 24 with npm), compare the hash, then install. npm installs offline from the bundled cache, and the image is loaded into docker or podman:

```bash
mkdir 0-bundle && tar xf 0-airgap-0.50.0.tar -C 0-bundle
sh 0-bundle/install-bundle.sh
```

A bundle install never updates itself and never runs `install.sh`. Its update check, `config doctor upgrade` and the console's update card say to build a newer bundle instead.

For a cluster, push the image to your registry and set `image.repository` and `image.tag` in the [Helm chart](#run-on-kubernetes-with-helm).

Point every computer or pod at an in-network OpenAI-compatible gateway ([Custom and local providers](/models/#custom-and-local-providers)):

```bash
export DO_NOT_TRACK=1
export OPENAI_BASE_URL=https://models.internal.example/v1
export OPENAI_API_KEY=your-internal-gateway-key
export ZERO_SELECTED_PROVIDER=openai
export ZERO_MODEL=your-internal-model
```

The model must support tool calls.

Verify that nothing leaves. From a source checkout after `pnpm build`, this fails on any non-loopback connection. It runs `dist/0.js`; to check an installed copy, pass `--cli ~/.0/bin/.0security/lib/node_modules/0security/bin/0.js`:

```bash
node scripts/airgap/verify-no-egress.mjs
```

Strongest check, in the image with no network:

```bash
docker run --rm --network none --tmpfs /tmp:size=300m --entrypoint node \
  -v "$PWD/scripts/airgap:/airgap:ro" \
  ghcr.io/0sec-labs/0security:v0.49.0 /airgap/verify-no-egress.mjs --cli /app/dist/0.js
```

To update, [back up](#scheduled-backups-and-restore), build a new bundle and rerun the installer. To roll back, install the previous bundle and restore.

## Security hardening checklist

- Run as uid 1000, never `user: root`. Host volume mode `0700`, owner `1000:1000`.
- Bind port 48123 to `127.0.0.1` behind a TLS proxy. Never expose it on `0.0.0.0` without TLS.
- Set `ZERO_ALLOWED_HOSTS` to exactly your public hostname (other `Host` headers get 403).
- Set `ZERO_PUBLIC_URL=https://...` so session cookies carry `Secure`.
