---
title: Reference deployment on AWS
description: Run a single-node console on EC2 with SSO, audit logs and usage metrics disabled.
---

:::caution[Not run on AWS]
Use a scratch account. Only offline tests, `terraform validate` and `shellcheck` have run. For backups and upgrades, see [self-hosting](/self-hosting/).
:::

One EC2 instance runs Compose, encrypted gp3 storage, Caddy HTTPS and OIDC. IMDSv2 only. SSH and telemetry default off. Firewall external traffic ([Data flow](/data-flow/)).

All files are in [`deploy/terraform/ec2-reference`](https://github.com/0sec-labs/0security/tree/main/deploy/terraform/ec2-reference):

| File | What it does |
| --- | --- |
| `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf` | The instance, its security group, IAM role, encrypted volumes and SSM read access |
| `cloud-init.sh.tftpl` | The start script. Terraform fills it in and the instance runs it once on first boot |
| `terraform.tfvars.example` | Example inputs |
| `teardown.sh` | Exports the audit log, runs `terraform destroy` and deletes the SSM parameters |

Install Terraform 1.5+ and AWS CLI. Prepare DNS, a model endpoint and an OIDC client. Register this callback.

```text
https://zero.example.com/api/team/auth/callback
```

## Pick a release

Set `release_tag` to a [release](https://github.com/0sec-labs/0security/releases) newer than v0.49.0. This deployment requires `0security.tgz`.

`install_method` decides how the instance gets the console:

- `source` builds locally from the tag without telemetry keys (default).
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

Set `subnet_id` or use the default VPC subnet. Point `domain` at `public_ip`. Allow port 80 for Caddy.

Follow `/var/log/cloud-init-output.log`. Check these files after provisioning.

| File | Contents |
| --- | --- |
| `/opt/zero/.env` (mode 600) | SSM parameters and `DO_NOT_TRACK=1` |
| `/data/team.json` | Team settings from `oidc_issuer`, `oidc_client_id` and `owner_oidc_subject` |

Missing OIDC settings leave placeholders in `/data/team.json`. Set issuer, client ID and subject via SSM Session Manager, then run `docker compose restart zero` in `/opt/zero`.

```bash
aws ssm start-session --target "$(terraform output -raw instance_id)"
curl -fsS http://127.0.0.1:48123/readyz
```

## Reach the console without DNS

Use the AWS CLI Session Manager plugin or SSH with `ssh_cidrs`. Add loopback names to `ZERO_ALLOWED_HOSTS` in `/opt/zero/.env` and run `docker compose up -d`.

```bash
ZERO_ALLOWED_HOSTS=zero.example.com,localhost,127.0.0.1
```

Then forward the port:

```bash
aws ssm start-session --target "$(terraform output -raw instance_id)" \
  --document-name AWS-StartPortForwardingSession --parameters portNumber=48123,localPortNumber=48123
```

Use the token at `http://127.0.0.1:48123`. OIDC requires the public URL.

## Verify

From `/opt/zero`, verify an empty analytics log and check sign-in events.

```bash
docker compose exec zero printenv DO_NOT_TRACK
docker compose exec zero sh -c 'ls -l /data/.0/analytics-sent.log 2>/dev/null || echo no analytics log'
docker compose exec zero node /app/dist/0.js config audit-export --type access --since 1h
```

Without `audit-export`, use **Audit log** or `config audit-log`. Check `access.login` (`sso`) and `access.login_failed` (`not_a_member` or `verification_failed`). Tokens and cookies stay out of logs. See [Send the audit log to a SIEM](/server-mode/#send-the-audit-log-to-a-siem).

## Remove everything

:::danger[Deletes the data volume]
The teardown also deletes every SSM parameter under the configured prefix. Check the prefix before proceeding.
:::

Run the script from `deploy/terraform/ec2-reference`.

```bash
./teardown.sh --out ./final
```

It does three things in order:

1. SSM copies the audit log to `./final/audit-final-<instance id>.ndjson`. SHA-256 mismatches prevent deletion.
2. It runs `terraform destroy`, which asks for confirmation unless you pass `--yes`.
3. Delete all prefixed SSM parameters after confirmation unless `--yes`.

Reruns skip completed steps. `--skip-export` omits the backup. Remove DNS manually.
