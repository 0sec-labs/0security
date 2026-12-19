# Helm chart: `zero`

The 0 web console on Kubernetes: one replica with one volume by default, or several replicas on one shared PostgreSQL database (preview, enterprise license feature `ha`).

- Values: [`values.yaml`](./values.yaml), production-shaped example: [`values.example.yaml`](./values.example.yaml)
- Install and operations: [Self-hosting → Kubernetes with Helm](https://0.security/docs/self-hosting/#run-on-kubernetes-with-helm)
- Offline checks: `node --test scripts/helm-chart.test.mjs` (needs `helm`). It lints and renders the default values, `values.example.yaml` and every file in [`ci/`](./ci/).

```bash
kubectl create namespace zero
kubectl -n zero create secret generic zero-secrets \
  --from-literal=ZERO_ACCESS_TOKEN="$(openssl rand -base64 32)"
helm upgrade --install zero . -n zero -f values.example.yaml
helm test zero -n zero
```

## Several replicas

Set `highAvailability.enabled=true` with a Secret holding the database URL (`highAvailability.databaseSecret`), a Secret holding the license (`highAvailability.licenseSecret`), shared sign-in (`secrets.existingSecret` with `ZERO_ACCESS_TOKEN`, or `team.config`) and, while the network policy is on, `highAvailability.databaseCIDRs`. The chart refuses an install that misses one. `replicaCount` above 1 is refused without a shared database; with one it overrides `highAvailability.replicas`.

What the chart adds with `highAvailability.enabled`:

- One volume per replica (`data-<release>-<ordinal>`), retained on delete and scale-down by default.
- A PodDisruptionBudget with `maxUnavailable: 1`.
- Pod anti-affinity per node (`highAvailability.antiAffinity`: `soft` by default, `hard` or `none`) and a topology spread over nodes and zones. Setting `affinity` replaces both.
- A rolling update that replaces one pod at a time, highest ordinal first, and waits for `highAvailability.minReadySeconds` of readiness before the next.
- A `preStop` delay (`highAvailability.preStopSeconds`) so the load balancer drops a pod before it drains. The grace period must cover the delay, the drain deadline (`shutdownTimeoutSeconds`, default 20) and 10 seconds.
- Readiness on `/readyz` (503 while the shared database does not answer) and liveness on `/healthz` (does not look at the database). Both probes are the same as for one replica.

Migrations: there is no Job. Every replica migrates the shared database at start under a PostgreSQL advisory lock, and the StatefulSet starts pods one at a time. A replica refuses a database that a newer build migrated, so an image rollback after a migration needs the database backup.

Session affinity: sign-in sessions are in the shared database, so any replica accepts a cookie. One replica owns each live Thread; another replica forwards requests for it to the owner at `ZERO_HA_REPLICA_URL`, which the chart sets to `http://<pod IP>:48123` (IPv4; on an IPv6 cluster set it through `extraEnv`). The network policy lets the replicas reach each other on that port. Cookie affinity at the ingress (example in `values.yaml` and `ci/ha-values.yaml`) still saves the forward.

Runbooks (backup, restore, rolling upgrade, drain, database outage, troubleshooting): [docs.0.security/high-availability-runbooks](https://docs.0.security/high-availability-runbooks/).
