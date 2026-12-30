variable "region" {
  description = "AWS region of the instance and the SSM parameters."
  type        = string
  default     = "eu-central-1"
}

variable "name" {
  description = "Name of the instance, its security group, role and volume."
  type        = string
  default     = "zero-reference"
}

variable "domain" {
  description = "DNS name of the console, for example zero.example.com. Caddy gets a certificate for it."
  type        = string
}

variable "release_tag" {
  description = "Release to run, for example v0.50.0. There is no default: pick one from https://github.com/0sec-labs/0security/releases. It must be newer than v0.49.0, the last release before the npm package."
  type        = string

  validation {
    condition = (
      can(regex("^v\\d+\\.\\d+\\.\\d+$", var.release_tag)) &&
      try(
        tonumber(split(".", trimprefix(var.release_tag, "v"))[0]) > 0 ||
        tonumber(split(".", trimprefix(var.release_tag, "v"))[1]) > 49,
        false,
      )
    )
    error_message = "release_tag must look like v0.50.0 and be newer than v0.49.0."
  }
}

variable "install_method" {
  description = "\"source\" builds the image on the instance from the release tag (a plain build carries no telemetry keys). \"image\" pulls the published image ghcr.io/0sec-labs/0security:<release_tag>."
  type        = string
  default     = "source"

  validation {
    condition     = contains(["source", "image"], var.install_method)
    error_message = "install_method must be \"source\" or \"image\"."
  }
}

variable "ingress_cidrs" {
  description = "Networks allowed to reach ports 80 and 443. Caddy needs port 80 to get a certificate."
  type        = list(string)
}

variable "ssh_cidrs" {
  description = "Networks allowed to reach SSH. Empty (the default) closes SSH; use SSM Session Manager instead."
  type        = list(string)
  default     = []
}

variable "subnet_id" {
  description = "Subnet of the instance. Empty picks a default subnet of the default VPC."
  type        = string
  default     = ""
}

variable "instance_type" {
  description = "Instance type (x86_64). The console needs 2 vCPU and 4 GB plus headroom per concurrent Thread; a source build needs more."
  type        = string
  default     = "t3.xlarge"
}

variable "data_volume_size" {
  description = "Size in GB of the encrypted gp3 data volume mounted at /data."
  type        = number
  default     = 50
}

variable "ssm_prefix" {
  description = "SSM Parameter Store path that holds the console's secrets. Each parameter name becomes an environment variable."
  type        = string
  default     = "/zero/"

  validation {
    condition     = can(regex("^/[A-Za-z0-9_./-]*/$", var.ssm_prefix))
    error_message = "ssm_prefix must start and end with a slash, for example /zero/."
  }
}

variable "oidc_issuer" {
  description = "OIDC issuer URL of your identity provider. Empty writes a placeholder to /data/team.json."
  type        = string
  default     = ""
}

variable "oidc_client_id" {
  description = "OIDC client ID. Empty writes a placeholder to /data/team.json."
  type        = string
  default     = ""
}

variable "owner_oidc_subject" {
  description = "OIDC subject (sub claim) of the first owner. Empty writes a placeholder to /data/team.json."
  type        = string
  default     = ""
}
