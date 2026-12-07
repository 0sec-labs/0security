---
title: Reference deployment on AWS
description: Run the console on one EC2 instance built from source, with usage metrics off, single sign-on and an audit trail, and tear it down again.
---

:::caution[Not run on AWS]
The Terraform has not been applied, the image has not been built on EC2 and OIDC has not run against a real provider there. Try it in a scratch account. Backups and upgrades: [self-hosting](/self-hosting/).
:::

Single EC2 instance with a gp3 data volume at `/data`, an image built from a pinned release tag, Caddy HTTPS, OIDC sign-in and `DO_NOT_TRACK=1`. The only outbound calls are your model endpoint and identity provider. For a true air gap, firewall the network. See [Data flow](/data-flow/).

Needs Terraform 1.6+, a DNS name, an OIDC client and a model (an in-network gateway or a provider key). Register this callback with your identity provider:

```text
https://zero.example.com/api/team/auth/callback
```

## Create the infrastructure

Default VPC. Save as `main.tf`, then `terraform apply`.

```hcl
variable "region" { default = "eu-central-1" }
variable "domain" { description = "DNS name of the console, for example zero.example.com" }
variable "admin_cidr" { description = "Your network, for SSH. Use 127.0.0.1/32 to close SSH and use SSM Session Manager." }
variable "ingress_cidr" { description = "Networks allowed to reach HTTPS" }
variable "release_tag" { description = "Release tag to build, for example v0.45.0" }

provider "aws" { region = var.region }

data "aws_vpc" "default" { default = true }

data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "aws_security_group" "zero" {
  name   = "zero-reference"
  vpc_id = data.aws_vpc.default.id

  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = [var.ingress_cidr]
  }
  # Caddy needs port 80 to get a certificate.
  ingress {
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = [var.ingress_cidr]
  }
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [var.admin_cidr]
  }
  # The build needs the package mirrors, the GitHub clone and the container registries.
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "zero" {
  name = "zero-reference"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy" "parameters" {
  role = aws_iam_role.zero.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["ssm:GetParametersByPath", "ssm:GetParameter"], Resource = "arn:aws:ssm:*:*:parameter/zero/*" }]
  })
}

resource "aws_iam_role_policy_attachment" "session_manager" {
  role       = aws_iam_role.zero.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "zero" {
  name = "zero-reference"
  role = aws_iam_role.zero.name
}

resource "aws_instance" "zero" {
  ami                         = data.aws_ssm_parameter.ubuntu.value
  instance_type               = "t3.xlarge"
  iam_instance_profile        = aws_iam_instance_profile.zero.name
  vpc_security_group_ids      = [aws_security_group.zero.id]
  user_data                   = templatefile("${path.module}/cloud-init.sh", { domain = var.domain, release_tag = var.release_tag, region = var.region })
  user_data_replace_on_change = true

  root_block_device {
    volume_size = 30
    volume_type = "gp3"
    encrypted   = true
  }

  metadata_options {
    http_tokens = "required"
  }

  tags = { Name = "zero-reference" }
}

resource "aws_ebs_volume" "data" {
  availability_zone = aws_instance.zero.availability_zone
  size              = 50
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "zero-reference-data" }
}

resource "aws_volume_attachment" "data" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.data.id
  instance_id = aws_instance.zero.id
}

output "public_ip" { value = aws_instance.zero.public_ip }
output "instance_id" { value = aws_instance.zero.id }
```

Point a DNS record at `public_ip`.

## Store the secrets

Create before the instance starts. Parameter names become environment variables. Use your provider's key variable ([Models](/models/)).

```bash
aws ssm put-parameter --name /zero/ZERO_ACCESS_TOKEN --type SecureString --value "$(openssl rand -base64 32)"
aws ssm put-parameter --name /zero/ZERO_TEAM_OIDC_SECRET --type SecureString --value "<client secret from your identity provider>"
aws ssm put-parameter --name /zero/OPENAI_API_KEY --type SecureString --value "<model key>"
```

## Start the console on the instance

Save as `cloud-init.sh` next to `main.tf`.

```bash
#!/bin/bash
set -euo pipefail

apt-get update
apt-get install -y docker.io docker-compose-v2 git awscli

# The data volume appears as /dev/nvme1n1 on Nitro instances.
DEV=/dev/nvme1n1
until [ -b "$DEV" ]; do sleep 2; done
blkid "$DEV" || mkfs -t ext4 "$DEV"
mkdir -p /data
mount "$DEV" /data
echo "$DEV /data ext4 defaults,nofail 0 2" >> /etc/fstab
chown 1000:1000 /data
chmod 700 /data

mkdir -p /opt/zero && cd /opt/zero
git clone --depth 1 --branch "${release_tag}" https://github.com/0sec-labs/0security.git src
docker build -f src/deploy/docker/Dockerfile -t 0:local src
cp src/deploy/compose/docker-compose.yml src/deploy/compose/docker-compose.data-disk.yml src/deploy/compose/Caddyfile .

REGION="${region}"
aws ssm get-parameters-by-path --region "$REGION" --path /zero/ --with-decryption \
  --query "Parameters[*].[Name,Value]" --output text |
  while read -r name value; do echo "$(basename "$name")=$value"; done > .env

cat >> .env <<EOF
ZERO_DOMAIN=${domain}
ZERO_PUBLIC_URL=https://${domain}
ZERO_ALLOWED_HOSTS=${domain}
ZERO_DATA_DIR=/data
DO_NOT_TRACK=1
COMPOSE_FILE=docker-compose.yml:docker-compose.data-disk.yml:docker-compose.reference.yml
EOF
chmod 600 .env

# Team file with OIDC. Replace the subject with your own after you read it from the identity provider.
cat > /data/team.json <<EOF
{
  "workspace": { "id": "reference", "name": "Reference" },
  "users": [{ "id": "owner", "name": "Owner", "role": "owner", "oidcSub": "REPLACE_WITH_PROVIDER_SUBJECT" }],
  "oidc": {
    "issuer": "https://identity.example.com",
    "clientId": "REPLACE_WITH_CLIENT_ID",
    "clientSecretEnv": "ZERO_TEAM_OIDC_SECRET",
    "redirectUri": "https://${domain}/api/team/auth/callback"
  }
}
EOF
chown 1000:1000 /data/team.json
chmod 600 /data/team.json

cat > docker-compose.reference.yml <<EOF
services:
  zero:
    image: 0:local
    pull_policy: never
    command: ["--host", "0.0.0.0", "--server-mode", "--team-config", "/data/team.json"]
EOF

docker compose --profile proxy up -d
```

Set the issuer, client ID and subject in `/data/team.json`, then `docker compose restart zero` in `/opt/zero`. Check:

```bash
curl -fsS http://127.0.0.1:48123/readyz
```

## Reach the console without DNS

Close ports 80 and 443, leave `ZERO_PUBLIC_URL` unset and tunnel. OIDC needs the public URL, so only the access token works.

```bash
ssh -L 48123:127.0.0.1:48123 ubuntu@<public_ip>
```

Open `http://127.0.0.1:48123`.

## Verify

Run from `/opt/zero`. Metrics off (the analytics log stays empty), then sign in and read the audit log:

```bash
docker compose exec zero printenv DO_NOT_TRACK
docker compose exec zero sh -c 'ls -l /data/.0/analytics-sent.log 2>/dev/null || echo no analytics log'
docker compose exec zero node /app/dist/0.js config audit-export --type access --since 1h
```

`audit-export` needs the `audit-export` license feature. Without it, use the console's Audit log page. Events: `access.login` (`kind` `sso`) and `access.login_failed` (reason `not_a_member` or `verification_failed`). Neither records tokens or cookies. Forward them with [Send the audit log to a SIEM](/server-mode/#send-the-audit-log-to-a-siem).

## Remove everything

Deletes the data volume. Export first and copy `/data/audit-final.ndjson` off the instance:

```bash
docker compose exec zero node /app/dist/0.js config audit-export --since 365d -o /data/audit-final.ndjson
terraform destroy
aws ssm delete-parameters --names /zero/ZERO_ACCESS_TOKEN /zero/ZERO_TEAM_OIDC_SECRET /zero/OPENAI_API_KEY
```

Remove the DNS record yourself.
