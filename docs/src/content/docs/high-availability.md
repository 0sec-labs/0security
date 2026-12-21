---
title: Replicas and a shared database
description: Run several server replicas that share one PostgreSQL database (preview, enterprise license).
---

Preview. Replicas share sign-in, team data, findings, conversations and reports, but they have not yet run on a real cluster under load or through a managed database failover. Until they have, use one replica for production ([Server mode](/server-mode/)).

Shared in the database: the scheduler role (one replica starts profile triggers and sends the audit log to your SIEM), replica leases (when a replica stops, the leader marks its unfinished profile runs and turns as failed and says why), the job queue (nothing enqueues work yet), readiness (`/readyz` is 503 without the database), sign-in sessions, team accounts, SCIM tokens and groups, the audit log, profiles with their files, triggers and run history, automations, findings API keys, webhook secrets, collaboration rooms (who works on what; who is looking right now stays per replica), webhook delivery ids (a delivery starts work once), webhook rate limits, reports (a report made on one replica opens, changes and renders on all) and the queue panel's worker list. Changes on one replica reach the team views of the others within a second; polling covers anything missed.

Shared findings: each replica publishes the scans, findings, verdicts, triage history, scan events, cases, work items and artifacts it records, within about 2 seconds. The Findings view, finding details, triage, workflow changes, the dashboard's cases and queue, and the findings API on any replica show all of them, and a triage decision made on one replica holds on all. Findings-server uploads, deletes and retention, and edits to a finding (impact assessment, and `verify`, `findings reproduce`, `findings triage` and its shortcuts such as `findings suppress`, and `variants` run on a replica's host) are made on the shared record. A delete holds on every replica; a scan deleted on a replica, and a replica's reset database, leave the shared findings too.

Shared conversations: one replica owns each open conversation (a profile's conversation included) and keeps its transcript in the database. If that replica stops, the next request for the conversation on another replica takes it over within about 15 seconds, with its history. A turn that was running is lost and the conversation says so; send the message again. Agents inside the conversation and pending approvals show as stopped, as after a restart. Every replica lists every saved conversation, and the open conversations of the other replicas, marked with the replica that runs them; the list updates when a conversation opens or closes on any replica.

Not shared (each replica's volume): scan run files (the run journal and its result). A report can name scans from any replica, because it reads them from the findings record.

## Limits

- A running scan stays on the replica that runs it. If that replica stops, the scan stops: the findings it published before it stopped are in the record, and you start the scan again. Another replica does not resume it.
- When a replica takes a conversation over, agents inside the conversation and pending approvals stop, as after a restart. Their records stay readable.
- A profile run stays on the replica that started it (the leader, for scheduled runs). If that replica stops, the leader marks the run as failed and you run it again.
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
- Optional, for conversations: `ZERO_HA_REPLICA_URL` is the address other replicas use to reach this one, such as `http://10.0.0.12:4321` (same scheme and port on every replica, private addresses or one parent domain). A request for a conversation another replica owns is then forwarded there; without it the answer is 421 with the owner's id. `ZERO_HA_BLOB_DIR` names a directory on a volume every replica mounts; transcripts over 256 KiB go there instead of the database. Set it on all replicas or none.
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

The chart refuses an install without the Secrets, shared sign-in or (with a network policy) database CIDRs. `replicaCount` above 1 is refused unless `highAvailability.enabled` and the database Secret are set; with them it overrides `highAvailability.replicas`.

With `highAvailability.enabled` the chart also adds:

- A PodDisruptionBudget that lets one replica go at a time.
- Anti-affinity that prefers one replica per node (`highAvailability.antiAffinity`: `soft`, `hard` or `none`) and a spread over nodes and zones. Your own `affinity` replaces both.
- A rolling update that replaces one pod at a time and waits until it has been ready for `highAvailability.minReadySeconds`.
- The `/readyz` readiness and `/healthz` liveness probes (also on one replica) and a `preStop` delay before SIGTERM.

Migrations need no Job: every replica migrates at start under an advisory lock, and pods start one at a time.

Sign-in sessions are in the database, so any replica accepts a cookie. A live conversation and its event stream stay on the replica that runs it, so keep a browser on one replica with cookie affinity at the ingress. With ingress-nginx:

```yaml
ingress:
  annotations:
    nginx.ingress.kubernetes.io/affinity: cookie
    nginx.ingress.kubernetes.io/session-cookie-name: zero-replica
    nginx.ingress.kubernetes.io/affinity-mode: persistent
```

## Compose

Create `secrets/database-url` and `secrets/license` next to `deploy/compose/docker-compose.ha.yml`, then (two replicas behind Caddy; it starts no database, so use a managed PostgreSQL):

```bash
docker compose -f docker-compose.ha.yml up -d
```

## Operate

Step by step: [Runbooks for replicas](/high-availability-runbooks/) (backup, restore, rolling upgrade, drain, database outage, troubleshooting, and a failure test that needs no cluster).

- **Upgrade** one replica at a time. A replica refuses a newer database, so an image rollback after a migration needs the database backup.
- **Stop:** on SIGTERM a replica answers 503 on `/readyz`, leaves the scheduler role and finishes jobs within `--shutdown-timeout` (1 to 600 seconds, default 20). The rest return to the queue. Its conversations are saved and released, so another replica opens them on the next request.
- **Killed replica:** its jobs return after a 30 second lease, and the leader marks its unfinished profile runs and turns as failed, naming the stopped replica. Run them again. Its conversations are taken over after 15 seconds. A replica that stops cleanly ends its lease at once.
- **Restore:** stop all replicas, restore the database and every [volume](/server-mode/#back-up) from the same time, then start them.
- **Database down:** `/readyz` is 503, `/healthz` stays 200, sign-in fails, replicas recover on their own.

## Troubleshooting

- **Stops at start:** check the license (`0security config get license`) and that a remote URL sets `sslmode`.
- **No replica leads:** all replicas must reach the same database without idle disconnects.
- More in the [runbooks](/high-availability-runbooks/#troubleshooting).
