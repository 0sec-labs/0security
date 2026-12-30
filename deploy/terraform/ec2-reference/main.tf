# The 0 console on one EC2 instance: Docker Compose, Caddy HTTPS, an encrypted data volume at /data,
# OIDC sign-in, secrets from SSM Parameter Store and DO_NOT_TRACK=1.
# Not applied by the maintainers against a real AWS account. Run `terraform plan` and read it first.
# Walk-through: docs/src/content/docs/aws-reference.md (https://0.security/docs/aws-reference/).

provider "aws" {
  region = var.region
}

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

data "aws_vpc" "default" {
  count   = var.subnet_id == "" ? 1 : 0
  default = true
}

data "aws_subnets" "default" {
  count = var.subnet_id == "" ? 1 : 0

  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default[0].id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

# The subnet is chosen here, not by AWS, so the data volume can be created in its zone before the
# instance exists and the start script can find the volume by its ID.
data "aws_subnet" "zero" {
  id = var.subnet_id != "" ? var.subnet_id : sort(data.aws_subnets.default[0].ids)[0]
}

data "aws_ssm_parameter" "ubuntu" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

locals {
  parameter_arn = "arn:${data.aws_partition.current.partition}:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter${trimsuffix(var.ssm_prefix, "/")}/*"

  # Placeholders stay visible in /data/team.json until you set the OIDC variables.
  team = {
    workspace = { id = "reference", name = "Reference" }
    users = [{
      id      = "owner"
      name    = "Owner"
      role    = "owner"
      oidcSub = var.owner_oidc_subject != "" ? var.owner_oidc_subject : "REPLACE_WITH_PROVIDER_SUBJECT"
    }]
    oidc = {
      issuer          = var.oidc_issuer != "" ? var.oidc_issuer : "https://identity.example.com"
      clientId        = var.oidc_client_id != "" ? var.oidc_client_id : "REPLACE_WITH_CLIENT_ID"
      clientSecretEnv = "ZERO_TEAM_OIDC_SECRET"
      redirectUri     = "https://${var.domain}/api/team/auth/callback"
    }
  }
}

resource "aws_security_group" "zero" {
  name        = var.name
  description = "0 console: HTTPS in, SSH only from ssh_cidrs"
  vpc_id      = data.aws_subnet.zero.vpc_id

  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = var.ingress_cidrs
  }
  ingress {
    description = "HTTP, for the Caddy certificate"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = var.ingress_cidrs
  }
  dynamic "ingress" {
    for_each = length(var.ssh_cidrs) > 0 ? [1] : []
    content {
      description = "SSH"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = var.ssh_cidrs
    }
  }
  # Package mirrors, the release download or GitHub clone, the container registries, your model endpoint
  # and identity provider, and SSM. Narrow it once the console runs.
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_iam_role" "zero" {
  name = var.name
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
}

# Read the console's secrets, nothing else in Parameter Store.
resource "aws_iam_role_policy" "parameters" {
  name = "${var.name}-parameters"
  role = aws_iam_role.zero.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["ssm:GetParametersByPath", "ssm:GetParameter"], Resource = local.parameter_arn }]
  })
}

# Session Manager and Run Command (teardown.sh exports the audit log through it).
resource "aws_iam_role_policy_attachment" "session_manager" {
  role       = aws_iam_role.zero.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "zero" {
  name = var.name
  role = aws_iam_role.zero.name
}

resource "aws_ebs_volume" "data" {
  availability_zone = data.aws_subnet.zero.availability_zone
  size              = var.data_volume_size
  type              = "gp3"
  encrypted         = true
  tags              = { Name = "${var.name}-data" }
}

resource "aws_instance" "zero" {
  ami                    = data.aws_ssm_parameter.ubuntu.value
  instance_type          = var.instance_type
  subnet_id              = data.aws_subnet.zero.id
  iam_instance_profile   = aws_iam_instance_profile.zero.name
  vpc_security_group_ids = [aws_security_group.zero.id]

  user_data = templatefile("${path.module}/cloud-init.sh.tftpl", {
    domain         = var.domain
    release_tag    = var.release_tag
    install_method = var.install_method
    region         = var.region
    ssm_prefix     = var.ssm_prefix
    data_volume_id = aws_ebs_volume.data.id
    team_json_b64  = base64encode(jsonencode(local.team))
  })
  user_data_replace_on_change = true

  root_block_device {
    volume_size = 30
    volume_type = "gp3"
    encrypted   = true
  }

  # IMDSv2 only. A hop limit of 1 keeps the containers away from the instance credentials.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  tags = { Name = var.name }
}

resource "aws_volume_attachment" "data" {
  device_name = "/dev/sdf"
  volume_id   = aws_ebs_volume.data.id
  instance_id = aws_instance.zero.id
}
