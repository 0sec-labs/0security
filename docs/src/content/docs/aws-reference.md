---
title: Reference deployment on AWS
description: Run the console on one EC2 instance, built from a release tag, with usage metrics off, single sign-on and an audit trail, and tear it down again.
---

:::caution[Not run on AWS]
The Terraform has not been applied, the image has not been built on EC2 and OIDC has not run against a real provider there. The files pass `terraform validate`, `shellcheck` and offline tests only. Try it in a scratch account. Backups and upgrades: [self-hosting](/self-hosting/).
:::

One EC2 instance runs the console with Docker Compose. It has an encrypted gp3 data volume at `/data`, Caddy for HTTPS, OIDC sign-in and `DO_NOT_TRACK=1`. The instance accepts IMDSv2 only, and SSH stays closed unless you open it. The only outbound calls the console makes are to your model endpoint and your identity provider. For a true air gap, firewall the network. See [Data flow](/data-flow/).

All files are in [`deploy/terraform/ec2-reference`](https://github.com/0sec-labs/0security/tree/main/deploy/terraform/ec2-reference):

| File | What it does |
| --- | --- |
| `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf` | The instance, its security group, IAM role, encrypted volumes and SSM read access |
| `cloud-init.sh.tftpl` | The start script. Terraform fills it in and the instance runs it once on first boot |
| `terraform.tfvars.example` | Example inputs |
| `teardown.sh` | Exports the audit log, runs `terraform destroy` and deletes the SSM parameters |

You need Terraform 1.5 or later, the AWS CLI, a DNS name, an OIDC client and a model (an in-network gateway or a provider key). Register this callback with your identity provider:

```text
https://zero.example.com/api/team/auth/callback
```

## Pick a release

`release_tag` has no default, so you choose the release. It must be newer than v0.49.0. Releases after v0.49.0 ship one Node.js package (`0security.tgz`) and the container image instead of standalone binaries, and this reference is written for that layout. Releases: [github.com/0sec-labs/0security/releases](https://github.com/0sec-labs/0security/releases).

`install_method` decides how the instance gets the console:

- `source` (the default) clones the release tag and builds the image on the instance with `deploy/docker/Dockerfile`. A plain build carries no telemetry keys.
- `image` pulls the published image `ghcr.io/0sec-labs/0security:<release_tag>`. To check its signature first, see [Verify the container image](/self-hosting/#verify-the-container-image).

## Store the secrets

Create them before the instance starts. Each parameter name under `/zero/` becomes an environment variable. Use your provider's key variable ([Models](/models/)).

```bash
aws ssm put-parameter --name /zero/ZERO_ACCESS_TOKEN --type SecureString --value "$(openssl rand -base64 32)"
aws ssm put-parameter --name /zero/ZERO_TEAM_OIDC_SECRET --type SecureString --value "<client secret from your identity provider>"
aws ssm put-parameter --name /zero/OPENAI_API_KEY --type SecureString --value "<model key>"
```

The instance role can read only this path. To use another path, set `ssm_prefix`.

## Create the infrastructure

```bash
cd deploy/terraform/ec2-reference
cp terraform.tfvars.example terraform.tfvars   # set release_tag, domain, ingress_cidrs and the OIDC values
terraform init
terraform plan
terraform apply
```

It uses a default subnet of the default VPC, unless you set `subnet_id`. Point a DNS record for `domain` at the `public_ip` output. Caddy needs port 80 to get the certificate.

The start script installs Docker and the AWS CLI, mounts the data volume at `/data` and gets the console (see `install_method`). It writes the SSM parameters to `/opt/zero/.env` (mode 600) and adds `DO_NOT_TRACK=1`. It writes the team file `/data/team.json` from `oidc_issuer`, `oidc_client_id` and `owner_oidc_subject`, then starts Compose with the proxy. Its log is `/var/log/cloud-init-output.log`.

If you left the OIDC values empty, the team file holds placeholders. Set the issuer, client ID and subject in `/data/team.json`, then run `docker compose restart zero` in `/opt/zero`. Open a shell with SSM Session Manager:

```bash
aws ssm start-session --target "$(terraform output -raw instance_id)"
curl -fsS http://127.0.0.1:48123/readyz
```

## Reach the console without DNS

Forward the port with SSM (this needs the Session Manager plugin for the AWS CLI), or with SSH if you set `ssh_cidrs`. The console answers only the host names in `ZERO_ALLOWED_HOSTS`, so first add the loopback names in `/opt/zero/.env` and run `docker compose up -d`:

```bash
ZERO_ALLOWED_HOSTS=zero.example.com,localhost,127.0.0.1
```

Then forward the port:

```bash
aws ssm start-session --target "$(terraform output -raw instance_id)" \
  --document-name AWS-StartPortForwardingSession --parameters portNumber=48123,localPortNumber=48123
```

Open `http://127.0.0.1:48123`. OIDC sends you back to the public URL, so through the tunnel only the access token works.

## Verify

Run these on the instance from `/opt/zero`. First check that metrics are off (the analytics log stays empty). Then sign in and read the audit log:

```bash
docker compose exec zero printenv DO_NOT_TRACK
docker compose exec zero sh -c 'ls -l /data/.0/analytics-sent.log 2>/dev/null || echo no analytics log'
docker compose exec zero node /app/dist/0.js config audit-export --type access --since 1h
```

`audit-export` needs the `audit-export` license feature. Without it, use the console's Audit log page or `config audit-log`. Sign-in events are `access.login` (`kind` `sso`) and `access.login_failed` (reason `not_a_member` or `verification_failed`). Neither records tokens or cookies. To forward them, see [Send the audit log to a SIEM](/server-mode/#send-the-audit-log-to-a-siem).

## Remove everything

This deletes the data volume. Run it from `deploy/terraform/ec2-reference`:

```bash
./teardown.sh --out ./final
```

It does three things in order:

1. It exports the whole audit log on the instance and copies it to `./final/audit-final-<instance id>.ndjson`. The copy goes through SSM Run Command, so SSH can stay closed. Without the `audit-export` license feature, it reads the log with the free `config audit-log` command instead. It checks the SHA-256 of the copy against the instance and stops before anything is deleted if they differ.
2. It runs `terraform destroy`, which asks for confirmation unless you pass `--yes`.
3. It deletes every SSM parameter under the prefix, ten per call, after a confirmation unless you pass `--yes`.

You can run it again after a failure. Steps that are already done are skipped. `--skip-export` destroys without the export. Remove the DNS record yourself.
