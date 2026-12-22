# High availability for server mode

Tracking issue: #1426 (split from #476, R61). Status: preview. Phases 1 to 6 are built, with the gaps listed under each phase; phase 7 has the chart, runbooks, a local failover test, PostgreSQL tests in CI, and an opt-in cluster test and load test, run on a local kind cluster on 2026-12-22. The steps that followed phase 1 are listed under "Delivery steps after phase 1". The user page is [Replicas and a shared database](/high-availability/).

Server mode runs as one process on one SQLite file. This page lists the state that blocks a second replica, picks the storage approach, and splits the work into phases that each ship alone.

## Why it was deferred

The issue says "sell single-node plus support first". That was a sequencing call, not a technical block. Two facts made it expensive:

- 42 source files open SQLite directly, and all of them are synchronous. A shared database is a network call, so every one of them has to become async.
- Several features keep state in process memory. Sessions, sign-in state, rate limits and live event streams all live in one Node process.

Nothing needs a rewrite. The work is large but cuts into small pieces. Phase 1 proves the approach on one piece and ships with this page.

## What HA means here

N stateless replicas behind a load balancer, one managed PostgreSQL that has its own high availability, and shared storage for files. We do not build clustering, consensus or replication. The database carries all shared state and all coordination.

Failover target: losing one replica drops its open connections and in-flight Thread turns. Everything else carries on. Losing the database stops writes until the managed service fails over.

## Inventory: where state lives today

All paths are under the state directory (`~/.0`, `/data/.0` in the image). In team mode the database is `teams/<sha256 of workspace>/data.db`; otherwise `0.db`.

### Durable state in SQLite

| State | Tables or file | Code | HA problem | Target |
| --- | --- | --- | --- | --- |
| Findings, scans, targets, cases, work items, artifacts, verdicts, triage memory, trust graph, coverage, workers, persistent credentials, finding history | `scans`, `targets`, `findings`, `finding_history`, `attack_results`, `verdicts`, `pipeline_events`, `agent_sessions`, `cases`, `work_items`, `artifacts`, `triage_memories`, `workers`, `persistent_credentials`, `trust_graph_edges`, `coverage_scans`, `coverage_units` | `storage/database.ts`, `schema-migrations.ts`, `repositories/` (drizzle on SQLite) | One writer file. Repositories are synchronous. | Postgres, phase 4 |
| Learning | `learning_events`, `learning_knowledge`, `learning_candidates`, `learning_suggestion_keys`, `learning_active`, `learning_work` | `storage/learning.ts` | Same | Postgres, phase 4 |
| Audit log and hash chain | `audit_events`, `audit_checkpoints` | `storage/audit-log.ts`, `audit-chain.ts` | The chain needs one writer at a time | Postgres, phase 3 |
| Team accounts | `team_users` | `storage/team-users.ts` | Each replica caches rows in memory | Postgres, phase 3 |
| SCIM tokens and groups | `scim_tokens`, `scim_groups` | `storage/scim-store.ts` | Same file ownership | Postgres, phase 3 |
| Sentinels, activations, files, triggers, turns | `sentinels`, `sentinel_activations`, `sentinel_files`, `sentinel_file_revisions`, `sentinel_triggers`, `agent_turns` | `storage/sentinels.ts` | Trigger claims use a local transaction and a stale window. Two replicas would both poll. | Postgres, phase 3 and 5 |
| Workflows and triggers | `workflow_definitions`, `workflow_definition_versions`, `workflow_executions`, `workflow_execution_results`, `workflow_triggers` | `storage/security-workflows.ts`, `workflow-triggers.ts` | Executions are driven by the process that started them | Postgres, phase 3 and 5 |
| Server sessions | none: in memory | `web/team-auth.ts`, `web/server-mode.ts` | A cookie works on one replica only | Postgres, phase 1 (store) and 2 (wiring) |

### Durable state in files

| State | File | HA problem | Target |
| --- | --- | --- | --- |
| API keys for the findings server | `findings-api-access/<sha256 of workspace>.json` plus `.lock` | A lock file and an atomic rename work on one disk only | Postgres table, phase 3 |
| Collaboration state (comments, presence snapshot) | `collaboration/<sha256>.json` plus lock | Same | Postgres, phase 3 |
| Webhook secrets | `signed-webhook-<trigger>.json` | Same | Postgres, phase 3 |
| Thread transcripts | `console-sessions/<id>.json` | A live Thread is held by one process; the file is the resume copy | Postgres or object storage, phase 6 |
| Run journals and results | `runs/<scanId>/journal.jsonl`, `final.json` | Appended by the process that runs the scan | Object storage, phase 6 |
| Reports and artifacts | report folders, `engagements/` | Local disk | Object storage, phase 6 |
| Hub mailbox and roster | `hub/<sha256 of project>/` | Per project directory | Stays local: it coordinates processes on one computer |
| Console access token | `access-token` (0600) | Each replica would generate its own | Set `ZERO_ACCESS_TOKEN` from the secret store. No code change. |
| Control token and local engine record | `engines/<sha256 of database path>.json` with pid, nonce and token | "A local engine already owns this database" is a pid check on one machine | Replaced by a lease in the database, phase 5. Per replica, the control token stays local. |
| Remote engines and computers | `engines.json`, `backends.json`, `workers/*.json` and `.env` | Per replica, differ between replicas | Config from the deployment, phase 7 |
| Caches and counters | `last-update-check`, catalog cache, `burndown.json`, `zeroverse-runtime.json` | Harmless duplicates | Stay local |
| Telemetry identifiers | state files under the state directory | One per replica | Stay local. Replicas count as separate installs. |

### In-memory state that breaks with two replicas

| State | Code | What goes wrong | Target |
| --- | --- | --- | --- |
| Team sessions (`Map`, 10,000 cap) | `web/team-auth.ts` | A request routed to another replica looks signed out | Postgres sessions, phases 1 and 2 |
| Access-token sessions | `web/server-mode.ts` | Same | Postgres sessions, phase 2 |
| OIDC sign-in in flight (nonce, PKCE verifier) | `web/team-auth.ts` `pending` | The callback lands on a different replica and fails | Short-lived Postgres rows, phase 2 |
| Login attempt counters | `team-auth.ts` `attempts`, `server-mode.ts` `LoginThrottle` | Each replica gives an attacker a fresh budget | Postgres counters, phase 2 |
| SAML requests in flight and the replay cache | `enterprise/src/saml/provider.ts`, `cache.ts` | A response replays across replicas; the ACS post lands elsewhere | Postgres rows with expiry, phase 2 |
| SCIM request rate | `web/scim-routes.ts` | Per replica budget | Postgres counters, phase 2 |
| Webhook delivery dedupe and rate windows | `web/github-webhook.ts`, `signed-webhook.ts` | A redelivery handled twice | Postgres insert-if-absent, phase 5 |
| Live Thread sessions, event buffers and listeners | `web/console-gateway.ts` (`ManagedSession`) | Event streams are held by one process | Thread lease and routing, phase 6 |
| Event fan-out (SSE) | `presentation/event-bus.ts`, `web/team-presence-stream.ts`, `web/dashboard-api.ts` | Clients on replica A miss events from replica B | LISTEN and NOTIFY, phase 5 |
| Presence | `web/collaboration.ts` | Per replica | Postgres plus NOTIFY, phase 5 |
| Sentinel watches and comment throttles | `web/sentinel-runner.ts` | Each replica starts its own | Leader only, phase 5 |
| Static asset and read caches | `web/dashboard-http.ts`, `read-cache.ts` | Safe: derived data | Stay local |
| Database file guard | `local-engine.ts` | Checks a pid on this machine | Not needed with Postgres. SQLite mode keeps it. |

### Processes that must run once

Run these on one replica at a time:

- The Sentinel scheduler tick (every 15 seconds) and the GitHub, Bitbucket, release and check pollers.
- The audit sink push to a SIEM. Two replicas send every event twice.
- Audit retention and rotation.
- Idle Thread reaping for sessions a replica owns stays per replica.

Election uses a PostgreSQL session advisory lock. A replica runs `pg_try_advisory_lock(key)` on a dedicated connection every few seconds. The holder is the leader. If its connection drops, PostgreSQL releases the lock and another replica takes over within one interval. Each job also checks `claimTrigger` on the database row, so a leader change in the middle of a tick cannot start a job twice. Leadership is an optimization over row claims, not the only protection.

## Decisions

### Storage: a thin async interface per subsystem

Each subsystem gets a small async `Store` interface with two implementations, SQLite and Postgres, written as plain SQL for each. One contract test suite runs against both.

We do not use a query builder or ORM across both dialects. The reasons:

- drizzle has separate SQLite and Postgres cores with different types, and the SQLite one is synchronous. One schema definition cannot serve both.
- Most queries are small. Hand-written SQL per dialect is easy to read and review.
- A contract suite catches any difference in behaviour. This is the check that matters.

### Where the code lives

- The interface and the SQLite implementation stay in the open engine. The free product runs on SQLite exactly as before.
- Everything that needs a shared database sits in `enterprise/src/ha/` behind the license feature `ha`: the PostgreSQL pool, migrations, the Postgres stores and leader election.
- `packages/cli/src/ha-bridge.ts` is the one place outside `enterprise/` that imports it. It checks `hasFeature("ha")` and returns a store. Call sites use plain `if` checks. There is no plugin interface.
- A license that expires keeps the server starting. Past the grace period, a server that names a shared database refuses to start with a clear message, because it cannot silently fall back to a different database. This matches how the other paid features report expiry.

### Connection and egress

The database is an operator-named destination, like the audit sink. The URL comes only from `ZERO_HA_DATABASE_URL` or from the file that `ZERO_HA_DATABASE_URL_FILE` names. A repository, a project file or a database cannot supply it. A database on another machine needs `sslmode` of `require`, `verify-ca` or `verify-full`. The password never appears in logs or errors. The entry `ha-shared-database` in `scripts/egress-inventory.json` and the data-flow page register it.

### Migrations

Versioned, forward-only, numbered 1, 2, 3 with no gaps, kept in code. Every replica runs them at start:

1. Take a session advisory lock on a fixed key. Other replicas wait.
2. Read the highest applied version from `zero_schema_migrations`.
3. Refuse to run if the database is newer than the build.
4. Apply each pending migration in its own transaction and record it in the same transaction.
5. Release the lock.

Rolling upgrades use expand then contract. A release may add columns and tables. It may remove or rename them only one release after nothing reads them. Phase 1 tests concurrent starts, rollback of a failing migration and the newer-database refusal.

### Audit hash chain across replicas

The chain stays one linear chain. Each append runs in one transaction that takes `pg_advisory_xact_lock(audit-key)`, reads the newest hash, inserts the new row and commits. One writer at a time keeps the order and the links intact. Contention is low because audit events are few and small. Rotation checkpoints use the same lock. The verifier is unchanged: it reads rows by id and expects no gaps. A sequence default can leave a gap after a rollback, so the writer assigns the next id itself, inside the lock. Phase 3 tests this with many parallel writers.

### Sessions

Rows in `zero_ha_sessions`, keyed by the SHA-256 of the cookie value. The raw cookie never reaches the database, so a database leak does not give out usable sessions. Fields are account ID, optional fixed role, creation time and expiry. Revoking an account deletes its rows, so it takes effect on every replica at once. Replicas may cache a session for a few seconds to save a round trip. A cache makes revocation lag by that long, so the default is no cache.

### Job queue

Sentinel runs, workflow executions and queued turns become rows with a status. A worker takes one with:

```sql
SELECT id FROM jobs WHERE status = 'queued' AND run_after <= now()
ORDER BY run_after FOR UPDATE SKIP LOCKED LIMIT 1
```

The claim sets an owner and a lease time in the same transaction. A running job renews its lease. A job whose lease lapsed returns to the queue. This replaces the pid check, which means nothing across machines.

### Event fan-out

A replica that creates an event writes it, then runs `NOTIFY` on a channel. Every replica runs `LISTEN` on one dedicated connection and forwards events to the browsers it serves. The payload carries only an ID; NOTIFY payloads are capped near 8 KB and the listener reads the row. Streams that need replay read from the table with the last seen ID after a reconnect.

### Threads

A live Thread has an in-process agent runtime, so one replica owns it at a time. The owner holds a lease row. A request for a Thread that another replica owns is routed there: the load balancer uses a cookie hash for stickiness, and a replica that receives a request it does not own forwards it to the owner. When the owner dies, the lease lapses and any replica resumes the Thread from the stored transcript. The interrupted turn is lost and shown as such. This is the hardest part, which is why it comes late.

### Findings database (phase 4)

The drizzle repositories are synchronous and have about 64 callers, including the scan loop, which writes each finding as it is found. Making every one of them async is the 4 to 6 weeks in the phase table. It is also not needed to share findings, so phase 4 uses a narrower boundary:

- **Writers stay local and synchronous.** Scans, agents, Threads and imports keep writing to the replica's own SQLite files, the main database and one per run. `run-storage.ts` already treats these as execution state. Single-node mode does not change at all.
- **Postgres holds the record.** With a shared database, a replica publishes what its local databases record into `zero_ha_findings_record`: one row per scan, finding, verdict and triage history entry, keyed by kind and ID, with the SQLite row as JSON. A local outbox (a table and triggers that the replica adds to each local database it publishes) lists changed rows in the same transaction as the change. The publisher sends everything the outbox lists in one Postgres transaction, so a scan and its findings arrive together.
- **One writer at a time.** Every write to the record takes `pg_advisory_xact_lock` on one key and stamps each row it changes with the next value of a sequence. Holding the lock until commit makes commit order match sequence order, so a reader that has seen sequence N has seen everything below N.
- **Triage belongs to the record.** Triage and workflow columns of a published row are never overwritten by a later publish. A new row of a known family takes the family's current decision, as `saveFinding` does locally. Triage and workflow changes from the console go to Postgres by fingerprint, under the same lock, with the history row in the same transaction. Two replicas that triage one family at once are applied one after the other; the history shows both, in order.
- **Reads come from a local copy.** Each replica keeps a read copy of the record in its own SQLite file (`ha/findings-record.db`) and pulls rows past its sequence cursor before each findings read and every 2 seconds. The cursor is stored in the same SQLite transaction as the rows. All existing read code runs on this copy unchanged. Triggers refuse every write to the copy except the pull, so a route that was not moved fails loudly instead of writing a change that no other replica sees.
- **What is shared:** the Findings view (families, scans, scan findings, family detail), triage, workflow, triage history, the findings read API, scan events, cases, work items and artifacts, findings-server uploads, deletes and retention, and finding edits (impact assessment, model and live verification, reproduction). Learning stays local: its writes run inside the workflow store's transactions, which move in phase 3.
- **Changes through the record.** An upload, a delete, retention and an edit of one finding run the same repository code as on one server, on a scratch in-memory database seeded with the rows the change reads, inside the record's lock. What the change wrote and deleted goes back in that transaction. Columns an edit changes join the row's owned columns, which a later publish keeps, as it keeps triage.
- **Tombstones.** A deleted row stays as a tombstone that names the local database it came from; that database cannot publish it again. A database's own delete (listed by its outbox) applies only to rows it published last. A reset or removed database's rows are deleted by its origin id.

## Minimal topology

- 2 or more replicas of the same image, behind a load balancer with TLS.
- One managed PostgreSQL 16 or newer with its own failover, backups and point-in-time recovery.
- Shared storage for files: object storage, or Postgres for small ones.
- Secrets from the platform: `ZERO_ACCESS_TOKEN`, `ZERO_HA_DATABASE_URL_FILE`, `ZERO_LICENSE_FILE`, provider keys.
- `/readyz` returns 503 when the database does not answer, so the load balancer drops that replica.

## Phases

Each phase ships alone and keeps single-node SQLite working. Effort is one engineer's guess including tests and docs.

| Phase | Scope | Ships | Effort |
| --- | --- | --- | --- |
| 0 | This design | Page | done |
| 1 | `SessionStore` interface, SQLite store, Postgres store, migrations, license gate, contract tests | Not wired to the server yet. Proves the approach. | 1 week, done |
| 2 | Wire sessions into team and access-token sign-in (async resolve, about 15 call sites). Move OIDC and SAML in-flight state, replay cache and login counters to Postgres. | A server can run 2 replicas for sign-in. Everything else is still single-node, so not yet supported. | 2 weeks |
| 3 | Team users, SCIM, API keys, collaboration and webhook secrets to stores. Audit log with the single-writer chain. Sentinel and workflow stores. | All account and audit data in Postgres | 3 to 4 weeks (accounts, SCIM, audit, Sentinel and workflow stores wired; findings keys, collaboration and webhook secret stores wired into the dashboard server) |
| 4 | Findings database: the drizzle repositories and the 42 direct SQLite users become async stores | Findings in Postgres | 4 to 6 weeks (shared findings record built: scans, findings, verdicts, triage and history, scan events, cases, work items and artifacts; uploads, deletes, retention and finding edits through the record; local deletes as tombstones; CLI triage and variant commands on a replica host; reports and the worker list shared. Learning reads and curation still open) |
| 5 | Leader election, job queue with `SKIP LOCKED`, LISTEN and NOTIFY fan-out, dedupe tables | Schedulers and pollers run once; live updates cross replicas | 2 to 3 weeks (election, queue, webhook delivery dedupe, replica leases, leader-only audit push, shared webhook rate windows and fan-out built; Sentinel runs and turns on the queue wait for phase 6) |
| 6 | Thread leases and routing, transcripts and run files in shared storage | A replica can fail mid-session and the Thread resumes | 4 to 6 weeks (Thread leases, takeover, fenced transcripts in Postgres, a filesystem blob store, forwarding, Sentinel Threads, the Thread list across replicas and Thread notices on the change feed built; scan run files and the agents inside a Thread still open) |
| 7 | Helm chart replicas and disruption budget, runbooks (backup, restore, rolling upgrade), failure and load tests | Supported HA release | 2 to 3 weeks (chart, runbooks, a local failure test with two-process forwarding and Thread takeover, and PostgreSQL tests in CI built; the cluster test, with a database freeze, and the load test ran on a local kind cluster on 2026-12-22; a managed database failover is not tested) |

Total: about 5 to 7 engineer-months. Phases 2 and 5 first give the best return: a team can then survive a replica restart without everyone signing in again.

Do not claim HA in the docs before the storage phases are done. Until then, `server-mode.md` keeps saying one replica, and the shared database page says preview.

## Risks

- Sync to async touches 42 files. Mitigation: one subsystem per pull request, contract tests first.
- SQLite and Postgres differ: types, `LIKE` case rules, transaction isolation, integer size. The contract suite and a Postgres run in CI catch them. The CI runner needs a Postgres service. Until then the Postgres tests run only where `ZERO_TEST_POSTGRES_URL` is set.
- Up to v0.49.0 the release binary was built with Bun, and phase 1 did not test the pure JavaScript `pg` driver inside it. Releases after v0.49.0 ship only the Node.js package, so this no longer applies.
- Clock differences between replicas move session expiry by their difference. With eight-hour sessions this is small; leases use database time.
- Leader flapping if the database connection is unstable. Row claims keep jobs safe; only latency suffers.
- A shared database widens the blast radius of a leak. Store only hashes of tokens and cookies, and require TLS off the loopback.
- Thread routing adds a forward hop and a failure mode. Keep the sticky cookie as the common path.
- An expired license and a named database: the server refuses to start. Operators need that message in the runbook.

## Not in scope

- Our own clustering, consensus or replication. The managed database does this.
- Multi-region or active-active across regions.
- SQLite to Postgres migration tooling for existing data. A later phase may add a one-way export.
- Sharing one SQLite volume between hosts. This stays unsupported.
- Per-customer isolation inside one deployment.
- Autoscaling policy. The chart will set a replica count.

## Phase 1 as built

- `packages/engine/src/storage/session-store.ts`: the `SessionStore` interface and `SqliteSessionStore`. Nothing in the open product calls it yet.
- `enterprise/src/ha/`: config, `createHaPool`, migrations and `PostgresSessionStore`. The `ha` feature is in `enterprise/src/license.ts`.
- `packages/cli/src/ha-bridge.ts`: `openHaSessionStore` checks the license, opens the pool and migrates. The assignment to `SessionStore` there is the compile-time check that the Postgres store matches the interface.
- Tests: one contract suite (`web/__fixtures__/session-store-contract.ts`) runs against SQLite always and against PostgreSQL when `ZERO_TEST_POSTGRES_URL` is set. Enterprise tests cover the URL rules, concurrent migrations, rollback and hashed storage.

Why sessions first: they are the first thing a second replica breaks, they have a small surface (create, read, delete, delete by account), and they hold no findings, so a mistake cannot lose evidence. API keys and SCIM tokens came next in the ranking, but the keys sit in a file store with a lock file and need a larger change.

## Delivery steps after phase 1

The remaining work shipped as small steps in this order: durable job queue, leader election, health and readiness, graceful drain, Helm and compose wiring, docs. They are numbered 2 to 7 in issue #476 and are separate from the storage phases in the table above. The storage phases (accounts, audit, findings, Threads) followed; see the sections below.

### Job queue as built

- Migration 2 creates `zero_ha_jobs`: kind, JSON payload, optional dedupe key, status (`queued`, `running`, `done`, `dead`), attempts, owner, lease time and last error.
- `PostgresJobQueue` in `enterprise/src/ha/job-queue.ts` claims one job with `FOR UPDATE SKIP LOCKED`, renews leases, completes, fails with a retry delay, releases and reaps lapsed leases. All times are database time.
- A unique index on kind and dedupe key, for jobs that are queued or running, makes a repeated enqueue return the open job.
- A job that used its attempts becomes `dead` and stays for inspection until it is purged.
- `JobWorker` in `enterprise/src/ha/job-worker.ts` runs handlers by kind with a concurrency limit, renews each lease, aborts a handler whose lease was lost and drops its result. `stop` waits, then returns unfinished jobs to the queue without using an attempt.
- `openHaJobs` in `packages/cli/src/ha-bridge.ts` checks the license and returns the queue and a worker factory. The server does not enqueue anything yet: Sentinel and workflow runs move onto it when their stores move to the database.
- Tests: a worker against an in-memory queue, and the Postgres queue with competing claimers, dedupe races, lapsed leases and purge. The Postgres tests run only where `ZERO_TEST_POSTGRES_URL` is set.

### Leader election as built

- `LeaderElector` in `enterprise/src/ha/leader.ts` holds one dedicated connection and calls `pg_try_advisory_lock` on it every 5 seconds. A leader checks the same connection with `SELECT 1`. A connection that fails or does not answer within two intervals ends leadership at once, and the server releases the lock when the session ends.
- `HaRuntime` in `enterprise/src/ha/runtime.ts` owns the pool, the queue, the workers and the election for the `scheduler` role. `openHaRuntime` in the bridge opens it.
- Server mode opens the runtime when a shared database is named. A named database that cannot be used stops the start.
- The Sentinel scheduler fires due triggers only on the leader. Every replica still observes its own Threads. With the shared Sentinel store (phase 3) a standby replica sees the same triggers and does not fire them, and a webhook-started check on any replica claims the trigger row first, so a leader change or a webhook cannot start one occurrence twice.
- Not gated yet: the audit sink and retention, because the audit log is still a local file per replica.
- Tests: a fake server for takeover, connection loss and hangs; real PostgreSQL for five competing replicas, a killed leader session and a handover on stop.

### Readiness as built

- `HaRuntime.healthy()` answers from memory. A timer reads `zero_schema_migrations` every 2 seconds with a 2 second limit. A failed check, or a check that stops completing, makes the replica unhealthy. A later success restores it.
- In server mode `/readyz` returns 503 when this replica's own database or the shared database is unhealthy. `/healthz` stays a liveness check and does not look at the database, so an outage does not make the platform restart every replica.
- The first failure is reported once on stderr, not on every check.
- Tests: a fake pool for failure, recovery and hangs; real PostgreSQL for a dropped schema.

### Graceful drain as built

On SIGTERM a replica with a shared database runs these steps at once, inside the `--shutdown-timeout` deadline:

1. `/readyz` returns 503, so the load balancer stops sending new requests.
2. The replica resigns the scheduler role. Another replica takes it on its next round, within about 5 seconds. This replica starts no more Sentinel triggers.
3. Job workers stop claiming. Running jobs get the rest of the deadline. A job still running at the deadline is aborted and returned to the queue without using an attempt, so another replica runs it from the start.
4. After requests and services finish, the connection pool closes.

A process that is killed instead, or exits after the failsafe, leaves its jobs with a lease that lapses. The next reaper returns them with the attempt counted.

The platform should wait before it sends SIGTERM, so the load balancer sees the 503 first. The Helm chart does this with a preStop delay.

Tests: a fake pool for resignation and repeated calls; real PostgreSQL for a drain that finishes one job, returns another and hands the scheduler role to a second replica. The shutdown order in the server itself has no test of its own.

### Helm and compose as built

- The chart keeps one replica by default and renders the same manifests as before. `highAvailability.enabled` raises the replica count (2 to 20), keeps one volume per replica, adds a PodDisruptionBudget (`maxUnavailable: 1`), a topology spread over nodes, a `preStop` delay, and an egress rule to the database.
- The database URL and the license come from Secrets you create, mounted as files. The chart renders neither value.
- The chart refuses an install that cannot work: no database Secret, no license Secret, no shared sign-in (each replica would make its own access token), a grace period shorter than the delay plus the drain, or no database CIDR while the network policy is on.
- `deploy/compose/docker-compose.ha.yml` runs two replicas behind Caddy with `/readyz` health checks and cookie stickiness. It does not start a database, because a database on the compose network is on another machine and needs TLS.
- `replicaCount` stays refused. A replica count above 1 without a shared database still corrupts SQLite.
- Tests: `helm lint` and `helm template` cases in `scripts/helm-chart.test.mjs` and `docker compose config` in CI. Nothing was installed on a cluster, and the compose file was not run, because Docker is not available here.

### Findings keys, collaboration and webhook secrets as built

- The three Phase 3 stores are wired into the dashboard server. `openHaSessionStore` already returned `findingsAccess(workspaceId)`, `collaboration(workspaceId)` and `webhookSecrets`; the server now uses them when `ZERO_HA_DATABASE_URL` names a database, and keeps the file store when it does not. One server behaves exactly as before.
- `FindingsAccessTokenStore` and `CollaborationService` hold no file logic of their own. They take a `FindingsAccessKeyStore` or a `CollaborationRoomStore`, so the file and PostgreSQL implementations are the only two, and the web layer is the HTTP-shaped part: scopes, credential checks, presence and the routes. `WebhookSecretStore` is gone; both webhook receivers use `AsyncWebhookSecretStore` over a `WebhookSecretBackend`, which is a file on one server and the shared table on several.
- A room set is one document, so a write is a compare-and-swap on a workspace version (migration 10 adds the column). A replica that loses the swap re-reads and applies its change again, so a member added on one replica is never dropped by a write on another. A swap that keeps losing answers 409 rather than overwriting.
- Keys and secrets are read per request, so a key revoked or a secret rotated on one replica applies at the next request on every other. Nothing is cached.
- Tests: `ha-phase3-dashboard.test.ts` runs two real `0 web --server-mode` replicas on one PostgreSQL and drives the real routes: a findings key minted on one replica reads on the other and is refused there once revoked; a room joined by one account on one replica lists both accounts after another joins on the other; a webhook secret created on one verifies, rotates and fails on the other. `ha-collaboration-replicas.test.ts` makes the compare-and-swap interleaving exact, which a live HTTP race cannot. Both skip unless `ZERO_TEST_POSTGRES_URL` is set.
- The Sentinel and workflow stores (built in #1507) sit alongside these on the same bridge, so a replica serves the triggers and automations another replica made. What is still open in phase 3 is nothing: the remaining phase 5 work is listed under webhook delivery dedupe.

### Docs as built

The page `high-availability.md` says what the replicas share (scheduler role, job queue, readiness, sign-in, accounts, audit, Sentinels, workflows, findings API keys, collaboration rooms, webhook secrets and the findings record) and what stays on each replica. That list has since shrunk to scan run files; see "Limits" below. It covers setup, rolling upgrades, drain, backup, database outage and troubleshooting. `server-mode.md` keeps its single-node claims and links to the preview.

### Shared findings record as built (phase 4)

- Engine: `storage/findings-record.ts` holds the `FindingsRecordStore` interface, the rules both stores apply (`FINDINGS_RECORD_KIT`: keep the record's decision and owned columns on publish, inherit a family's decision for a new row, triage and workflow patches, edited rows, references) and an in-memory store. `repositories/record-repository.ts` adds the outbox (insert, update and delete triggers, and an origin id per database), the read copy's guard and the copy's list of published databases. `storage/record-transaction.ts` runs a change on a scratch database (`runOnRecord`) and says which rows each change reads (`RECORD_LOADS`). None of it runs in single-node mode: a database gets the outbox only when a replica with a shared database publishes it.
- Kinds: scans, cases, findings, verdicts, triage history, scan events, work items and artifacts. History and scan events are append-only. Cases, work items and artifacts have derived ids, so two local databases can hold the same row; the record keeps the version published last, and when that version is deleted a replica that still holds the row publishes it again.
- Enterprise: migration 8 creates `zero_ha_findings_record` and its sequence. Migration 10 widens the kinds and adds `origin` (the local database that published the row last), `deleted` and `blocks` (tombstones: the row is cut to its id; `blocks` names the database that may not publish it again) and `refs` (`field=value` pairs with a GIN index that changes select by, filled from existing rows). `PostgresFindingsRecordStore` in `enterprise/src/ha/postgres-findings-record.ts`. Rows are JSON text, not JSONB, because captured responses can hold NUL characters.
- Bridge and server: `openHaFindingsRecord` in `ha-bridge.ts`. Server mode publishes and pulls at start (a failure stops the start) and every 2 seconds. `web/findings-record-sync.ts` does both and keeps two read copies: every row (the Findings view, as one server merges its main and run databases) and rows of main databases only (the findings API, the dashboard's cases, queue and scan events, as one server reads its main database there). It retires the rows of a database that was reset or removed, using the copy's list of which origin each path had, across restarts. Triage and workflow routes write to the record. Upload, delete and retention (the leader prunes) and impact assessment edits run through the record. `ha-finding-edits.ts`: on a replica's host (a shared database named, no `--db-path`), `verify` and `findings reproduce` read findings from the read copy and store their results on the record.
- Tests: `ha-findings-record.test.ts` runs the store contract (publish, tombstones, own deletes, retiring a database, owned columns, serialized transactions, case graph kinds) and two replicas over the handlers (scan on A, triage on B; concurrent triage; one upload sent to both replicas at once; delete and retention that hold when A publishes again after a restart; an impact assessment on B for A's finding; verification on B's host; a local scan delete, a reset database and a removed run database; cases, work items and scan events equal on both, the findings API without run findings) on the in-memory store and on PostgreSQL when `ZERO_TEST_POSTGRES_URL` is set. Removing the tombstone check, the advisory lock, the owned-column merge, the republish of derived rows or the main copy's scope filter fails them.

Left in phase 4:

- Learning reads and curation. A finished run's learning events are written with the run (phase 3); nothing in the server reads them yet.
- Source verification and remediation receipts of a console session are scans in the replica's main database and are published, but a Thread stays on its replica (phase 6), so only that replica reads them.
- A table this design does not share (agent sessions, attack results, trust graph edges) stays on the replica that wrote it, and a delete through the record does not reach it.

## Phase 3: Sentinel and workflow stores as built

- The store logic stays in the open engine and is written once per store against a small async SQL surface, `SharedSqlDatabase` in `packages/engine/src/storage/shared-sql.ts` (`all`, `run`, `transaction`, portable SQL with `?` placeholders). `SharedSentinelStore` (`shared-sentinels.ts`), `SharedSecurityWorkflowStore` and `SharedWorkflowTriggerStore` (`shared-workflows.ts`) give the same answers as the SQLite classes, async. The pure parts (trigger validation, edits, claims, releases, the circuit breaker, execution updates) moved out of the SQLite classes into functions both use, so the two cannot drift there.
- `enterprise/src/ha/postgres-shared-sql.ts` runs that SQL on the pool. Every transaction takes `pg_advisory_xact_lock` with one fixed key per store, so writes from all replicas run one at a time, like `BEGIN IMMEDIATE` on one machine. Trigger claims, turn reservations by idempotency key, file revisions and workflow revisions are compare-and-set inside that lock. Reads take no lock.
- Migration 9 creates the `zero_ha_sentinels`, `zero_ha_sentinel_activations`, `zero_ha_sentinel_files`, `zero_ha_sentinel_file_revisions`, `zero_ha_sentinel_triggers`, `zero_ha_agent_turns`, `zero_ha_workflow_*`, `zero_ha_learning_events`, `zero_ha_learning_work` and `zero_ha_webhook_deliveries` tables. Timestamps stay ISO text; sorted and compared text columns use the C collation so order matches SQLite.
- `SentinelDataStore` and `WorkflowDefinitionStore` (`sentinel-data-store.ts`) are the shapes the server codes against: every method answers at once (SQLite) or with a promise (shared). The Sentinel runner, turn delivery, Bitbucket runs, the Sentinel and workflow routes and workflow authoring await every call. Turn delivery handles Thread events one at a time through a generator driver, so on SQLite everything still runs synchronously and in the same order as before.
- Server mode with `ZERO_HA_DATABASE_URL` passes the shared stores from `openHaSessionStore` into the workspace services. Without it nothing changes: the SQLite stores open from the database path.
- With a shared store the runner skips the pid check that marks another process's running activations and turns as failed: another replica's pid means nothing here. The replica lease (phase 5) replaces it: the leader closes out the work of a replica whose lease lapsed.
- A finished workflow run's learning events and work items are written to `zero_ha_learning_events` and `zero_ha_learning_work` in the run's own transaction, as on one machine. Not moved: reading and curating learning (`LearningStore`: candidates, knowledge, the work queue), which nothing in the server reads yet; workflow executions' pid-based interruption (skipped on the shared store), and `WebWorkflowService.getExecution` and `listExecutions` for the engine port, which stay synchronous and answer empty on the shared store; the HTTP execution routes read the shared store. A Thread bound to an automation is not checked against the shared store when it is created; the editor reports a missing automation on its first read. Sentinel Threads stay on the replica that made them (phase 6).
- Tests: `packages/cli/src/web/__fixtures__/sentinel-store-contract.ts` runs on two handles at once against the SQLite classes, the shared stores over SQLite and PostgreSQL (`ha-sentinels.contract.test.ts`): concurrent trigger claims, turn reservations, file revisions and workflow saves each have one winner. Without the advisory lock four of them fail on PostgreSQL. `ha-sentinels-replicas.test.ts` runs two Sentinel services: what one makes the other serves, a due trigger ticked on both starts one run, and only the leader polls.

## Phase 5: webhook delivery dedupe as built

- `WebhookDeliveryStore` (`packages/engine/src/storage/webhook-delivery-store.ts`) claims a key once for a window: one `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at <= now` that changes a row only for a new or expired key. Keys are stored as SHA-256 hashes; expired rows are pruned every 200 claims.
- The GitHub and signed webhook receivers keep their in-memory dedupe and, in server mode with a shared database, also claim the key in `zero_ha_webhook_deliveries`. GitHub keys stay on the signed bytes; signed triggers key on trigger and delivery. A delivery that reaches two replicas, or reaches one again, starts work once. When the shared table cannot be reached the receiver answers 503 so the sender retries, rather than risk a second run.
- Tests: `ha-webhook-deliveries.test.ts` sends one GitHub and one signed delivery to two replicas at once: without shared claims both start it, with them one does (shared stores over SQLite, and PostgreSQL with each replica on its own handle). An unreachable store answers 503.

## Phase 5: replica leases as built

- Migration 11 creates `zero_ha_replica_leases` (replica id, start, renewal, expiry), adds `owner_replica` to `zero_ha_agent_turns` and creates `zero_ha_cursors`.
- Each server process gets a replica id at start. `HaRuntime` takes a lease under it before anything else and renews it every 10 seconds for 30 seconds, in database time. A renewal that finds its own lease already lapsed is reported: another replica may have closed out its work. A clean stop ends the lease at once, so the work is closed out without waiting. A database that does not answer cannot hold up the shutdown.
- The shared Sentinel and workflow stores stamp the replica id on the runs, turns and workflow executions they create (`ownerReplica`). Work from before leases has no owner and is left alone.
- On every scheduler tick the leader lists the replicas that own open work, asks which leases lapsed (a replica with no lease row counts as lapsed), and closes their work out in one transaction under the store lock: runs and turns become `failed` with a reason that names the replica and the time it stopped, turns are noted as interrupted (the next turn is told, and the trigger's failure count does not grow), workflow executions become `interrupted`. Only rows still open change, so two leaders in a row change them once. Nothing unfinished is ever reported as completed. A standby replica closes out nothing, and a replica never closes out its own work: it is alive.
- One server keeps the pid check. `engines/<sha256>.json` stays as the local engine record for the control token.
- Tests: `ha-replica-lease.test.ts` runs two Sentinel services on shared stores over SQLite and on PostgreSQL. Replica A starts a scheduled run, a user turn and a workflow execution, then stops renewing. After the lease lapses, the leader B closes all three out with the reason; a live A's work is left alone; a standby closes out nothing; the same run with B given no lease stays `running`, and removing the close-out from the runner fails the main case on both databases. PostgreSQL also covers a clean stop ending both leases at once.

## Phase 5: leader-only audit push as built

- With a shared database the audit log is shared, so the audit sink (`ZERO_AUDIT_SINK_URL`) and the SIEM push (`ZERO_SIEM_CONFIG`) read it from `zero_ha_audit_events` and send on the leader only. A standby reads and sends nothing.
- The sink keeps its place in `zero_ha_cursors` after every batch, so a new leader continues where the last one stopped. The SIEM push keeps its queue in each replica's own database; the place every sink delivered through goes to `zero_ha_cursors`, and a replica that takes over starts there. A batch sent but not yet recorded when the leader stops is sent again: delivery stays at least once.
- Retention: audit rotation runs inside each append under the audit lock, so any replica may do it. Findings retention already ran on the leader only and stays off with a shared findings record.
- Tests: `ha-audit-sink.test.ts` (shared SQLite audit log and PostgreSQL) hands leadership back and forth and gets every event once; without the gate both replicas send every event. `siem.test.ts` does the same for the SIEM push with two queues.

## Phase 5: shared webhook rate windows as built

- The GitHub and signed webhook receivers keep their sliding window per replica. With a shared database a request must also fit a one-minute window in `zero_ha_counters` (kinds `webhook-source`, per client address, stored hashed, and `webhook-global`, per route), so the limits hold for all replicas together. When the counters cannot be reached the replica's own window still applies.
- Tests: `ha-webhook-rates.test.ts` sends from one client to two replicas: without shared windows each gives a fresh budget, with them the fourth request gets 429 on either replica (in-memory counters and PostgreSQL).

## Phase 5: event fan-out as built

- `HaRuntime` listens on the channel `zero_ha_changes` on one dedicated connection. A notice carries the replica id, a kind (`sentinel`, `findings`, `workflow`, `report`, `conversation`) and an id, never data. A replica drops its own notices and anything that does not parse.
- Sentinel store writes, findings record writes (publish, triage, workflow) and automation or report changes are announced, at most once per item every 200 ms. A receiving replica pulls the findings record at once instead of on its next 2 second sync, then tells its browsers through the team event stream (`/api/team/events`), which now carries `sentinel` and `findings` changes as well; the console refetches those views. A listener that reconnects tells its browsers to read everything again, because notices sent meanwhile are lost.
- Polling stays the fallback: a lost notice costs only latency. Access-token sign-in has no team event stream and keeps polling. One server does none of this.
- Tests: `change-feed.test.ts` (PostgreSQL: delivery to other replicas only, bad payloads dropped, a killed listener reconnects and asks for a full read). `ha-change-fanout.test.ts` runs two replicas on an in-memory hub and on PostgreSQL: a Sentinel write, a findings write and an automation change on A reach B's event stream, and B pulls findings at once; without the feed B hears nothing.

## Phase 5: what is left

- Sentinel runs and queued turns on the job queue. A turn is delivered into the Sentinel's standing Thread, which lives in the process of one replica (phase 6). A replica that took the job from the queue would not have that Thread and would start a fresh one. These move onto the queue with Thread leases and routing in phase 6. Workflow executions have nothing to move: the server no longer executes workflow graphs.
- Scan run status: scan event timelines stay on each replica's volume (phase 4 and 6), so there is nothing shared to announce yet.
- Presence: collaboration rooms are shared, but presence (who has a room open right now) is per replica by design, so it is not announced.

## Phase 7 as built

- Chart: `replicaCount` is accepted again. Above 1 it needs `highAvailability.enabled` and the database Secret, enforced with a template `fail`; with them it overrides `highAvailability.replicas`. This replaces "`replicaCount` stays refused" under "Helm and compose as built". With `highAvailability.enabled` the chart adds pod anti-affinity per node (`highAvailability.antiAffinity`: `soft` by default, `hard` or `none`), a spread over zones next to the one over nodes, and `minReadySeconds` (10) so a rolling update waits until a new pod has stayed ready. `shutdownTimeoutSeconds` passes `--shutdown-timeout` to the server, and the grace period check is now `preStopSeconds` + the drain deadline + 10. The default single-replica manifests change only by comments.
- No migration Job: every replica migrates at start under the advisory lock, and `OrderedReady` starts pods one at a time. Probes, the disruption budget and the `preStop` delay were already in place.
- Session affinity is a note, not a setting: sessions are shared, and Threads move between replicas (phase 6), but a request that reaches the Thread owner directly is cheaper than a forward, so the docs and values show cookie affinity for ingress-nginx.
- CI: `deploy/helm/zero/ci/ha-values.yaml`. `scripts/helm-chart.test.mjs` lints and renders every `ci/*-values.yaml` in the static job that already installs helm, plus cases for `replicaCount`, anti-affinity, the zone spread, `minReadySeconds` and the drain deadline.
- Runbooks: `docs/src/content/docs/high-availability-runbooks.md` (backup, restore, rolling upgrade, drain, database outage, troubleshooting), linked from `high-availability.md`. It names what is not shared yet (Threads, scan timelines, reports, API keys, webhook secrets, collaboration) instead of describing phase 4 to 6 work as done. After a database-only restore it says to delete each replica's `ha-findings-record.db`, because the read copy's cursor can be ahead of the restored sequence.
- Failure test: `scripts/ha-failover.e2e.mjs` (`pnpm test:ha-failover`), skipped without `ZERO_TEST_POSTGRES_URL`. It runs two replicas from source with a throwaway license against a database it creates, kills the leader with SIGKILL and checks the survivor: ready, the old session cookie and a new sign-in work, the SCIM token, team account and audit event written on the killed replica are there, and it takes the scheduler role within 20 seconds. It then restarts the killed replica (it joins as a follower), refuses connections to the database (`/readyz` 503, `/healthz` 200, sign-in 500, recovery without a restart) and starts a replica on a database one schema version newer (refused, the others keep serving). Checked by hand: pointing one replica at another database makes it fail (both replicas lead).
Fixed after phase 7: when a database the server needs cannot be reached, a request answers 503 with `Retry-After: 5` and a fixed message (`code: "service_unavailable"`), never the driver's text. `pnpm test:ha-failover` checks that sign-in and a signed-in request answer 503 without naming the database.

Left in phase 7: a managed database failover, and the decision to drop "preview". The cluster test and the load test ran on kind (see "Cluster and load tests" below).

## Phase 6 as built: Thread leases and takeover

### Design

- **One owner per live Thread.** `zero_ha_threads` holds one row per live Thread: the saved transcript it writes to, the owning replica, the owner's address, an epoch and the lease expiry in database time. The owner renews all its leases in one statement every 5 seconds; a lease lasts 15 seconds. A claim, a renewal and a release each run in one transaction under the store's advisory lock, so two replicas cannot both take a Thread.
- **Takeover.** A replica asked for a Thread it does not hold reads the lease. A live lease of another replica is never contested. A lapsed or released one is taken: the epoch goes up by one, the transcript is copied from the shared store to this replica's disk, and the Thread is resumed under its own id, so the console's links keep working. A turn that was running on the old owner is lost; the transcript keeps its prompt and the Thread shows a notice naming the replica that stopped.
- **Fenced transcripts.** Every save of a Thread's transcript (at turn start, at turn end and on every other save) is also written to `zero_ha_thread_transcripts` with the writer's epoch. The write is refused once another replica took the Thread over, and the old owner then drops its copy without saving. A replica whose renewals fail for a whole lease stops serving its Threads on its own clock, which runs out no later than the lease in the database.
- **Routing: forward, else 421.** The sticky cookie keeps most requests on the owner. A request that lands elsewhere is forwarded to the owner when both replicas set `ZERO_HA_REPLICA_URL`; the receiving replica has already checked sign-in, the control token and route access, and the owner checks sign-in again and accepts the cluster's forwarding secret (a random value in `zero_ha_cluster_secrets`) in place of its own control token. Without an address the answer is 421 with code `thread_owned_elsewhere`, the owner's id and `Retry-After`. A forwarded request is never forwarded again. Owner addresses come from the database, so request headers go only to an address with the same scheme and port as this replica's own and a private IP or a host under the same parent domain. 421 was chosen over a client-side redirect because a browser behind one load balancer cannot pick a replica.
- **Saved transcripts.** Archive changes, snapshots and deletes go to the same table (a delete is a tombstone). A replica copies changed transcripts to its disk, by a sequence cursor, before it lists or searches saved Threads, and brings one transcript up to date before any `saved/<id>` request, so every replica lists, opens and resumes every Thread. A saved Thread live on another replica routes there like a live one.
- **Large transcripts.** `BlobStore` (`packages/engine/src/storage/blob-store.ts`) with `FsBlobStore` for a volume every replica mounts (`ZERO_HA_BLOB_DIR`, an absolute path). Transcripts above 256 KiB go there under a content key; the row keeps the key and the SHA-256, written blob first. Without the setting every transcript stays in the database. A replica that meets a blob without the setting says so.
- **Sentinel Threads** follow the same rule. Restoring a standing Thread takes it over when its owner is gone; when another live replica owns it, the run fails with "owned by replica X" instead of starting a second Thread. The leader runs Sentinel turns, so standing Threads settle on the leader.
- **Shutdown.** On SIGTERM a replica closes its Threads (each saves) and releases the leases, so another replica takes them over on the next request instead of after the lease time.
- **One server** does not change: the gateway's replication hooks are absent, and nothing reads or writes the new tables.

### Where the code lives

- Engine: `storage/shared-threads.ts` (`SharedThreadStore`: claim, renew, release, lease lookups, fenced transcript writes, tombstones, the change cursor, the forwarding secret; written once against `SharedSqlDatabase`, database clock passed in) and `storage/blob-store.ts`.
- Enterprise: migration 12 creates `zero_ha_threads`, `zero_ha_thread_transcripts` and `zero_ha_cluster_secrets`; `SHARED_STORE_LOCK_KEYS.threads` and `POSTGRES_NOW_MS_SQL`.
- CLI: `web/thread-replication.ts` (`ThreadReplicator`: per-Thread write queues, renewal, takeover, eviction, the saved-transcript copy), `web/thread-routing.ts` (`ThreadRouter`: forwarding and 421), the gateway hooks (`ConsoleThreadReplication` in `console-gateway-types.ts`; `adopt`, `evict`, `mirrorSaved`, `forgetSaved` on the gateway), the bridge's `threads` store and `ZERO_HA_BLOB_DIR`, and the server wiring in `commands/dashboard.ts`.
- Tests: `packages/cli/src/ha-threads.test.ts` on the shared store over SQLite and on PostgreSQL (`ZERO_TEST_POSTGRES_URL`): A runs a turn with a fake model and stops renewing, B takes over with the history and continues, A's late write is refused and A drops the Thread; four replicas racing for one lapsed Thread produce one owner; an interrupted turn is reported with its prompt kept; a shutdown hands over at once; archive and delete reach the other replica; a resumed saved Thread routes to its replica. Store tests cover lease rules, fencing and blobs; router tests cover forwarding, the forged secret, 421, no second forward and the sibling-address rule. Removing the fence check fails two tests; removing the lock and the epoch check fails the race test on PostgreSQL.

### Left in phase 6

- Scan run files (`runs/<scanId>/journal.jsonl`, `final.json`) stay on the replica that ran the scan. A Thread taken over keeps its conversation, not a scan it was running; the blob store is the place for them. Reports moved to the shared database (see "Shared reports as built").
- Agents inside a Thread (workers) and pending approvals do not move: like a restart on one server, their records stay readable and they show as stopped.
- Presence is per replica, so after a takeover the new owner's presence list starts empty; room membership is shared.
- The Helm chart sets `ZERO_HA_REPLICA_URL` to `http://<pod IP>:48123` in high-availability mode, and its network policy lets the replicas reach each other on that port (IPv4 pod addresses only; on an IPv6 cluster set it with `extraEnv`). `scripts/ha-failover.e2e.mjs` now runs two full server processes that forward to each other (see "Thread list, Thread notices and two-process tests as built").

## Shared reports as built

- A workspace's reports (engagements: name, scope, the scans they name, status) are one document, as on one server, behind `EngagementDocumentStore` in `packages/engine/src/storage/engagement-store.ts`. One server keeps the file (`engagements/<sha256 of workspace>.json`) with a version field and a lock file; with a shared database the document is a row in `zero_ha_engagements` (migration 14), `PostgresEngagementDocumentStore` in `enterprise/src/ha/postgres-engagements.ts`.
- A write is a compare-and-swap on the version, like collaboration rooms. `EngagementStore` in `web/engagements.ts` re-reads and applies its change again when it loses, up to 8 times, then answers 409. A PATCH that names an older revision of a report still answers 409, as on one server. Limits are unchanged: 200 reports and 8 MiB per workspace.
- Scans a report names are checked and read from the main read copy of the findings record when the replica has one, so a report on one replica can name a scan another replica ran or received.
- The bridge hands out `engagements(workspace)`; the server passes it to the workspace services. Without a shared database nothing changes.
- Tests: `ha-engagements.contract.test.ts` runs one contract on the memory, file and PostgreSQL stores (version rules, two first writers, workspace isolation, the limit, NUL characters) and two `EngagementStore`s on one PostgreSQL that create at once. `ha-phase3-dashboard.test.ts` runs two real replicas: an upload on A, a report made on A that names it, changed on B, rendered on A with the finding, a stale change refused, and creates on both replicas at once all kept. Reading scans from the replica's own database instead of the copy fails it.

## CLI triage and variants on a replica host as built

- On a replica's host (a shared database named, no `--db-path`), `findings triage` and its shortcuts (`accept`, `suppress`, `reopen`) and `variants` used to write the host's own databases, so the change never reached the record. They now read from the read copy and write through `editFinding` (the same path as `verify` and `findings reproduce`): the change runs on a scratch database seeded with the rows it reads (`RECORD_LOADS.findings`: the findings, their families and their scans), inside the record's lock.
- A triage changes the whole family, with its history rows, as in the console. The audit event goes to the shared audit log (`recordSharedAudit`), not the host's file.
- A variant hunt stores the root cause, each variant (severity capped as on one server, the same id on a repeated save) and "fixed pending merge" on the record.
- Without a read copy (no shared database named) the commands behave as before; with a shared database but no copy yet they refuse rather than write a change no replica sees.
- Tests: `ha-finding-edits.test.ts`, on the in-memory record and on PostgreSQL: `findings suppress` on B's host suppresses both members of a family on the record and logs to the shared audit log, without creating B's own database; the variant store on B's host stores a root cause, a variant and the fixed state on the record.

## Thread list, Thread notices and two-process tests as built

- `SharedThreadStore.liveThreads` lists Threads with a live lease and their stored transcript. `ThreadReplicator.remoteSessions` turns those owned by other replicas into list rows (title, message count, folder, working or ready) marked with the owning replica, cached per transcript revision. `GET /api/console/sessions` merges them after this replica's own Threads; if the shared store fails, the list shows the local Threads only.
- The replicator announces a `conversation` change on the change feed when it claims a Thread, after each fenced transcript write, on release and after a takeover. Other replicas pass it to their browsers on the team event stream, so the Thread list refreshes without polling.
- `scripts/ha-failover.e2e.mjs` now also starts two replicas on loopback addresses with `ZERO_HA_REPLICA_URL`: a Thread made on one is read through the other (forwarded, with the owner header), listed on both, and taken over by the survivor within the lease after SIGKILL. A replica without an address answers 421 with `thread_owned_elsewhere`, the owner and `Retry-After`.
- Tests: `ha-threads.test.ts` (each replica lists the other's live Threads with the replica, its own announcements, and the row drops when the lease ends) and `ha-change-fanout.test.ts` (a Thread opened and closed on A reaches B's event stream).

## Shared worker list as built

- The queue panel's worker list was per replica. `SharedWorkerStore` (`packages/engine/src/storage/shared-workers.ts`, migration 15: `zero_ha_workers`) holds each replica's rows: a replica publishes its local workers every 5 seconds (`web/shared-workers.ts`, `WorkerPublisher`), replacing its earlier rows in one transaction, and withdraws them on a clean stop. The list shows rows of replicas that published within 30 seconds, each marked with its replica, so a killed replica's workers drop off on their own.
- Nothing in the current product writes the local `workers` table (`upsertWorker` has no callers), so in practice the list is empty on one server and on several; the sharing keeps it correct once something does.
- Tests: `ha-workers.test.ts` on SQLite and PostgreSQL: rows from two replicas, a republish replaces, a stop withdraws, a stale replica drops.

## PostgreSQL in CI

The job `ha-postgres` in `.github/workflows/main.yml` starts `postgres:16` (pinned by digest) on the runner and runs the enterprise HA tests, every `packages/cli/src/ha-*` test and `pnpm test:ha-failover` with `ZERO_TEST_POSTGRES_URL`. It runs when `scripts/ci-changed.sh` reports `ha` (changes under `enterprise/`, `packages/cli/`, `packages/engine/`, `scripts/ha-*` or the workspace and lock files) and on tags, and `verify` waits for it. Until then these tests ran only where a developer set the variable.

## Cluster and load tests

- `scripts/ha-kind.e2e.sh` (opt-in, not in CI): a kind cluster with three workers, PostgreSQL 16 inside it, the image built from `deploy/docker/Dockerfile` and the chart installed with `ci/ha-values.yaml` (three replicas, hard anti-affinity). A prober pod calls `/readyz` through the Service twice a second throughout. It checks the PodDisruptionBudget (`maxUnavailable` 1, one disruption allowed with all replicas ready), runs a rolling upgrade, drains the node of one replica, checks that a second eviction is refused while that replica is down, uncordons the node and fails if any probe failed. It needs a real license file with the feature `ha`, because the image trusts only real keys.
- `scripts/ha-load.mjs`: autocannon (through npx) against a few paths, printing requests per second, latency and failed answers per path. A port-forward reaches one pod; an ingress spreads the load.
- The cluster test also freezes PostgreSQL from its node (SIGSTOP on every postgres process, because PID 1 ignores it from inside the container) and checks that every replica answers 503 and then recovers without a restart. The in-cluster database serves TLS with the image's self-signed certificate; the URL uses `sslmode=require&uselibpqcompat=true`, because the driver treats a bare `require` as `verify-full`.
- `ZERO_KIND_TEST_LICENSE=1` layers a bundle built with `ZERO_E2E_TEST_LICENSE=1` over the image and signs a license with the checked-in e2e test key (`scripts/ha-kind-test-license.mjs`), so the test runs without a customer license. Release builds refuse that key.
- Run on 2026-12-22 (kind v0.33, node image v1.37.0, three workers, on colima with 6 CPUs and 12 GiB): install, budget, rolling upgrade and node drain with 0 failed probes out of 192; database freeze: all replicas unready within 5 s, ready 3 s after the thaw, no restart. Load through a port-forward to one pod, 30 s per path, 0 failures: `/readyz` 9,634 req/s (p50 1 ms, p99 4 ms) at 20 connections and 13,466 req/s (p99 7 ms) at 50; `/healthz` 8,966 and 11,418 req/s. Both paths answer from memory; database-backed paths behind sign-in were not loaded.

## Limits

These are by design for now, and the user page says so:

- A running scan stays on the replica that runs it. If that replica stops, the scan stops; another replica does not resume it.
- Agents inside a Thread and pending approvals stop on a takeover, as after a restart.
- A Sentinel run stays on the replica that started it; the leader marks it failed when that replica's lease lapses.
- Learning data (suggestions, knowledge, curation) stays on each replica.

Decided on 2026-12-22 (#1426): these stay documented limits, not open work. The ideas, if they are picked up later:

- Sentinel runs and queued turns on the job queue: with Thread takeover in place, a queued turn could move to whichever replica owns the standing Thread.
- Learning store sharing: nothing in the server reads learning yet, so there is no user-visible gap; revisit when a reader arrives.
- Resuming a scan run on another replica: needs the run journal in shared storage (the blob store) and a resume path in the scan loop.

## Open questions

- When to drop "preview": the cluster and load tests have run on kind; a managed database failover is still untested.
