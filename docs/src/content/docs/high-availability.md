---
title: Replicas and a shared database
description: Run several server replicas that share one PostgreSQL database (preview, enterprise license).
---

:::caution[Preview]
Use one production replica ([Server mode](/server-mode/)). Cluster load and managed failover remain untested.
:::

Replicas share PostgreSQL sessions, accounts, audit logs, profiles, reports, webhook limits and conversation history. One leader handles scheduling and SIEM delivery. The shared job queue is unused.

Findings sync within about two seconds. Triage, deletions and database resets affect every replica. Scan files stay local.

## Limits

- Restart interrupted scans manually. Published findings remain available.
- After failover, resend interrupted messages. Agents and approvals stop.
- Rerun interrupted profiles manually.
- Learning data (suggestions and knowledge) stays on each replica.

## Requirements

- Enterprise license feature `ha` ([Free and paid](/server-mode/#free-and-paid)).
- PostgreSQL 16 or newer with TLS. You run backups and failover.
- The same access token or OIDC sign-in on every replica.
- A load balancer that checks `/readyz`.

## Connect the replicas

Set on every replica:

```bash
export ZERO_HA_DATABASE_URL_FILE=/etc/0security/database-url
export ZERO_LICENSE_FILE=/etc/0security/license.txt
0security --host 0.0.0.0 --server-mode
```

The file holds one line: `postgres://user:password@db.example.com:5432/zero?sslmode=verify-full`

- `ZERO_HA_DATABASE_URL` replaces the file (not both). Only the environment sets it.
- Set `ZERO_HA_REPLICA_URL` for forwarding (e.g. `http://10.0.0.12:4321`). Match scheme and port. Use private addresses or one parent domain. Otherwise non-owners return 421 with the owner ID.
- For transcripts above 256 KiB, set `ZERO_HA_BLOB_DIR` to shared storage everywhere or omit it everywhere.
- Remote `sslmode` must be `require`, `verify-ca` or `verify-full`. Omit `host`, `hostaddr` and `ssl`.

## Kubernetes

```bash
kubectl -n zero create secret generic zero-db --from-file=database-url=./database-url
kubectl -n zero create secret generic zero-license --from-file=license=./license.txt

helm install zero deploy/helm/zero -n zero \
  --set secrets.existingSecret=zero-secrets \
  --set highAvailability.enabled=true \
  --set highAvailability.replicas=2 \
  --set highAvailability.databaseSecret.name=zero-db \
  --set highAvailability.licenseSecret.name=zero-license \
  --set 'highAvailability.databaseCIDRs={10.0.0.0/24}'
```

Provide both Secrets, shared sign-in and database CIDRs when using network policies. With HA enabled, `replicaCount` above one overrides `highAvailability.replicas`.

Helm spreads pods across nodes and zones. Rolling updates replace one pod at a time. Use ingress-nginx cookie affinity for live conversations.

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/affinity: cookie
    nginx.ingress.kubernetes.io/session-cookie-name: zero-replica
    nginx.ingress.kubernetes.io/affinity-mode: persistent
```

## Compose

Supply managed PostgreSQL. Create `secrets/database-url` and `secrets/license` beside `deploy/compose/docker-compose.ha.yml`. Start both replicas behind Caddy.

```bash
docker compose -f docker-compose.ha.yml up -d
```

## Operate

Follow [Runbooks for replicas](/high-availability-runbooks/) for upgrades, drains and failover. Back up before migrations. Older images reject newer schemas.

- After a crash, conversations transfer in 15 seconds. Jobs requeue in 30 seconds.

- Restore PostgreSQL and each [volume](/server-mode/#back-up) together while all replicas are stopped.
- During outages, `/readyz` returns 503. Recovery is automatic.

## Troubleshooting

- **Stops at start:** check the license (`0security config get license`) and that a remote URL sets `sslmode`.
- **No replica leads:** all replicas must reach the same database without idle disconnects.
- More in the [runbooks](/high-availability-runbooks/#troubleshooting).
