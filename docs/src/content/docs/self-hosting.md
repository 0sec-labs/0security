---
title: Self-hosting on Azure and AWS
description: Deploy the 0security container on Azure and AWS with persistent volumes, cloud secret stores, TLS ingress, automated backups, and upgrades.
---

Run 0 in your own cloud tenant to keep code analysis, findings and model conversations inside your perimeter. This guide runs the official image (`ghcr.io/0sec-labs/0security`) on AWS and Azure with a persistent disk, a secret store, TLS ingress, backups and upgrades.

:::caution[Cloud steps are untested]
We checked the container, compose files, data-disk override, and backup and restore procedure against the repository. We rendered the override with `docker-compose config`. We have not run the AWS and Azure steps against real accounts: instance and disk setup, IAM and Key Vault, ECS, S3 and Blob uploads, and snapshot policies. Each is marked untested. Try them in a scratch account and adjust names, device paths and policies.
:::

## Architecture and constraints

0 is a single-node application:

```
                  Internet / Corporate Network
                               │
                               ▼
               ┌───────────────────────────────┐
               │    TLS Ingress (Ports 80/443) │
               │     Caddy, AWS ALB, or AGW    │
               └───────────────┬───────────────┘
                               │ HTTPS / Reverse Proxy
                               ▼
               ┌───────────────────────────────┐
               │   0 Server Container (Docker) │
               │   Runs as non-root (uid 1000) │
               │      Binds 127.0.0.1:48123    │
               └───────────────┬───────────────┘
                               │
               ┌───────────────┴───────────────┐
               ▼                               ▼
       ┌───────────────┐               ┌───────────────┐
       │   /data       │               │ Cloud Secrets │
       │  EBS / Azure  │               │ AWS SSM / SM  │
       │ Managed Disk  │               │ Azure KeyVlt  │
       └───────────────┘               └───────────────┘
```

### The single-node rule

- The console stores its data in an embedded SQLite database at `/data/.0/0.db`. With the data-disk override below, that file is on the host's mounted disk.
- Run one replica. SQLite needs a single owner process, so never mount the volume in more than one container.
- For recovery, rely on VM auto-recovery, volume snapshots and scheduled database backups.

### Sizing

| Sizing | vCPU | RAM | Storage | Typical Cloud Instance |
|---|---|---|---|---|
| Minimum | 2 | 4 GB | 30 GB SSD | AWS `t3.medium`, Azure `Standard_B2s` |
| Standard | 4 | 8 GB | 60 GB SSD | AWS `t3.xlarge` / `m7g.large`, Azure `Standard_D2s_v5` |
| High load | 8 | 16 GB | 120 GB SSD | AWS `m7g.xlarge`, Azure `Standard_D4s_v5` |

Add about 1 vCPU and 1 to 2 GB of memory for each concurrent scan or fix Thread.

---

## AWS

### Run on EC2 with Docker Compose

This is the simplest setup: an EC2 instance with an attached EBS volume.

For a build from source with usage metrics off, OIDC sign-in and a teardown, see [Reference deployment on AWS](/aws-reference/).

#### 1. Provision storage and compute (untested)

1. Launch an Ubuntu 24.04 LTS instance, for example `t3.xlarge` or `m7g.large`.
2. Attach an EBS `gp3` volume of about 50 GB as `/dev/sdf` for application state.
3. Format and mount it. The device is `/dev/nvme1n1` or `/dev/xvdf`, depending on the instance generation.
   ```bash
   sudo mkfs -t ext4 /dev/nvme1n1
   sudo mkdir -p /data
   sudo mount /dev/nvme1n1 /data
   echo "/dev/nvme1n1 /data ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
   sudo chown -R 1000:1000 /data
   sudo chmod 700 /data
   ```

#### 2. IAM role and secrets (untested)

Keep credentials out of git. Use AWS Systems Manager (SSM) Parameter Store or AWS Secrets Manager.

1. Store the secrets:
   ```bash
   aws ssm put-parameter --name "/zero/ZERO_ACCESS_TOKEN" --type "SecureString" --value "$(openssl rand -base64 32)"
   aws ssm put-parameter --name "/zero/ANTHROPIC_API_KEY" --type "SecureString" --value "sk-ant-..."
   aws ssm put-parameter --name "/zero/GH_TOKEN" --type "SecureString" --value "ghp_..."
   ```

2. Attach an IAM role with read access to the EC2 instance:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": [
           "ssm:GetParametersByPath",
           "ssm:GetParameter"
         ],
         "Resource": "arn:aws:ssm:*:*:parameter/zero/*"
       }
     ]
   }
   ```

3. Write the secrets to `.env` before the container starts:
   ```bash
   mkdir -p /opt/zero
   aws ssm get-parameters-by-path --path "/zero/" --with-decryption \
     --query "Parameters[*].[Name,Value]" --output text | \
     while read -r name val; do
       var_name=$(basename "$name")
       echo "${var_name}=${val}"
     done > /opt/zero/.env
   chmod 600 /opt/zero/.env
   ```

#### 3. Run the application

Download the compose files:

```bash
cd /opt/zero
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/deploy/compose/docker-compose.yml -o docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/deploy/compose/Caddyfile -o Caddyfile
```

Download the data-disk override. It puts the database on the disk you mounted at `/data`, not in the Docker named volume `zero-data` on the root disk:

```bash
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/deploy/compose/docker-compose.data-disk.yml -o docker-compose.data-disk.yml
```

Add your domain and network settings to `/opt/zero/.env`:

```bash
ZERO_DOMAIN=zero.internal.yourcompany.com
ZERO_PUBLIC_URL=https://zero.internal.yourcompany.com
ZERO_ALLOWED_HOSTS=zero.internal.yourcompany.com
ZERO_IMAGE_TAG=v0.48.1
COMPOSE_FILE=docker-compose.yml:docker-compose.data-disk.yml
ZERO_DATA_DIR=/data
```

`COMPOSE_FILE` makes every later `docker compose` command in this guide use both files. `ZERO_IMAGE_TAG` accepts `v0.48.1` or `0.48.1` (see [Tags](/server-mode/#one-shot-prompts)).

Start the container with automatic TLS through Caddy:

```bash
docker compose --profile proxy up -d
```

Check that the service is ready and the database is on the data disk:

```bash
curl -fsS http://127.0.0.1:48123/readyz     # {"status":"ready"}
ls -l /data/.0/0.db                          # the database file is on the mounted disk
```

`/readyz` returns `{"status":"ready"}` once the database answers, and 503 while the service starts or stops. `/healthz` returns `{"status":"ok"}` and says only that the process is up.

---

### Run on ECS (untested)

Use ECS to avoid managing host operating systems.

1. Create an ECS cluster with the EC2 launch type, which allows EBS attachments.
2. Define one container task using `ghcr.io/0sec-labs/0security:v0.48.1`:
   - Mount host `/data` at container `/data`.
   - Map `secrets` from Secrets Manager or SSM Parameter Store to environment variables such as `ZERO_ACCESS_TOKEN` and `ANTHROPIC_API_KEY`.
   - Set the health check to `curl -fsS http://127.0.0.1:48123/healthz || exit 1`.
3. Create a service with `desiredCount: 1`. Set minimum healthy percent to `0` and maximum percent to `100`, so ECS never starts a second container on the same volume during a deploy.

---

### Run on Kubernetes with Helm

The Helm chart in `deploy/helm/zero` runs the console as one StatefulSet replica with one persistent volume. It adds probes, a network policy, an optional ingress and a service account for your cloud identity. The replica count is fixed at 1 and the chart rejects any other value, unless you turn on the [shared database preview](/high-availability/).

Create a Secret with the access token first. Every key in it becomes an environment variable:

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"
```

Install the chart. This example uses Amazon Bedrock through a pod role:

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

`helm test` starts a pod that calls `/readyz` through the service. Without an ingress, reach the console with `kubectl port-forward svc/zero-zero 48123:80 -n zero`.

Set these values for your environment:

- `ingress.tlsSecretName`: a TLS Secret for the host. If a load balancer terminates TLS and blocks plain HTTP instead, set `ingress.tlsTerminatedUpstream=true`. The chart refuses an ingress with neither.
- `trustedProxy`: the addresses of your ingress controller, so `X-Forwarded-*` headers are trusted.
- `networkPolicy.ingressFrom`: the namespace or pods of your ingress controller. The default is the `ingress-nginx` namespace.
- `networkPolicy.egressCIDRs`: where the console may connect on port 443. Narrow it to your VPC endpoints for the model.
- `team.config`: [OIDC sign-in](/server-mode/#oidc-sign-in). Put the client secret in the Secret as `ZERO_TEAM_OIDC_SECRET`.
- `serviceAccount.annotations`: the IRSA role ARN on EKS, or the client ID for Azure workload identity. For Azure OpenAI without a key, set `model.azureEntra=true`. See [Models](/models/).

Telemetry is on by default, like every install. Add `DO_NOT_TRACK=1` under `extraEnv` to turn it off. For a true air gap, firewall the network.

Upgrade with `helm upgrade` after a [backup](#scheduled-backups-and-restore) and set `image.tag`. The pod restarts and migrations run on start. To roll back, restore the backup and pin the older tag.

The chart does not set a read-only root file system. The volume is retained when you delete the release. Delete the volume claim yourself to remove the data.

### Create the cluster on EKS with Terraform

`deploy/terraform/eks` creates a VPC, an EKS cluster with the EBS CSI driver and network policy enforcement, an encrypted gp3 storage class, an IAM role for the console service account, and a Helm release of the chart. Create the access token Secret in the namespace first, then apply:

```bash
cd deploy/terraform/eks
terraform init
terraform plan -var region=eu-central-1 -var access_token_secret_name=zero-secrets \
  -var 'bedrock_model_arns=["arn:aws:bedrock:eu-central-1:111122223333:inference-profile/*","arn:aws:bedrock:*::foundation-model/*"]'
```

Read the plan, then run `terraform apply` with the same variables. The first ARN covers inference profiles, which the default Bedrock model ID is. Replace the region and account, and narrow both ARNs to the models you use. See [Amazon Bedrock](/models/#amazon-bedrock). Set `cluster_endpoint_public_access_cidrs` to your own ranges to open the Kubernetes API. Pass model and OIDC settings through `chart_values`.

What is checked: `terraform validate`, `terraform fmt`, `helm lint`, and the rendered manifests against Kubernetes schemas. Nobody has applied the Terraform to a real AWS account or run the chart on a real cluster. Treat both as untested starting points, like the other AWS sections.

---

## Azure

### Run on a VM with Docker Compose

#### 1. Compute and disk setup (untested)

1. Deploy an Ubuntu 24.04 LTS VM, for example `Standard_D2s_v5`.
2. Attach a Premium SSD managed data disk, for example 64 GB, LRS.
3. Mount the disk:
   ```bash
   sudo parted /dev/sdc --script mklabel gpt mkpart xfspart ext4 0% 100%
   sudo mkfs.ext4 /dev/sdc1
   sudo mkdir -p /data
   sudo mount /dev/sdc1 /data
   echo "/dev/sdc1 /data ext4 defaults,nofail 0 2" | sudo tee -a /etc/fstab
   sudo chown -R 1000:1000 /data
   sudo chmod 700 /data
   ```

#### 2. Key Vault (untested)

1. Enable a system-assigned managed identity on the VM.
2. In Key Vault, grant that identity the Key Vault Secrets User role.
3. Store these secrets in Key Vault:
   - `ZERO-ACCESS-TOKEN`
   - `AZURE-OPENAI-API-KEY`
   - `GH-TOKEN`
4. Write the secrets to `.env` at startup:
   ```bash
   az login --identity --allow-no-subscriptions
   TOKEN=$(az keyvault secret show --vault-name "kv-zero-prod" --name "ZERO-ACCESS-TOKEN" --query value -o tsv)
   KEY=$(az keyvault secret show --vault-name "kv-zero-prod" --name "AZURE-OPENAI-API-KEY" --query value -o tsv)

   cat <<EOF > /opt/zero/.env
   ZERO_ACCESS_TOKEN=${TOKEN}
   AZURE_OPENAI_API_KEY=${KEY}
   ZERO_DOMAIN=zero.azure.yourcompany.com
   ZERO_PUBLIC_URL=https://zero.azure.yourcompany.com
   ZERO_ALLOWED_HOSTS=zero.azure.yourcompany.com
   EOF
   chmod 600 /opt/zero/.env
   ```

#### 3. Ingress and firewall (untested)

- In the network security group, allow inbound TCP 80 and 443.
- Run `docker compose --profile proxy up -d` to terminate TLS with Caddy.
- Or put an Application Gateway or Front Door in front of port 48123, and set `ZERO_TRUSTED_PROXY` to the gateway subnet.

---

## Scheduled backups and restore

Findings and audit logs live in the SQLite database `/data/.0/0.db`. This section assumes the data-disk override above, so the host's `/data` is the container's `/data`. With the plain compose file (named volume `zero-data`), use the volume steps in [Server mode: Back up](/server-mode/#back-up).

### 1. Online safe database backup

Never copy a live SQLite file with `cp`. Take the online backup in [Server mode: Back up](/server-mode/#back-up): the `node:sqlite` backup command, then `docker compose cp`. It leaves `./zero-backup.db`. Date it for retention:

```bash
mv ./zero-backup.db ./zero-backup-$(date +%F).db
```

### 2. Offsite upload to cloud object storage (untested)

Run the backup daily from cron and upload it.

AWS S3:

```bash
aws s3 cp ./zero-backup-$(date +%F).db s3://my-org-zero-backups/$(date +%Y)/$(date +%m)/backup-$(date +%F).db \
  --sse aws:kms --sse-kms-key-id alias/zero-backup-key
```

Azure Blob Storage:

```bash
az storage blob upload \
  --account-name "zeroorgbackups" \
  --container-name "db-backups" \
  --file "./zero-backup-$(date +%F).db" \
  --name "$(date +%Y)/$(date +%m)/backup-$(date +%F).db" \
  --auth-mode login
```

### 3. Cloud disk snapshots (untested)

A snapshot taken while 0 runs is crash-consistent only. Use it as a second line behind the database backup, or stop the service briefly first with `docker compose stop zero`.

- AWS: create an Amazon Data Lifecycle Manager policy for daily snapshots of the `/data` EBS volume, kept 14 days.
- Azure: configure Azure Backup or a disk snapshot policy for the data disk.

### 4. Restore procedure

You need `sqlite3` on the host (`sudo apt-get install -y sqlite3`). Run these steps from `/opt/zero`. We ran the file and database commands against a sample database. We did not run the compose steps and the data-disk override on a cloud host.

1. Stop the service so nothing writes to the database:
   ```bash
   docker compose stop zero
   ```

2. Move the current database aside and remove its journal files. A leftover `-wal` or `-shm` file from the old database would be applied to the restored one and corrupt it:
   ```bash
   sudo mv /data/.0/0.db /data/.0/0.db.before-restore
   sudo rm -f /data/.0/0.db-wal /data/.0/0.db-shm
   ```
   If the `mv` fails because there is no database yet, continue.

3. Restore the backup and set the owner and mode:
   ```bash
   sudo cp ./zero-backup-2026-11-21.db /data/.0/0.db
   sudo chown 1000:1000 /data/.0/0.db
   sudo chmod 600 /data/.0/0.db
   ```

4. Check the restored file before you start. The output must be exactly `ok`. If it is anything else, or an error such as `file is not a database`, do not start the service. Repeat step 3 with another backup. Your previous database is still at `0.db.before-restore`.
   ```bash
   sudo sqlite3 /data/.0/0.db 'PRAGMA integrity_check'
   ```

5. Start the service and confirm it is ready:
   ```bash
   docker compose up -d zero
   for i in $(seq 1 30); do curl -fsS http://127.0.0.1:48123/readyz && break; sleep 2; done
   ```
   A good restore prints `{"status":"ready"}`. If the loop ends without it, read `docker compose logs --tail 50 zero`.

6. Delete `0.db.before-restore` after you confirm the restored data in the app. It contains findings.

---

## Supported Linux systems

The Linux binaries (`0security` and `foxguard`, x86_64 and arm64) run on glibc 2.34 or newer: Ubuntu 22.04 and later, Debian 12 and later, and Amazon Linux 2023. The release workflow starts Foxguard and scans a fixture in the Ubuntu 22.04, Debian 12, Amazon Linux 2023 and Ubuntu 24.04 images before it publishes, and fails the release if any of them cannot run it.

`install.sh` starts `foxguard --version` right after installing it. If Foxguard cannot start, for example on Amazon Linux 2 (glibc 2.26) or Alpine (musl), the installer prints the real error, removes the unusable file and exits non-zero. Use the official container image instead, `docker run ghcr.io/0sec-labs/0security:<version>`, or a newer base image. `INSTALL_FOXGUARD=0` installs `0security` without Foxguard.

## Verify a release

Each release publishes the standalone binaries, `checksums.txt`, and a CycloneDX SBOM (`0-sbom.cdx.json`). The binaries are named `0security-<platform>`. The same bytes are also published as `0-<platform>`, which is kept so existing installs can update. `checksums.txt` lists both names. The release workflow also creates a GitHub build-provenance attestation for every one of those assets, so you can prove that a file was built by this repository's release workflow and not just that it matches a hash someone served you.

With the [GitHub CLI](https://cli.github.com/) installed and logged in (`gh auth login`), download an asset from the [release page](https://github.com/0sec-labs/0security/releases) and verify it:

```bash
gh attestation verify 0security-linux-x64 --repo 0sec-labs/0security
gh attestation verify checksums.txt --repo 0sec-labs/0security
```

Then check the binary against the verified checksums:

```bash
sha256sum --check --ignore-missing checksums.txt
```

On macOS use `shasum -a 256 --check --ignore-missing checksums.txt` instead.

The install script does the same for you. When `gh` is installed and logged in it verifies the `checksums.txt` attestation before it trusts any hash, and it prints a clear note and falls back to the plain `checksums.txt` check when `gh` is missing. Set `INSTALL_ATTESTATION=require` to fail instead of falling back, or `INSTALL_ATTESTATION=0` to skip the attestation on an air-gapped host or an internal mirror. Neither setting disables the checksum comparison. The FoxGuard companion is checked against its entry in the same `checksums.txt`. To pin a version, see [Install a specific version](/#install-a-specific-version).

### Verify the signature

Releases also carry a keyless [Sigstore](https://docs.sigstore.dev) signature of `checksums.txt` and of the SBOM, made by the release workflow with its GitHub identity. No signing key exists to steal. Each file has a bundle named `<file>.sigstore.json`. With [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) installed, verify the checksums without a GitHub login:

```bash
cosign verify-blob --bundle checksums.txt.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/0sec-labs/0security/\.github/workflows/release\.yml@refs/(tags/v[0-9].*|heads/main)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  checksums.txt
```

The install script runs this check when `cosign` is installed and the release has a bundle. It stops on a bad signature. Set `INSTALL_SIGNATURE=require` to stop when `cosign` or the bundle is missing, or `INSTALL_SIGNATURE=0` to skip it on an air-gapped host or an internal mirror. Releases made before signing began have no bundle. Release v0.45.0 and later are signed.

We ran the install script with `INSTALL_SIGNATURE=require` against the published v0.45.0 release with cosign installed. It verified the signature and installed the binary. We ran it again against a copy of `checksums.txt` with one line added. It refused to install and left the install folder empty. We did not run it with the signature check on a Windows or Linux host.

### Verify the container image

Each image pushed to `ghcr.io/0sec-labs/0security` is signed by digest, with a CycloneDX SBOM attached as a signed attestation. Verify both before you pull by tag:

```bash
IMAGE=ghcr.io/0sec-labs/0security:v0.48.1
cosign verify "$IMAGE" \
  --certificate-identity-regexp '^https://github\.com/0sec-labs/0security/\.github/workflows/docker-publish\.yml@refs/heads/main$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
cosign verify-attestation --type cyclonedx "$IMAGE" \
  --certificate-identity-regexp '^https://github\.com/0sec-labs/0security/\.github/workflows/docker-publish\.yml@refs/heads/main$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Pin the image by the digest that `cosign verify` prints, not by tag, in production. The v0.45.0 image has a verified signature and a CycloneDX attestation. Check them yourself before you rely on them.

To audit the dependencies of a release, run the SBOM through the advisory check:

```bash
0security sbom check 0-sbom.cdx.json
```

Reproducibility: builds run on GitHub-hosted runners with pinned tool versions and a frozen lockfile, but the binaries are not bit-for-bit reproducible, so the attestation, not a local rebuild, is the evidence of origin. The SBOM lists lockfile dependencies of the tagged source and does not enumerate the bundled runtime.

To report a vulnerability, see the [security policy](https://github.com/0sec-labs/0security/security/policy).

---

## Upgrades and rollbacks

### Upgrades

1. Take a fresh backup, as in [Backups](#1-online-safe-database-backup). Keep it until the upgrade is verified.
2. Set the new tag in `/opt/zero/.env` (`ZERO_IMAGE_TAG=v` followed by the new version). Then pull and recreate, as in [Server mode: Upgrade](/server-mode/#upgrade):
   ```bash
   docker compose pull zero && docker compose up -d zero
   docker compose logs --tail 50 zero
   ```
   Database migrations run on start.

### Rollbacks

Migrations only go forward, so a rollback needs the pre-upgrade database. Pin the previous tag in `/opt/zero/.env`, for example `ZERO_IMAGE_TAG=v0.48.1`. Then run the [restore procedure](#4-restore-procedure) with the pre-upgrade backup. Step 5 runs `docker compose up -d`, which applies the pinned tag.

---

## Air-gapped installation

An air-gapped network has no route to the internet. You carry 0 in on removable media, install it, and point it at a model endpoint inside the network.

### What you can claim

With `DO_NOT_TRACK=1` and a model endpoint inside your network, 0 makes no automatic call and contacts only that endpoint and the hosts you name yourself. The [data flow](/data-flow/) page lists every destination. The check below runs the real CLI with a recorder that refuses any non-loopback connection. It passed for the version, SBOM generation and a one-shot prompt against a local stub model. It also passed inside a container started with `--network none`.

You cannot claim more than that:

- The check covers those commands, not every feature. It does not prove that no code path ever connects.
- It does not replace a network control. Keep the host in a network with no route out.
- The signature is verified when you build the bundle, on the connected side. The offline installer checks file hashes only, so compare the archive hash you recorded.
- Some features need the internet and do not work offline: update checks, public model prices, advisory lookups (`sbom check`), `web_search`, remote extension sources and resolving SBOM build tools.
- The install bundle and the Helm install have not been run on a real isolated network.

### Build the bundle on a connected machine

The script downloads the release binary, verifies its checksum and signature, and packs it with a manifest. Add `--image` for the container image and `--chart` for the Helm chart. It needs `cosign`, and `docker` for the image:

```bash
scripts/airgap/build-bundle.sh --version 0.45.0 --out ./bundle --platform linux-x64 --image --chart
tar cf 0-airgap-0.45.0.tar -C bundle . && shasum -a 256 0-airgap-0.45.0.tar
```

Record the hash. The image is the `linux/amd64` image.

### Install on the isolated machine

Copy the archive across and compare its hash with the one you recorded. Then run the installer from the extracted folder:

```bash
mkdir 0-bundle && tar xf 0-airgap-0.45.0.tar -C 0-bundle
sh 0-bundle/install-bundle.sh
```

The installer checks every file against the manifest, installs `0security` and the `0` alias, and loads the image into docker or podman. It makes no network request. To use the image in a cluster, push it to your internal registry and set `image.repository` and `image.tag` in the [Helm chart](#run-on-kubernetes-with-helm).

### Point 0 at an offline model

Run a model gateway inside the network and use it as an OpenAI-compatible endpoint, as in [Custom and local providers](/models/#custom-and-local-providers). Set these on every computer or pod that runs 0:

```bash
export DO_NOT_TRACK=1
export OPENAI_BASE_URL=https://models.internal.example/v1
export OPENAI_API_KEY=your-internal-gateway-key
export ZERO_SELECTED_PROVIDER=openai
export ZERO_MODEL=your-internal-model
```

Use a model that supports tool calls. Models without a built-in price show no cost.

### Verify that nothing leaves

Run this from a source checkout after `pnpm --filter @0/engine build && pnpm --filter @0/cli build`:

```bash
node scripts/airgap/verify-no-egress.mjs
```

It starts a stub model on `127.0.0.1`, runs 0 with `DO_NOT_TRACK=1`, and fails if any run tries a non-loopback connection. It also checks that a control run without `DO_NOT_TRACK` is seen trying to send telemetry. It checks the automatic calls only; calls you start yourself are not covered, so firewall the network too. For the strongest check, run it inside the 0 image with no network:

```bash
docker run --rm --network none --tmpfs /tmp:size=300m --entrypoint node \
  -v "$PWD/scripts/airgap:/airgap:ro" \
  ghcr.io/0sec-labs/0security:v0.48.1 /airgap/verify-no-egress.mjs --cli /app/dist/0.js
```

### Update

Repeat the build on the connected machine with the new version, carry the archive in, and run the installer again. Take a [backup](#scheduled-backups-and-restore) first. To roll back, install the previous bundle and restore the backup.

### Checklist

1. Build the bundle, record the archive hash, and verify the hash after transfer.
2. Install with `install-bundle.sh` and load the image into your internal registry.
3. Set `DO_NOT_TRACK=1` everywhere 0 runs.
4. Point the provider at your in-network gateway and test one prompt.
5. Run `verify-no-egress.mjs` and keep the output with your records.
6. Block outbound traffic from the 0 hosts at the network.

---

## Security hardening checklist

- Run as the `ubuntu` user (uid 1000). Never set `user: root`.
- Mount the host volume with mode `0700`, owned by `1000:1000`.
- Behind a local reverse proxy such as Caddy, bind the container port to `127.0.0.1:48123` only. Never expose port 48123 on `0.0.0.0` without TLS termination.
- Set `ZERO_ALLOWED_HOSTS` to exactly your public hostname. A request with any other `Host` header gets 403.
- Set `ZERO_PUBLIC_URL=https://...` so session cookies carry the `Secure` attribute.
