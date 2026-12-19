# EKS Terraform example

Creates a VPC, an EKS cluster (EBS CSI, network-policy-capable VPC CNI), an encrypted `zero-gp3` storage class, an IRSA role for the console (optional Bedrock invoke), and a Helm release of [`../../helm/zero`](../../helm/zero).

Not applied by the maintainers against a real AWS account. Run `terraform plan` and read it first.

- Walk-through: [Self-hosting → EKS with Terraform](https://0.security/docs/self-hosting/#create-the-cluster-on-eks-with-terraform)
- Example inputs: [`terraform.tfvars.example`](./terraform.tfvars.example)
- Offline checks: `node --test scripts/eks-terraform.test.mjs` (needs `terraform`)

```bash
cp terraform.tfvars.example terraform.tfvars   # edit region, CIDRs, token, Bedrock ARNs
terraform init
terraform plan
terraform apply
```

After apply, `terraform output kubeconfig_command` writes the cluster to your kubeconfig. Then `helm test zero -n zero`.
