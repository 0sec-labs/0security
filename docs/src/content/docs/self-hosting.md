---
title: Self-hosting on Azure and AWS
description: Deploy the 0security container on Azure and AWS with persistent volumes, cloud secret stores, TLS ingress, automated backups, and upgrades.
---

Run the official image (`ghcr.io/0sec-labs/0security`) in your own cloud tenant, so code analysis, findings and model conversations stay inside your perimeter.

:::caution[Cloud steps are untested]
The compose files, data-disk override and backup and restore commands were checked against the repository. Steps marked untested, and the Helm chart and EKS Terraform, have not run on real accounts. Try them in a scratch account first.
:::

## Architecture and constraints

A TLS ingress (Caddy, ALB or Application Gateway) forwards to one non-root container (uid 1000) on `127.0.0.1:48123`. Data is an embedded SQLite database at `/data/.0/0.db` on a persistent disk.

Run one replica and never mount the volume in more than one container: SQLite needs a single owner process. For recovery, use VM auto-recovery, snapshots and scheduled backups.

### Sizing

| Sizing | vCPU | RAM | Storage | AWS / Azure |
|---|---|---|---|---|
| Minimum | 2 | 4 GB | 30 GB | `t3.medium` / `Standard_B2s` |
| Standard | 4 | 8 GB | 60 GB | `t3.xlarge` or `m7g.large` / `Standard_D2s_v5` |
| High load | 8 | 16 GB | 120 GB | `m7g.xlarge` / `Standard_D4s_v5` |

Add about 1 vCPU and 1 to 2 GB of memory for each concurrent scan or fix Thread.

---

## AWS

### Run on EC2 with Docker Compose

For a source build with usage metrics off, OIDC sign-in and teardown, see [Reference deployment on AWS](/aws-reference/).

#### 1. Provision storage and compute (untested)

Launch an Ubuntu 24.04 LTS instance and attach a 50 GB `gp3` EBS volume as `/dev/sdf` (it appears as `/dev/nvme1n1` or `/dev/xvdf`).

```bash
sudo mkfs -t ext4 /dev/nvme1n1
sudo mkdir -p /data
sudo mount /dev/nvme1n1 /data
echo "/dev/nvme1n1 /data ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
sudo chown -R 1000:1000 /data
sudo chmod 700 /data
```

#### 2. IAM role and secrets (untested)

Store secrets in SSM Parameter Store (or Secrets Manager), not git:

```bash
aws ssm put-parameter --name "/zero/ZERO_ACCESS_TOKEN" --type "SecureString" --value "$(openssl rand -base64 32)"
aws ssm put-parameter --name "/zero/ANTHROPIC_API_KEY" --type "SecureString" --value "sk-ant-..."
aws ssm put-parameter --name "/zero/GH_TOKEN" --type "SecureString" --value "ghp_..."
```

Attach an IAM role to the instance that allows `ssm:GetParametersByPath` and `ssm:GetParameter` on `arn:aws:ssm:*:*:parameter/zero/*`.

Write the secrets to `.env` before the container starts:

```bash
mkdir -p /opt/zero
aws ssm get-parameters-by-path --path "/zero/" --with-decryption \
  --query "Parameters[*].[Name,Value]" --output text | \
  while read -r name val; do
    echo "$(basename "$name")=${val}"
  done > /opt/zero/.env
chmod 600 /opt/zero/.env
```

#### 3. Run the application

The data-disk override puts the database on `/data`, not in the named volume `zero-data`:

```bash
cd /opt/zero
BASE=https://raw.githubusercontent.com/0sec-labs/0security/main/deploy/compose
curl -fsSL $BASE/docker-compose.yml -o docker-compose.yml
curl -fsSL $BASE/Caddyfile -o Caddyfile
curl -fsSL $BASE/docker-compose.data-disk.yml -o docker-compose.data-disk.yml
```

Add your domain and network settings to `/opt/zero/.env`:

```bash
ZERO_DOMAIN=zero.internal.yourcompany.com
ZERO_PUBLIC_URL=https://zero.internal.yourcompany.com
ZERO_ALLOWED_HOSTS=zero.internal.yourcompany.com
ZERO_IMAGE_TAG=v0.48.0
COMPOSE_FILE=docker-compose.yml:docker-compose.data-disk.yml
ZERO_DATA_DIR=/data
```

`COMPOSE_FILE` makes every later `docker compose` command use both files. `ZERO_IMAGE_TAG` accepts `v0.48.0` or `0.48.0`. Start with automatic TLS through Caddy and check:

```bash
docker compose --profile proxy up -d
curl -fsS http://127.0.0.1:48123/readyz     # {"status":"ready"}
ls -l /data/.0/0.db                          # the database is on the mounted disk
```

`/readyz` returns 503 while the service starts or stops. `/healthz` only says the process is up.

---

### Run on ECS (untested)

- Use a cluster with the EC2 launch type (allows EBS attachments).
- One task with `ghcr.io/0sec-labs/0security:v0.48.0`: mount host `/data` at `/data`, map `secrets` (Secrets Manager or SSM) to `ZERO_ACCESS_TOKEN`, `ANTHROPIC_API_KEY` and similar, and set the health check to `curl -fsS http://127.0.0.1:48123/healthz || exit 1`.
- Service with `desiredCount: 1`, minimum healthy percent `0`, maximum percent `100`, so a deploy never starts a second container on the same volume.

---

### Run on Kubernetes with Helm

The chart in `deploy/helm/zero` runs one StatefulSet replica with one persistent volume, a network policy and an optional ingress. It rejects any replica count other than 1, unless you turn on the [shared database preview](/high-availability/).

Create a Secret first. Every key becomes an environment variable:

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"
```

Install (this example uses Amazon Bedrock through a pod role):

```bash
helm install zero deploy/helm/zero -n zero \
  --set secrets.existingSecret=zero-secrets \
  --set model.provider=bedrock \
  --set model.name=global.anthropic.claude-sonnet-4-5-20250929-v1:0 \
  --set model.awsRegion=eu-central-1 \
  --set ingress.enabled=true --set ingress.className=nginx --set ingress.host=0.example.com \
  --set ingress.tlsSecretName=zero-tls
helm test zero -n zero
```

Without an ingress, use `kubectl port-forward svc/zero-zero 48123:80 -n zero`. Values to set:

| Value | Purpose |
|---|---|
| `ingress.tlsSecretName` | TLS Secret for the host. If a load balancer terminates TLS and blocks plain HTTP, set `ingress.tlsTerminatedUpstream=true` instead. The chart refuses an ingress with neither. |
| `trustedProxy` | Addresses of your ingress controller, so `X-Forwarded-*` headers are trusted. |
| `networkPolicy.ingressFrom` | Namespace or pods of your ingress controller. Default: the `ingress-nginx` namespace. |
| `networkPolicy.egressCIDRs` | Where the console may connect on port 443. Narrow it to your VPC endpoints for the model. |
| `team.config` | [OIDC sign-in](/server-mode/#oidc-sign-in). Put the client secret in the Secret as `ZERO_TEAM_OIDC_SECRET`. |
| `serviceAccount.annotations` | IRSA role ARN on EKS, or client ID for Azure workload identity. For Azure OpenAI without a key, set `model.azureEntra=true`. See [Models](/models/). |
| `persistence.size` | Volume size. Default `20Gi`, below the 30 GB minimum above. |

Telemetry is on by default: add `DO_NOT_TRACK=1` under `extraEnv` to turn it off.

Upgrade with `helm upgrade` and `image.tag` after a [backup](#scheduled-backups-and-restore); migrations run on start. To roll back, restore the backup and pin the older tag. The volume is kept when you delete the release: delete the volume claim to remove the data. The chart does not set a read-only root file system.

### Create the cluster on EKS with Terraform

`deploy/terraform/eks` creates a VPC, an EKS cluster (EBS CSI driver, network policy enforcement), an encrypted gp3 storage class, an IAM role for the service account and a Helm release. Create the access token Secret in the namespace first:

```bash
cd deploy/terraform/eks
terraform init
terraform plan -var region=eu-central-1 -var access_token_secret_name=zero-secrets \
  -var 'bedrock_model_arns=["arn:aws:bedrock:eu-central-1:111122223333:inference-profile/*","arn:aws:bedrock:*::foundation-model/*"]'
```

Then run `terraform apply` with the same variables. The first ARN covers inference profiles (the default Bedrock model ID is one). Replace region and account and narrow both ARNs to your models ([Amazon Bedrock](/models/#amazon-bedrock)). Set `cluster_endpoint_public_access_cidrs` to open the Kubernetes API. Pass model and OIDC settings through `chart_values`.

---

## Azure

### Run on a VM with Docker Compose

#### 1. Compute and disk setup (untested)

Deploy an Ubuntu 24.04 LTS VM and attach a 64 GB Premium SSD (LRS) data disk:

```bash
sudo parted /dev/sdc --script mklabel gpt mkpart xfspart ext4 0% 100%
sudo mkfs.ext4 /dev/sdc1
sudo mkdir -p /data
sudo mount /dev/sdc1 /data
echo "/dev/sdc1 /data ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
sudo chown -R 1000:1000 /data
sudo chmod 700 /data
```

Then follow [Run the application](#3-run-the-application) for the compose files and the domain, `ZERO_PUBLIC_URL`, `ZERO_ALLOWED_HOSTS` and `COMPOSE_FILE` settings (append them to `.env`).

#### 2. Key Vault (untested)

Enable a system-assigned managed identity on the VM, grant it the Key Vault Secrets User role, and store `ZERO-ACCESS-TOKEN`, `AZURE-OPENAI-API-KEY` and `GH-TOKEN` in Key Vault. Write them to `.env` at startup:
   
```bash
az login --identity --allow-no-subscriptions
TOKEN=$(az keyvault secret show --vault-name "kv-zero-prod" --name "ZERO-ACCESS-TOKEN" --query value -o tsv)
KEY=$(az keyvault secret show --vault-name "kv-zero-prod" --name "AZURE-OPENAI-API-KEY" --query value -o tsv)

cat <<EOF > /opt/zero/.env
ZERO_ACCESS_TOKEN=${TOKEN}
AZURE_OPENAI_API_KEY=${KEY}
EOF
chmod 600 /opt/zero/.env
```

#### 3. Ingress and firewall (untested)

- In the network security group, allow inbound TCP 80 and 443.
- Run `docker compose --profile proxy up -d` to terminate TLS with Caddy.
- Or put an Application Gateway or Front Door in front of port 48123, and set `ZERO_TRUSTED_PROXY` to the gateway subnet.

---

## Scheduled backups and restore

Findings and audit logs live in `/data/.0/0.db`. This section assumes the data-disk override. With the plain compose file (named volume `zero-data`), use the volume steps in [Server mode: Back up](/server-mode/#back-up).

### 1. Online safe database backup

Never `cp` a live SQLite file. Take the online backup from [Server mode: Back up](/server-mode/#back-up) (it leaves `./zero-backup.db`), then date it:

```bash
mv ./zero-backup.db ./zero-backup-$(date +%F).db
```

### 2. Offsite upload to cloud object storage (untested)

Run daily from cron.

```bash
# AWS S3
aws s3 cp ./zero-backup-$(date +%F).db s3://my-org-zero-backups/$(date +%Y)/$(date +%m)/backup-$(date +%F).db \
  --sse aws:kms --sse-kms-key-id alias/zero-backup-key

# Azure Blob Storage
az storage blob upload \
  --account-name "zeroorgbackups" \
  --container-name "db-backups" \
  --file "./zero-backup-$(date +%F).db" \
  --name "$(date +%Y)/$(date +%m)/backup-$(date +%F).db" \
  --auth-mode login
```

### 3. Cloud disk snapshots (untested)

A snapshot of a running service is crash-consistent only. Use it behind the database backup, or run `docker compose stop zero` first. AWS: an Amazon Data Lifecycle Manager policy, daily, kept 14 days. Azure: Azure Backup or a disk snapshot policy.

### 4. Restore procedure

Needs `sqlite3` on the host (`sudo apt-get install -y sqlite3`). Run from `/opt/zero`.

1. Stop the service so nothing writes to the database:
   ```bash
   docker compose stop zero
   ```

2. Move the current database aside and remove its journal files (a leftover `-wal` or `-shm` would be applied to the restored database and corrupt it). If `mv` fails because there is no database yet, continue.
   ```bash
   sudo mv /data/.0/0.db /data/.0/0.db.before-restore
   sudo rm -f /data/.0/0.db-wal /data/.0/0.db-shm
   ```

3. Restore the backup and set the owner and mode:
   ```bash
   sudo cp ./zero-backup-2026-11-21.db /data/.0/0.db
   sudo chown 1000:1000 /data/.0/0.db
   sudo chmod 600 /data/.0/0.db
   ```

4. The output must be exactly `ok`. Otherwise do not start the service: repeat step 3 with another backup (the previous database is still at `0.db.before-restore`).
   ```bash
   sudo sqlite3 /data/.0/0.db 'PRAGMA integrity_check'
   ```

5. Start and wait for `{"status":"ready"}`. If it never appears, read `docker compose logs --tail 50 zero`.
   ```bash
   docker compose up -d zero
   for i in $(seq 1 30); do curl -fsS http://127.0.0.1:48123/readyz && break; sleep 2; done
   ```

6. Once the restored data looks right, delete `0.db.before-restore`: it contains findings.

---

## Supported Linux systems

The Linux binaries (`0security` and `foxguard`, x86_64 and arm64) need glibc 2.34 or newer: Ubuntu 22.04+, Debian 12+, Amazon Linux 2023. The release workflow tests Foxguard on these images before publishing.

`install.sh` runs `foxguard --version` after installing. If it cannot start (Amazon Linux 2 with glibc 2.26, Alpine with musl), the installer prints the error, removes the file and exits non-zero. Use the container image (`docker run ghcr.io/0sec-labs/0security:<version>`) or a newer base. `INSTALL_FOXGUARD=0` installs `0security` without Foxguard.

## Verify a release

Each release publishes binaries (`0security-<platform>`, also as `0-<platform>` so existing installs can update), `checksums.txt` (lists both names) and a CycloneDX SBOM (`0-sbom.cdx.json`). Every asset has a build-provenance attestation, which proves it was built by this repository's release workflow. With the [GitHub CLI](https://cli.github.com/) logged in, download an asset from the [release page](https://github.com/0sec-labs/0security/releases) and verify:

```bash
gh attestation verify 0security-linux-x64 --repo 0sec-labs/0security
gh attestation verify checksums.txt --repo 0sec-labs/0security
sha256sum --check --ignore-missing checksums.txt    # macOS: shasum -a 256 --check --ignore-missing checksums.txt
```

The install script does this for you: with `gh` logged in it verifies the `checksums.txt` attestation first, otherwise it prints a note and uses the plain checksum check. `INSTALL_ATTESTATION=require` fails instead; `INSTALL_ATTESTATION=0` skips it (air-gapped host or mirror). Neither disables the checksum comparison. To pin a version, see [Install a specific version](/#install-a-specific-version).

### Verify the signature

`checksums.txt` and the SBOM carry a keyless [Sigstore](https://docs.sigstore.dev) signature from the release workflow's identity (no signing key exists), in `<file>.sigstore.json`. With [cosign](https://docs.sigstore.dev/cosign/system_config/installation/), no GitHub login is needed:

```bash
cosign verify-blob --bundle checksums.txt.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/0sec-labs/0security/\.github/workflows/release\.yml@refs/(tags/v[0-9].*|heads/main)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  checksums.txt
```

The install script runs this check when `cosign` is installed and the release has a bundle, and stops on a bad signature. `INSTALL_SIGNATURE=require` also stops when `cosign` or the bundle is missing; `INSTALL_SIGNATURE=0` skips it (air-gapped host or internal mirror). Release v0.45.0 and later are signed.

### Verify the container image

Each image is signed by digest, with a CycloneDX SBOM attached as a signed attestation:

```bash
IMAGE=ghcr.io/0sec-labs/0security:v0.48.0
ID='^https://github\.com/0sec-labs/0security/\.github/workflows/docker-publish\.yml@refs/heads/main$'
ISSUER=https://token.actions.githubusercontent.com
cosign verify "$IMAGE" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
cosign verify-attestation --type cyclonedx "$IMAGE" --certificate-identity-regexp "$ID" --certificate-oidc-issuer "$ISSUER"
```

In production, pin the image by the digest `cosign verify` prints, not by tag.

Audit a release's dependencies with the SBOM:

```bash
0security sbom check 0-sbom.cdx.json
```

Builds are not bit-for-bit reproducible: the attestation, not a local rebuild, is the evidence of origin. The SBOM lists lockfile dependencies, not the bundled runtime.

To report a vulnerability, see the [security policy](https://github.com/0sec-labs/0security/security/policy).

---

## Upgrades and rollbacks

### Upgrades

Take a [backup](#1-online-safe-database-backup), set `ZERO_IMAGE_TAG=v<new version>` in `/opt/zero/.env`, then pull and recreate ([Server mode: Upgrade](/server-mode/#upgrade)). Migrations run on start.
   ```bash
   docker compose pull zero && docker compose up -d zero
   docker compose logs --tail 50 zero
   ```

### Rollbacks

Migrations only go forward, so a rollback needs the pre-upgrade database. Pin the previous tag in `/opt/zero/.env` (for example `ZERO_IMAGE_TAG=v0.48.0`), then run the [restore procedure](#4-restore-procedure) with the pre-upgrade backup.

---

## Air-gapped installation

Carry 0 in on removable media, install it, and point it at a model endpoint inside the network.

### What you can claim

With `DO_NOT_TRACK=1` and an in-network model endpoint, 0 makes no automatic call and contacts only that endpoint and hosts you name ([data flow](/data-flow/)). `verify-no-egress.mjs` (below) passed for the version, SBOM generation and a one-shot prompt, including with `--network none`. Limits:

- It covers those commands only. Also block outbound traffic from the 0 hosts at the network.
- The signature is verified at build time. The offline installer checks file hashes only, so compare the archive hash you recorded.
- Not available offline: update checks, public model prices, advisory lookups (`sbom check`), `web_search`, remote extension sources, SBOM build-tool resolution.
- The bundle and Helm install have not run on a real isolated network.

### Build the bundle on a connected machine

Downloads the release binary, verifies its checksum and signature, and packs it with a manifest. `--image` adds the `linux/amd64` image, `--chart` the Helm chart. Needs `cosign`, and `docker` for the image.

```bash
scripts/airgap/build-bundle.sh --version 0.45.0 --out ./bundle --platform linux-x64 --image --chart
tar cf 0-airgap-0.45.0.tar -C bundle . && shasum -a 256 0-airgap-0.45.0.tar
```

### Install on the isolated machine

Copy the archive across, compare the hash you recorded, then install:

```bash
mkdir 0-bundle && tar xf 0-airgap-0.45.0.tar -C 0-bundle
sh 0-bundle/install-bundle.sh
```

It checks every file against the manifest, installs `0security` and the `0` alias, and loads the image into docker or podman, with no network request. For a cluster, push the image to your registry and set `image.repository` and `image.tag` in the [Helm chart](#run-on-kubernetes-with-helm).

### Point 0 at an offline model

Use an in-network gateway as an OpenAI-compatible endpoint ([Custom and local providers](/models/#custom-and-local-providers)). Set on every computer or pod that runs 0:

```bash
export DO_NOT_TRACK=1
export OPENAI_BASE_URL=https://models.internal.example/v1
export OPENAI_API_KEY=your-internal-gateway-key
export ZERO_SELECTED_PROVIDER=openai
export ZERO_MODEL=your-internal-model
```

The model must support tool calls. Models without a built-in price show no cost.

### Verify that nothing leaves

From a source checkout, after `pnpm --filter @0/engine build && pnpm --filter @0/cli build`, this runs 0 with `DO_NOT_TRACK=1` against a local stub model and fails on any non-loopback connection. A control run without `DO_NOT_TRACK` must be seen trying to send telemetry. It checks automatic calls only.

```bash
node scripts/airgap/verify-no-egress.mjs
```

Strongest check, inside the image with no network:

```bash
docker run --rm --network none --tmpfs /tmp:size=300m --entrypoint node \
  -v "$PWD/scripts/airgap:/airgap:ro" \
  ghcr.io/0sec-labs/0security:v0.48.0 /airgap/verify-no-egress.mjs --cli /app/dist/0.js
```

### Update

Build with the new version, carry it in and rerun the installer, after a [backup](#scheduled-backups-and-restore). To roll back, install the previous bundle and restore the backup.

---

## Security hardening checklist

- Run as the `ubuntu` user (uid 1000); never `user: root`. Mount the host volume with mode `0700`, owned by `1000:1000`.
- Bind port 48123 to `127.0.0.1` behind a local proxy such as Caddy. Never expose it on `0.0.0.0` without TLS termination.
- Set `ZERO_ALLOWED_HOSTS` to exactly your public hostname (other `Host` headers get 403).
- Set `ZERO_PUBLIC_URL=https://...` so session cookies carry `Secure`.
