# Helm chart: `zero`

Single-replica (or HA preview) install of the 0 web console.

- Values: [`values.yaml`](./values.yaml), production-shaped example: [`values.example.yaml`](./values.example.yaml)
- Install and operations: [Self-hosting → Kubernetes with Helm](https://0.security/docs/self-hosting/#run-on-kubernetes-with-helm)
- Offline checks: `node --test scripts/helm-chart.test.mjs` (needs `helm`)

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"
helm upgrade --install zero . -n zero -f values.example.yaml
helm test zero -n zero
```
