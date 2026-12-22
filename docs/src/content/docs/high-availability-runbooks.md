---
title: Runbooks for replicas
description: Back up, restore, upgrade and drain server replicas that share one PostgreSQL database, and what happens when the database is down (preview).
---

Runbooks for [replicas on a shared database](/high-availability/). Preview: they describe what the current build does, including the parts that are not shared yet. The commands assume the Helm chart, release `zero` in namespace `zero`, so the StatefulSet is `zero` and the volumes are `data-zero-0`, `data-zero-1` and so on.

## What lives where

| Where | What |
| --- | --- |
| Shared database | Sign-in sessions and sign-in state, team accounts, SCIM tokens and groups, the audit log, profiles with their files, triggers and runs, automations, findings API keys, webhook secrets, collaboration rooms, webhook delivery ids, the job queue, the findings record (scans, findings, verdicts, triage history), conversation transcripts and leases, reports, the worker list |
| Each replica's volume (`/data`) | Its own SQLite databases (the scans it ran), scan run files, its local copy of each conversation it opened, and `ha-findings-record.db`, a read copy of the findings record. |

Every table in the shared database starts with `zero_`. `zero_schema_migrations` records the schema version.

## Back up

**Shared database.** Use your managed service's automated backups with point-in-time recovery. For a portable copy, use a database that holds only 0security and dump it while the replicas run:

```bash
pg_dump --format=custom --file=zero-$(date +%F).dump "$DATABASE_URL"
```

**Replica volumes.** The SQLite files on a volume are consistent only while its replica is stopped. Kubernetes cannot stop one replica of a StatefulSet on its own, so take a short window:

```bash
kubectl -n zero scale statefulset zero --replicas=0
# snapshot every volume: data-zero-0, data-zero-1, ... (VolumeSnapshot or your storage's snapshot)
kubectl -n zero scale statefulset zero --replicas=2
```

A snapshot taken while the replica runs is crash-consistent at best. Take the database backup in the same window when you want the two to match.

The access token, the database URL and the license come from Secrets: keep those in your secret store, not in the backup.

## Restore

1. Stop every replica: `kubectl -n zero scale statefulset zero --replicas=0`.
2. Restore the database and every volume from the same point in time. Restore each volume to its own ordinal: `data-zero-0` stays replica 0.
3. Start the replicas again with the scale command, or `helm upgrade` with your values.

When you restore only the database to an earlier time, also delete `ha-findings-record.db` on every volume (under `/data/.0`, or `/data/.0/teams/<hash>/` with team sign-in) before the replicas start. It is a derived copy that remembers how far it has read the record; after a restore that position may be ahead of the database. At start each replica sends everything its own databases hold to the record again and rebuilds the copy. Triage decisions come from the record, so decisions made after the restore point are lost.

The build must be the one that wrote the backup, or newer. A build older than the restored schema refuses to start (see below).

## Rolling upgrade

1. Back up the database. Migrations only go forward: there is no downgrade.
2. `helm upgrade zero deploy/helm/zero -n zero -f values.yaml --set image.tag=<new version>`.

The StatefulSet replaces one pod at a time, from the highest ordinal down. Each new pod must be ready for `highAvailability.minReadySeconds` (default 10) before the next is replaced, and the disruption budget allows one replica down at a time. The others keep serving.

The first new pod migrates the database at start. Migrations run under a PostgreSQL advisory lock, so replicas that start at once wait for each other; the chart needs no migration Job. Each migration runs in its own transaction: one that fails is rolled back and the pod does not start, while the ones before it stay applied. The old replicas keep running.

Replicas that are still on the old build keep serving after the migration. A replica refuses to start on a database that a newer build migrated:

```text
0: The database is at schema version 10, newer than this build (9). Upgrade this replica first.
```

So an old pod that restarts during the rollout waits in a restart loop until the rollout reaches it, and **rolling back the image after a migration does not work**: either roll forward to a fixed build, or stop all replicas, restore the database backup from step 1 and start the old build.

Before the upgrade, `/readyz` should be 200 on every replica. The [failure test](#test-it-without-a-cluster) covers the refusal.

## Drain a replica

Deleting a pod, a node drain or a rolling update stops a replica the same way:

1. The pod is marked terminating and leaves the Service. `highAvailability.preStopSeconds` (default 10) delays SIGTERM so the load balancer stops sending to it first.
2. On SIGTERM, `/readyz` answers 503, the replica gives up the scheduler role (another replica takes it within about 5 seconds), stops claiming jobs and ends its event streams.
3. Requests in flight get the drain deadline: `--shutdown-timeout`, 20 seconds unless the chart value `shutdownTimeoutSeconds` sets it. Jobs still running at the deadline return to the queue without using an attempt.
4. The connection pool closes and the process exits.

`terminationGracePeriodSeconds` must cover the delay plus the drain; the chart refuses less than `preStopSeconds` + the drain deadline + 10.

What a drain loses: scans running on that replica stop, and their run files are not visible from the other replicas until it is back. Its conversations are saved and released, so another replica opens them on the next request; agents inside them and pending approvals stop, as after a restart. Its findings and reports stay visible: they are in the shared database.

A replica that is killed instead (OOM, node loss) does not drain. Its connections close, so PostgreSQL releases its scheduler lock and another replica leads within one election round. Its jobs return to the queue when their 30 second lease lapses, with the attempt counted.

Scaling down removes the highest ordinals. With `persistence.retain` their volumes stay; scale up again to bring that data back.

## Database outage

What the replicas do while the shared database does not answer:

- `/readyz` answers 503 on every replica within a few seconds. The first failure is printed once: `Shared database: <error>`.
- `/healthz` stays 200, so Kubernetes does not restart the replicas.
- Sign-in and every signed-in request answer 503 with `Retry-After: 5`, because sessions are in the database. The answer says a service the server depends on is unavailable and never carries the database error text. With all replicas unready, the load balancer has no backend and answers with its own error.
- The scheduler role ends with the connection. No profile trigger fires.
- Findings that scans write locally stay in each replica's outbox and are sent after the database is back.

When the database answers again, the replicas recover on their own: `/readyz` returns 200, sign-in works, existing session cookies are accepted again and one replica leads. Nothing needs a restart. The replicas reconnect to the URL they were given, so for a managed failover the URL must name the service endpoint, not one database host. A managed failover itself has not been tested.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| A replica stops at start with `needs an enterprise license` or `license expired` | The license misses the `ha` feature, or expired more than 30 days ago. Check with `0security config get license` and renew. Running replicas are not checked again, but a restarted one will not start. |
| `the URL must set sslmode to require, verify-ca or verify-full` | The database is not on the loopback. Add `sslmode`. The URL may not set `host`, `hostaddr` or `ssl`. |
| `Set only one of ZERO_HA_DATABASE_URL and ZERO_HA_DATABASE_URL_FILE` | Remove one. The chart sets the file. |
| `newer than this build` | See [Rolling upgrade](#rolling-upgrade). Upgrade the image. |
| `helm install` fails with `replicaCount above 1 needs a shared database` | Set `highAvailability.enabled=true` and the database Secret. |
| Two replicas both print `this replica leads` | They use different databases. Compare the `Shared database:` line each prints at start. |
| No replica leads | All replicas must reach the same database without an idle connection timeout in between. The election holds one connection per replica. |
| A user is signed out when the load balancer switches replicas | The replicas do not share sign-in: every replica needs the same `ZERO_ACCESS_TOKEN`, or the same team configuration. |
| A conversation answers 421 (`thread_owned_elsewhere`), or a live view stops updating | The conversation runs on another replica and this one cannot forward to it. Set `ZERO_HA_REPLICA_URL` on every replica (the chart sets it), let the replicas reach each other on that port, and turn on cookie affinity at the load balancer (see [Kubernetes](/high-availability/#kubernetes)). |
| A webhook fails its signature check on some deliveries | Webhook secrets are in the shared database and read on every delivery, so a rotation applies on the next delivery everywhere. Check that the sender uses the current secret, and that every replica runs a build with shared webhook secrets. |
| `/readyz` is 503 on one replica only | Its own SQLite database, or its connection to the shared database, failed. Read its log. |
| Long requests are cut off during a drain | Raise `shutdownTimeoutSeconds` and `terminationGracePeriodSeconds` together. |

## Test it without a cluster

`pnpm test:ha-failover` in the repository starts two replicas from source on one computer against a throwaway database, kills the one that leads with SIGKILL, and checks that the other keeps serving sign-in, the session made on the killed replica and the shared stores, and takes over the scheduler role. It then restarts the killed replica, cuts both off from the database and back, and starts a replica on a database newer than its build. It needs `pnpm build` and a PostgreSQL server you may create databases on:

```bash
ZERO_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres pnpm test:ha-failover
```

It creates its own database and drops it at the end. Without `ZERO_TEST_POSTGRES_URL` it is skipped. It also runs two replicas that forward conversation requests to each other (`ZERO_HA_REPLICA_URL`), checks the 421 answer when a replica has no address, and kills the owner of a conversation with SIGKILL to check that the other replica takes it over.

## Test it on a cluster

`scripts/ha-kind.e2e.sh` creates a throwaway [kind](https://kind.sigs.k8s.io/) cluster with three workers, starts PostgreSQL inside it, builds the image and installs the chart with `deploy/helm/zero/ci/ha-values.yaml`. While a pod calls `/readyz` through the Service twice a second, it checks the PodDisruptionBudget, runs a rolling upgrade, drains the node of one replica (a second eviction must be refused while that replica is down) and brings the node back. It fails if a call failed. Then it freezes the database and checks that every replica turns unready and comes back when the database does, without a restart. PostgreSQL in the test serves TLS with a self-signed certificate, so the database URL uses `sslmode=require&uselibpqcompat=true` (encrypted, not verified); use `verify-full` with a real database. It needs kind, kubectl, helm, Docker and a license file with the feature `ha`:

```bash
ZERO_KIND_LICENSE_FILE=./license.txt bash scripts/ha-kind.e2e.sh
```

To try it without a license, `ZERO_KIND_TEST_LICENSE=1` (after `pnpm build`) layers a build that also trusts the repository's test key over the image and signs a test license with it. That image is for the test cluster only; the published image refuses the test license.

`scripts/ha-load.mjs` is a small load test: it sends requests to a few paths for a set time and prints requests per second, latency and failed answers per path. Keep the cluster with `ZERO_KIND_KEEP=1` and point it at the Service:

```bash
kubectl -n zero port-forward svc/zero 8080:80 &
node scripts/ha-load.mjs --url http://127.0.0.1:8080 --connections 20 --seconds 30
```

Neither runs in CI. Last run on 2026-12-22 (kind on a laptop, three workers, PostgreSQL 16 in the cluster, test license):

- Install, disruption budget, rolling upgrade and node drain: 0 failed `/readyz` calls out of 192; a second eviction was refused while one replica was down.
- Database frozen: all three replicas answered 503 within 5 seconds and were ready again 3 seconds after it thawed, with no restart.
- Load through a port-forward to one pod, 30 seconds per path, no failed answers: `/readyz` about 9,600 requests per second (p99 4 ms) with 20 connections and 13,500 (p99 7 ms) with 50; `/healthz` 9,000 and 11,400. These paths answer from memory, so the numbers show the HTTP layer, not database-backed requests.

A managed database failover (a cloud provider's PostgreSQL switching to a standby) has not been tested.
