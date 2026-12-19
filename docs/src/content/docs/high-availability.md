---
title: Replicas and a shared database
description: Run several server replicas that share one PostgreSQL database for coordination (preview, enterprise license).
---

Preview. Replicas share coordination, not data: do not use them for production availability yet. Use one replica ([Server mode](/server-mode/)).

Shared in the database: the scheduler role (one replica starts Sentinel triggers and sends the audit log to your SIEM), replica leases (when a replica stops, the leader marks its unfinished Sentinel runs and turns as failed and says why), the job queue (nothing enqueues work yet), readiness (`/readyz` is 503 without the database), sign-in sessions, team accounts, SCIM tokens and groups, the audit log, Sentinels with their files, triggers and run history, automations, webhook delivery ids (a delivery starts work once) and webhook rate limits. Changes on one replica reach the team views of the others within a second; polling covers anything missed.

Shared findings: each replica publishes the scans, findings, verdicts, triage history, scan events, cases, work items and artifacts it records, within about 2 seconds. The Findings view, finding details, triage, workflow changes, the dashboard's cases and queue, and the findings API on any replica show all of them, and a triage decision made on one replica holds on all. Findings-server uploads, deletes and retention, and edits to a finding (impact assessment, and `verify` and `findings reproduce` run on a replica's host) are made on the shared record. A delete holds on every replica; a scan deleted on a replica, and a replica's reset database, leave the shared findings too.

Not shared (each replica's volume): reports, Threads (a Sentinel's Thread included), the worker list, API keys and collaboration state.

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
- A remote database needs `sslmode` of `require`, `verify-ca` or `verify-full`. The URL may not set `host`, `hostaddr` or `ssl`.

The first replica creates the tables. Each prints its role at start.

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

The chart refuses an install without the Secrets, shared sign-in or (with a network policy) database CIDRs.

## Compose

Create `secrets/database-url` and `secrets/license` next to `deploy/compose/docker-compose.ha.yml`, then (two replicas behind Caddy; it starts no database, so use a managed PostgreSQL):

```bash
docker compose -f docker-compose.ha.yml up -d
```

## Operate

- **Upgrade** one replica at a time. A replica refuses a newer database.
- **Stop:** on SIGTERM a replica answers 503 on `/readyz`, leaves the scheduler role and finishes jobs within `--shutdown-timeout` (1 to 600 seconds, default 20). The rest return to the queue.
- **Killed replica:** its jobs return after a 30 second lease, and the leader marks its unfinished Sentinel runs and turns as failed, naming the stopped replica. Run them again. A replica that stops cleanly ends its lease at once.
- **Restore:** stop all replicas, restore the database and every [volume](/server-mode/#back-up) from the same time, then start them.
- **Database down:** `/readyz` is 503, `/healthz` stays 200, replicas recover on their own.

## Troubleshooting

- **Stops at start:** check the license (`0security config get license`) and that a remote URL sets `sslmode`.
- **No replica leads:** all replicas must reach the same database without idle disconnects.
