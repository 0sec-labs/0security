---
title: Replicas and a shared database
description: Run several server replicas that share one PostgreSQL database for coordination (preview, enterprise license).
---

Preview: several server replicas share one PostgreSQL database. Read [what is not shared](#what-is-not-shared) first.

## What is shared

- **Scheduler role.** One replica leads and starts Sentinel triggers. The others stand by.
- **Job queue.** A job a replica leaves unfinished goes back to the queue for another replica. Nothing enqueues work yet, so this has no visible effect today.
- **Readiness.** A replica that cannot reach the database answers 503 on `/readyz`, so the load balancer stops sending it requests.
- **Sign-in sessions.** The store exists but the server does not use it yet.

## What is not shared

These stay on each replica's own volume:

- Findings, scans, reports and Thread transcripts.
- Team accounts, SCIM tokens, API keys and the audit log.
- Sentinels and their triggers. A standby replica does not run the triggers stored in its volume.

Another replica does not see this data, so do not use replicas for production availability yet. Use one replica, as in [Server mode and Docker](/server-mode/).

## Requirements

- The enterprise license feature `ha`. See [Free and paid](/server-mode/#free-and-paid).
- PostgreSQL 16 or newer, with TLS, backups and failover. You run it.
- The same access token or OIDC sign-in on every replica. Sessions are not stored in the database yet.
- A load balancer that checks `/readyz`.

## Connect the replicas to the database

Set these on every replica. The file keeps the password out of the process list:

```bash
export ZERO_HA_DATABASE_URL_FILE=/etc/0security/database-url
export ZERO_LICENSE_FILE=/etc/0security/license.txt
0security --host 0.0.0.0 --server-mode
```

The file holds one line:

```
postgres://user:password@db.example.com:5432/zero?sslmode=verify-full
```

- `ZERO_HA_DATABASE_URL` works instead of the file, but not both.
- A database on another machine needs `sslmode` of `require`, `verify-ca` or `verify-full`. The URL may not set `host`, `hostaddr` or `ssl`.
- Only the environment sets the URL. A repository, project file or the database cannot.

The first replica creates the tables. Each replica prints its role:

```
Shared database: db.example.com:5432/zero, this replica leads
```

## Run on Kubernetes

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

The chart gives each replica its own volume, keeps one up during a node drain, and waits `highAvailability.preStopSeconds` (10) before SIGTERM so the load balancer drops the replica first. It refuses an install missing the database Secret, license Secret, shared sign-in or database address.

## Run with Compose

`deploy/compose/docker-compose.ha.yml` runs two replicas behind Caddy. Create `secrets/database-url` and `secrets/license` next to it (see the comments in the file), then:

```bash
docker compose -f docker-compose.ha.yml up -d
```

It does not start a database. Use a managed PostgreSQL with TLS.

## Upgrade without downtime

Upgrade one replica at a time. The first upgraded replica migrates the database and older replicas keep working. A replica refuses to start on a newer database.

## Stop a replica

On SIGTERM a replica answers 503 on `/readyz`, gives up the scheduler role and stops taking jobs. Running jobs finish within `--shutdown-timeout` (1 to 600 seconds, 20 by default). A job still running at the deadline goes back to the queue and restarts on another replica. Another replica takes the scheduler role within about 5 seconds.

A killed replica's jobs wait out their 30 second lease. Then another replica takes them, and the attempt counts.

## Back up and restore

Back up the database with point-in-time recovery, and each replica's volume as in [Server mode and Docker](/server-mode/#back-up).

To restore, stop all replicas, restore the database and volumes from the same time, then start them.

## When the database is down

Every replica answers 503 on `/readyz`. They keep running, `/healthz` stays 200 so nothing restarts, and they recover within seconds of the database returning.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Stops at start with a license message | The license is missing, expired past its grace period, or lacks `ha`. Check `0security config get license`. |
| Stops with a message about the URL | The database is on another machine and the URL has no `sslmode`. Add one. |
| Database is newer than this build | Upgrade the replica. |
| No replica leads | Check that every replica reaches the same database and that connections are not cut after a short idle time. |

## Limits

No load test or real-cluster test exists yet.
