---
title: Runbooks for replicas
description: Manage replicas and recover a shared PostgreSQL database (preview).
---

These [shared database preview](/high-availability/) examples use `zero` for the Helm release, namespace and StatefulSet.

## What lives where

| Where | What |
| --- | --- |
| Shared database | Sessions, users, profiles, audit log, conversations, reports and findings |
| Replica volume (`/data`) | Local SQLite databases, scan files and learning data |

Every table in the shared database starts with `zero_`. `zero_schema_migrations` records the schema version.

## Back up

**PostgreSQL.** Enable point-in-time recovery. For portable backups, dump a dedicated database while replicas run.

```bash
pg_dump --format=custom --file=zero-$(date +%F).dump "$DATABASE_URL"
```

**Replica volumes.** Stop the StatefulSet before snapshotting SQLite.

```bash
kubectl -n zero scale statefulset zero --replicas=0
# snapshot every volume: data-zero-0, data-zero-1, ... (VolumeSnapshot or your storage's snapshot)
kubectl -n zero scale statefulset zero --replicas=2
```

Match database and volume backup times. Live snapshots are only crash-consistent.

Store access tokens, database URLs and licenses separately.

## Restore

1. Stop every replica: `kubectl -n zero scale statefulset zero --replicas=0`.
2. Restore the same timestamp across PostgreSQL and volumes. Keep each volume’s ordinal.
3. Start the replicas again with the scale command, or `helm upgrade` with your values.

:::caution[Restoring only the database]
Delete `ha-findings-record.db` under `/data/.0` or `/data/.0/teams/<hash>/` on each volume before restarting.

Replicas rebuild local copies. **Later triage decisions are lost.**
:::

Use the same build or newer.

## Rolling upgrade

1. Back up the database. Migrations only go forward: there is no downgrade.
2. `helm upgrade zero deploy/helm/zero -n zero -f values.yaml --set image.tag=<new version>`.

Pods upgrade from highest ordinal down after `highAvailability.minReadySeconds` (default 10).

Each migration runs under a lock. Failure rolls back only that migration.

Existing pods keep serving. Older builds can’t restart after migration.

```text
0: The database is at schema version 10, newer than this build (9). Upgrade this replica first.
```

**Rollback requires restoring PostgreSQL.** Upgrade to a fixed build or stop all replicas and restore first.

Before the upgrade, `/readyz` should be 200 on every replica. The [failure test](#test-it-without-a-cluster) covers the refusal.

## Drain a replica

Delete the pod or drain its node.

1. `highAvailability.preStopSeconds` (default 10) allows load balancers to detach.
2. SIGTERM stops scheduling, new jobs and streams. `/readyz` returns 503.
3. After `--shutdown-timeout` (default 20 seconds), unfinished jobs requeue without consuming an attempt. The replica exits.

Set `terminationGracePeriodSeconds` to at least the pre-stop delay plus drain timeout plus 10 seconds.

Scans, agents and approvals stop. Conversations transfer on request. Findings and reports stay available.

After abrupt termination, leadership transfers within one election. Jobs requeue after 30 seconds and consume one attempt.

`persistence.retain` preserves scaled-down volumes for reuse.

## Database outage

`/readyz` returns 503. `/healthz` stays 200. Sign-in and authenticated requests return 503 with `Retry-After: 5`. Profile triggers pause. Findings queue locally.

Replicas reconnect automatically. Use the managed service endpoint for failover (untested).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| A replica stops at start with `needs an enterprise license` or `license expired` | The license misses the `ha` feature, or expired more than 30 days ago. Check with `0security config get license` and renew. Running replicas are not checked again, but a restarted one will not start. |
| `the URL must set sslmode to require, verify-ca or verify-full` | The database is not on the loopback. Add `sslmode`. The URL may not set `host`, `hostaddr` or `ssl`. |
| `Set only one of ZERO_HA_DATABASE_URL and ZERO_HA_DATABASE_URL_FILE` | Remove one. The chart sets the file. |
| `newer than this build` | See [Rolling upgrade](#rolling-upgrade). Upgrade the image. |
| `helm install` fails with `replicaCount above 1 needs a shared database` | Set `highAvailability.enabled=true` and the database Secret. |
| Two leaders | Compare database URLs. Both replicas must use the same database. |
| No leader | Check PostgreSQL connectivity and idle timeouts. |
| Sign-out after switching replicas | Match `ZERO_ACCESS_TOKEN` or team settings across replicas. |
| 421 (`thread_owned_elsewhere`) or stalled live view | Set `ZERO_HA_REPLICA_URL` on each replica. Allow traffic between replicas. Enable cookie affinity ([Kubernetes](/high-availability/#kubernetes)). |
| Intermittent webhook signature failures | Check the sender’s current secret and shared-secret support on each replica. |
| One replica returns 503 on `/readyz` | Check its logs for SQLite or PostgreSQL errors. |
| Long requests are cut off during a drain | Raise `shutdownTimeoutSeconds` and `terminationGracePeriodSeconds` together. |

## Test it without a cluster

Run `pnpm build` first. Set `ZERO_TEST_POSTGRES_URL` to a PostgreSQL server where you can create databases. Without it, `pnpm test:ha-failover` skips the test.

```bash
ZERO_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres pnpm test:ha-failover
```

The test creates and drops a temporary database. It verifies scheduler and session failover after SIGKILL, database reconnection, incompatible schema rejection, conversation transfer and forwarding (421 without an address).

## Test it on a cluster

Install [kind](https://kind.sigs.k8s.io/), kubectl, Helm and Docker. Use a license file with `ha` or the test option below.

The script creates a temporary three-worker cluster with PostgreSQL, builds the image and installs the chart using `deploy/helm/zero/ci/ha-values.yaml`.

1. Check the disruption budget, roll out an upgrade and drain a node. Every `/readyz` probe through the Service (twice a second) must succeed. A second eviction must fail while a replica is down.
2. Restore the node and freeze PostgreSQL. All replicas must become unready and recover without restarting when PostgreSQL resumes.

```bash
ZERO_KIND_LICENSE_FILE=./license.txt bash scripts/ha-kind.e2e.sh
```

Without a license, run `pnpm build` and set `ZERO_KIND_TEST_LICENSE=1` in place of `ZERO_KIND_LICENSE_FILE`. The script signs a test license and adds a build that trusts the repository test key. **Use that image only in the test cluster.** The published image rejects test licenses.

Test PostgreSQL uses a self-signed certificate. `sslmode=require&uselibpqcompat=true` encrypts traffic without verifying the certificate. Use `verify-full` for real databases.

Keep the cluster with `ZERO_KIND_KEEP=1`. Run `scripts/ha-load.mjs` against the Service for per-path throughput, latency and failures.

```bash
kubectl -n zero port-forward svc/zero 8080:80 &
node scripts/ha-load.mjs --url http://127.0.0.1:8080 --connections 20 --seconds 30
```

Neither script runs in CI. Managed PostgreSQL failover remains untested.

**Local results, 2026-12-22.** A laptop ran three kind workers with PostgreSQL 16 and a test license. All 192 readiness probes passed during installation, upgrade and drain. The disruption budget blocked a second eviction. All three replicas returned 503 within five seconds of the freeze and recovered three seconds after thaw without restarting.

The load test forwarded traffic to one pod for 30 seconds per path with no failures. Both probes read from memory. These rates measure HTTP throughput only.

| Connections | `/readyz` requests/s | `/readyz` p99 | `/healthz` requests/s |
| --- | ---: | ---: | ---: |
| 20 | 9,600 | 4 ms | 9,000 |
| 50 | 13,500 | 7 ms | 11,400 |
