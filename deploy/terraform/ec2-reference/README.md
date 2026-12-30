# EC2 reference deployment

One Ubuntu 24.04 instance running the console with Docker Compose: Caddy HTTPS, an encrypted gp3 data volume at `/data`, OIDC sign-in, secrets from SSM Parameter Store and `DO_NOT_TRACK=1`. IMDSv2 only; SSH closed unless you open it.

Not applied by the maintainers against a real AWS account. Run `terraform plan` and read it first.

- Walk-through: [Reference deployment on AWS](https://0.security/docs/aws-reference/)
- Example inputs: [`terraform.tfvars.example`](./terraform.tfvars.example)
- Start script: [`cloud-init.sh.tftpl`](./cloud-init.sh.tftpl), rendered into the instance user data
- Teardown: [`teardown.sh`](./teardown.sh) exports the audit log, runs `terraform destroy` and deletes the SSM parameters
- Offline checks: `node --test scripts/ec2-terraform.test.mjs` (needs `terraform`; uses `shellcheck` when installed)

```bash
aws ssm put-parameter --name /zero/ZERO_ACCESS_TOKEN --type SecureString --value "$(openssl rand -base64 32)"
aws ssm put-parameter --name /zero/ZERO_TEAM_OIDC_SECRET --type SecureString --value "<client secret>"
aws ssm put-parameter --name /zero/OPENAI_API_KEY --type SecureString --value "<model key>"
cp terraform.tfvars.example terraform.tfvars   # set release_tag, domain, CIDRs, OIDC
terraform init
terraform plan
terraform apply
```

`release_tag` has no default. Use a release newer than v0.49.0. Remove everything with `./teardown.sh`.
