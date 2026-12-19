# High availability for server mode

Tracking issue: #1426 (split from #476, R61). Status: design, with phases 1–2 built, phase 3 built except the wiring of the findings keys, collaboration and webhook secret stores, phase 4 in progress (the shared findings record), phase 5 in part (leader-only Sentinel polling, shared webhook delivery dedupe), and the coordination steps shipped as a preview. The steps that followed phase 1 are listed under "Delivery steps after phase 1". The user page is [Replicas and a shared database](/high-availability/).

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
- **What is shared:** the Findings view (families, scans, scan findings, family detail), triage, workflow, triage history and the findings read API. **Refused with a shared database:** findings-server upload, delete and retention, and impact assessment edits, each with a 409 that names the reason. Other finding edits write the replica's own database and reach the record through its outbox, or fail on the copy. Learning stays local: its writes run inside the workflow store's transactions, which move in phase 3.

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
| 3 | Team users, SCIM, API keys, collaboration and webhook secrets to stores. Audit log with the single-writer chain. Sentinel and workflow stores. | All account and audit data in Postgres | 3 to 4 weeks (accounts, SCIM, audit, Sentinel and workflow stores wired; findings keys, collaboration and webhook secret stores shipped on the bridge) |
| 4 | Findings database: the drizzle repositories and the 42 direct SQLite users become async stores | Findings in Postgres | 4 to 6 weeks (shared findings record built: scans, findings, verdicts, triage and history; uploads, deletes, retention, finding edits, case graph and learning still open) |
| 5 | Leader election, job queue with `SKIP LOCKED`, LISTEN and NOTIFY fan-out, dedupe tables | Schedulers and pollers run once; live updates cross replicas | 2 to 3 weeks (election, queue and webhook delivery dedupe built; runs on the queue, fan-out, rate tables and the engine lease open) |
| 6 | Thread leases and routing, transcripts and run files in shared storage | A replica can fail mid-session and the Thread resumes | 4 to 6 weeks (Thread leases, takeover, fenced transcripts in Postgres, a filesystem blob store, forwarding and Sentinel Threads built; scan run files, live event streams across replicas and the agents inside a Thread still open) |
| 7 | Helm chart replicas and disruption budget, runbooks (backup, restore, rolling upgrade), failure and load tests | Supported HA release | 2 to 3 weeks |

Total: about 5 to 7 engineer-months. Phases 2 and 5 first give the best return: a team can then survive a replica restart without everyone signing in again.

Do not claim HA in the docs before the storage phases are done. Until then, `server-mode.md` keeps saying one replica, and the shared database page says preview.

## Risks

- Sync to async touches 42 files. Mitigation: one subsystem per pull request, contract tests first.
- SQLite and Postgres differ: types, `LIKE` case rules, transaction isolation, integer size. The contract suite and a Postgres run in CI catch them. The CI runner needs a Postgres service. Until then the Postgres tests run only where `ZERO_TEST_POSTGRES_URL` is set.
- The release binary is built with Bun. The `pg` driver is pure JavaScript and should work, but phase 1 did not test it inside the compiled binary. Test this before phase 2 ships.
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

The remaining work shipped as small steps in this order: durable job queue, leader election, health and readiness, graceful drain, Helm and compose wiring, docs. They are numbered 2 to 7 in issue #476 and are separate from the storage phases in the table above. The storage phases (accounts, audit, findings, Threads) are not done, so a second replica still cannot share findings.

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

### Docs as built

The page `high-availability.md` says what the replicas share (scheduler role, job queue, readiness, sign-in, accounts, audit, Sentinels, workflows and the findings record) and what stays on each replica (scan timelines, reports, Threads, API keys, collaboration). It covers setup, rolling upgrades, drain, backup, database outage and troubleshooting. `server-mode.md` keeps its single-node claims and links to the preview.

### Shared findings record as built (phase 4, first part)

- Engine: `storage/findings-record.ts` holds the `FindingsRecordStore` interface, the rules both stores apply (`FINDINGS_RECORD_KIT`: keep the record's decision on publish, inherit it for a new row, triage and workflow patches) and an in-memory store. `repositories/record-repository.ts` adds the outbox and the read copy's guard. Neither runs in single-node mode: a database gets the outbox only when a replica with a shared database publishes it.
- Enterprise: migration 8 creates `zero_ha_findings_record` and its sequence. `PostgresFindingsRecordStore` in `enterprise/src/ha/postgres-findings-record.ts`. Rows are JSON text, not JSONB, because captured responses can hold NUL characters.
- Bridge and server: `openHaFindingsRecord` in `ha-bridge.ts`. Server mode publishes and pulls at start (a failure stops the start) and every 2 seconds. `web/findings-record-sync.ts` does both; `web/findings-service.ts` points the Findings view at the read copy. Triage and workflow routes write to the record. Upload, delete and retention answer 409 with a shared database; so do impact assessment edits.
- Tests: `ha-findings-record.test.ts` runs the store contract and two replicas (scan on A, list, open and triage on B over HTTP, A's rescan keeps the decision; concurrent triage from both; refused writes) on the in-memory store and on PostgreSQL when `ZERO_TEST_POSTGRES_URL` is set. Removing the advisory lock or the decision-keeping merge fails them.

Left in phase 4:

- Findings-server upload, delete and retention on the record. Upload needs the "already known in this repository" check to run there; delete needs a tombstone so a later publish does not bring rows back.
- Finding edits that act on the owning database (impact assessment, source verification and remediation results, reproduction): today they write the replica's own database, which publishes them, or are refused on the copy.
- Scan events, work items, artifacts and the case graph. The dashboard's case and queue panels still read the replica's own database.
- Local deletes (`db reset`, scan delete) do not remove rows from the record.
- Learning reads and curation. A finished run's learning events are written with the run (phase 3); nothing in the server reads them yet.
- The findings API reads the record, which also holds run-database findings; on one node it reads only the main database.

## Phase 3: Sentinel and workflow stores as built

- The store logic stays in the open engine and is written once per store against a small async SQL surface, `SharedSqlDatabase` in `packages/engine/src/storage/shared-sql.ts` (`all`, `run`, `transaction`, portable SQL with `?` placeholders). `SharedSentinelStore` (`shared-sentinels.ts`), `SharedSecurityWorkflowStore` and `SharedWorkflowTriggerStore` (`shared-workflows.ts`) give the same answers as the SQLite classes, async. The pure parts (trigger validation, edits, claims, releases, the circuit breaker, execution updates) moved out of the SQLite classes into functions both use, so the two cannot drift there.
- `enterprise/src/ha/postgres-shared-sql.ts` runs that SQL on the pool. Every transaction takes `pg_advisory_xact_lock` with one fixed key per store, so writes from all replicas run one at a time, like `BEGIN IMMEDIATE` on one machine. Trigger claims, turn reservations by idempotency key, file revisions and workflow revisions are compare-and-set inside that lock. Reads take no lock.
- Migration 9 creates the `zero_ha_sentinels`, `zero_ha_sentinel_activations`, `zero_ha_sentinel_files`, `zero_ha_sentinel_file_revisions`, `zero_ha_sentinel_triggers`, `zero_ha_agent_turns`, `zero_ha_workflow_*`, `zero_ha_learning_events`, `zero_ha_learning_work` and `zero_ha_webhook_deliveries` tables. Timestamps stay ISO text; sorted and compared text columns use the C collation so order matches SQLite.
- `SentinelDataStore` and `WorkflowDefinitionStore` (`sentinel-data-store.ts`) are the shapes the server codes against: every method answers at once (SQLite) or with a promise (shared). The Sentinel runner, turn delivery, Bitbucket runs, the Sentinel and workflow routes and workflow authoring await every call. Turn delivery handles Thread events one at a time through a generator driver, so on SQLite everything still runs synchronously and in the same order as before.
- Server mode with `ZERO_HA_DATABASE_URL` passes the shared stores from `openHaSessionStore` into the workspace services. Without it nothing changes: the SQLite stores open from the database path.
- With a shared store the runner skips the pid check that marks another process's running activations and turns as failed: another replica's pid means nothing here. A database lease (phase 5) replaces it. Until then a run left behind by a replica that died stays "running" until someone stops it.
- A finished workflow run's learning events and work items are written to `zero_ha_learning_events` and `zero_ha_learning_work` in the run's own transaction, as on one machine. Not moved: reading and curating learning (`LearningStore`: candidates, knowledge, the work queue), which nothing in the server reads yet; workflow executions' pid-based interruption (skipped on the shared store), and `WebWorkflowService.getExecution` and `listExecutions` for the engine port, which stay synchronous and answer empty on the shared store; the HTTP execution routes read the shared store. A Thread bound to an automation is not checked against the shared store when it is created; the editor reports a missing automation on its first read. Sentinel Threads stay on the replica that made them (phase 6).
- Tests: `packages/cli/src/web/__fixtures__/sentinel-store-contract.ts` runs on two handles at once against the SQLite classes, the shared stores over SQLite and PostgreSQL (`ha-sentinels.contract.test.ts`): concurrent trigger claims, turn reservations, file revisions and workflow saves each have one winner. Without the advisory lock four of them fail on PostgreSQL. `ha-sentinels-replicas.test.ts` runs two Sentinel services: what one makes the other serves, a due trigger ticked on both starts one run, and only the leader polls.

## Phase 5: webhook delivery dedupe as built

- `WebhookDeliveryStore` (`packages/engine/src/storage/webhook-delivery-store.ts`) claims a key once for a window: one `INSERT ... ON CONFLICT DO UPDATE ... WHERE expires_at <= now` that changes a row only for a new or expired key. Keys are stored as SHA-256 hashes; expired rows are pruned every 200 claims.
- The GitHub and signed webhook receivers keep their in-memory dedupe and, in server mode with a shared database, also claim the key in `zero_ha_webhook_deliveries`. GitHub keys stay on the signed bytes; signed triggers key on trigger and delivery. A delivery that reaches two replicas, or reaches one again, starts work once. When the shared table cannot be reached the receiver answers 503 so the sender retries, rather than risk a second run.
- Tests: `ha-webhook-deliveries.test.ts` sends one GitHub and one signed delivery to two replicas at once: without shared claims both start it, with them one does (shared stores over SQLite, and PostgreSQL with each replica on its own handle). An unreachable store answers 503.
- Still open in phase 5: Sentinel runs, workflow executions and queued turns on the job queue, LISTEN and NOTIFY fan-out, shared rate windows for the webhook routes, the database lease that replaces the local engine record, and gating the audit sink and retention on the leader.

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

- Scan run files (`runs/<scanId>/journal.jsonl`, `final.json`), reports and engagement folders stay on the replica that ran the scan. A Thread taken over keeps its conversation, not a scan it was running; the blob store is the place for them.
- Live event streams across replicas: a console watching a Thread through a forward gets the owner's events; there is no LISTEN and NOTIFY fan-out yet (phase 5).
- Agents inside a Thread (workers) and pending approvals do not move: like a restart on one server, their records stay readable and they show as stopped.
- The Thread list (`GET /api/console/sessions`) shows only the Threads live on this replica; the others appear in the saved list.
- Collaboration state is still per replica, so the first writer after a takeover registers as the Thread's writer.
- The Helm chart does not set `ZERO_HA_REPLICA_URL` from the pod address yet (phase 7). No test runs two full server processes; the server wiring is covered by type checks and the gateway, replicator and router tests.
