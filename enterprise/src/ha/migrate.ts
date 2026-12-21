// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Versioned schema migrations for the shared database. Every replica may run this at start. A session
// advisory lock lets one apply the pending migrations while the others wait, and each migration runs in
// its own transaction. A database that is newer than this build is refused, so an old replica cannot
// run against a schema it does not know.
import type { Pool } from "pg";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** The one advisory-lock key for migrations. It is arbitrary but fixed, so every replica contends on it. */
export const MIGRATION_LOCK_KEY = 7_204_061_001;

export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "server sessions",
    sql: `CREATE TABLE zero_ha_sessions (
      key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );
    CREATE INDEX zero_ha_sessions_user ON zero_ha_sessions(user_id);
    CREATE INDEX zero_ha_sessions_expires ON zero_ha_sessions(expires_at);`,
  },
  {
    version: 2,
    name: "durable job queue",
    sql: `CREATE TABLE zero_ha_jobs (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      dedupe_key TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'dead')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      run_after TIMESTAMPTZ NOT NULL DEFAULT now(),
      owner TEXT,
      lease_expires_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at TIMESTAMPTZ
    );
    CREATE INDEX zero_ha_jobs_ready ON zero_ha_jobs (run_after, id) WHERE status = 'queued';
    CREATE INDEX zero_ha_jobs_leases ON zero_ha_jobs (lease_expires_at) WHERE status = 'running';
    CREATE INDEX zero_ha_jobs_finished ON zero_ha_jobs (finished_at) WHERE finished_at IS NOT NULL;
    CREATE UNIQUE INDEX zero_ha_jobs_open_dedupe ON zero_ha_jobs (kind, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');`,
  },
  {
    version: 3,
    name: "session groups and access sessions",
    sql: `ALTER TABLE zero_ha_sessions ADD COLUMN IF NOT EXISTS groups TEXT;
    CREATE TABLE IF NOT EXISTS zero_ha_access_sessions (
      key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      groups TEXT
    );
    CREATE INDEX IF NOT EXISTS zero_ha_access_sessions_expires ON zero_ha_access_sessions(expires_at);`,
  },
  {
    version: 4,
    name: "sign-in state and counters",
    sql: `CREATE TABLE IF NOT EXISTS zero_ha_auth_state (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      value JSONB NOT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      PRIMARY KEY (kind, key)
    );
    CREATE INDEX IF NOT EXISTS zero_ha_auth_state_expires ON zero_ha_auth_state(kind, expires_at);
    CREATE TABLE IF NOT EXISTS zero_ha_counters (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      count INTEGER NOT NULL,
      window_end BIGINT NOT NULL,
      locked_until BIGINT NOT NULL,
      touched BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, key)
    );`,
  },
  {
    version: 5,
    name: "team users and scim",
    sql: `CREATE TABLE IF NOT EXISTS zero_ha_team_users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      role_source TEXT NOT NULL DEFAULT 'admin',
      scope_json TEXT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      deleted BOOLEAN NOT NULL DEFAULT FALSE,
      user_name TEXT,
      external_id TEXT,
      email TEXT,
      password_hash TEXT,
      oidc_sub TEXT UNIQUE,
      oidc_issuer TEXT,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS zero_ha_team_users_created ON zero_ha_team_users(created_at, id);
    CREATE TABLE IF NOT EXISTS zero_ha_scim_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT
    );
    CREATE TABLE IF NOT EXISTS zero_ha_scim_groups (
      id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL UNIQUE,
      external_id TEXT,
      members_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`,
  },
  {
    version: 6,
    name: "audit log and hash chain",
    // Ids are assigned by the one writer that holds the audit advisory lock, so there is no sequence to leave a gap.
    // Rows are never updated; only rotation deletes them, and it records a checkpoint first.
    sql: `CREATE TABLE IF NOT EXISTS zero_ha_audit_events (
      id BIGINT PRIMARY KEY,
      ts TEXT COLLATE "C" NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      subject TEXT NOT NULL,
      outcome TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      prev_hash TEXT,
      hash TEXT
    );
    CREATE INDEX IF NOT EXISTS zero_ha_audit_events_ts ON zero_ha_audit_events(ts);
    CREATE TABLE IF NOT EXISTS zero_ha_audit_checkpoints (
      id BIGINT PRIMARY KEY,
      through_id BIGINT NOT NULL UNIQUE,
      through_hash TEXT NOT NULL,
      dropped BIGINT NOT NULL,
      ts TEXT COLLATE "C" NOT NULL,
      prev_checkpoint_hash TEXT NOT NULL,
      hash TEXT NOT NULL
    );
    CREATE OR REPLACE FUNCTION zero_ha_audit_append_only() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'audit log is append-only'; END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER zero_ha_audit_events_no_update BEFORE UPDATE ON zero_ha_audit_events FOR EACH ROW EXECUTE FUNCTION zero_ha_audit_append_only();
    CREATE TRIGGER zero_ha_audit_checkpoints_no_update BEFORE UPDATE ON zero_ha_audit_checkpoints FOR EACH ROW EXECUTE FUNCTION zero_ha_audit_append_only();`,
  },
  {
    version: 7,
    name: "findings keys, collaboration and webhook secrets",
    sql: `CREATE TABLE IF NOT EXISTS zero_ha_findings_access_tokens (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      name TEXT NOT NULL,
      scopes JSONB NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      token_hash TEXT NOT NULL UNIQUE
    );
    CREATE INDEX IF NOT EXISTS zero_ha_findings_access_workspace ON zero_ha_findings_access_tokens(workspace_id, created_at, id);
    CREATE TABLE IF NOT EXISTS zero_ha_collaboration (
      workspace_id TEXT PRIMARY KEY,
      rooms JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS zero_ha_webhook_secrets (
      name TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`,
  },
  {
    version: 8,
    name: "shared findings record",
    sql: `CREATE SEQUENCE IF NOT EXISTS zero_ha_findings_record_seq;
    CREATE TABLE IF NOT EXISTS zero_ha_findings_record (
      kind TEXT NOT NULL CHECK (kind IN ('scan', 'finding', 'verdict', 'history')),
      id TEXT NOT NULL,
      fingerprint TEXT,
      row TEXT NOT NULL,
      seq BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (kind, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS zero_ha_findings_record_by_seq ON zero_ha_findings_record(seq);
    CREATE INDEX IF NOT EXISTS zero_ha_findings_record_family ON zero_ha_findings_record(fingerprint) WHERE kind = 'finding';`,
  },
  {
    version: 9,
    name: "sentinels, workflows, learning events and webhook deliveries",
    // Timestamps are ISO text, compared as text like on one server, so text columns that are sorted or compared use the C collation.
    sql: `CREATE TABLE zero_ha_sentinels (id TEXT COLLATE "C" PRIMARY KEY, version INTEGER NOT NULL, status TEXT NOT NULL, owner TEXT NOT NULL, sentinel_json TEXT NOT NULL, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL);
    CREATE INDEX zero_ha_sentinels_status ON zero_ha_sentinels(status, updated_at);
    CREATE TABLE zero_ha_sentinel_activations (id TEXT COLLATE "C" PRIMARY KEY, sentinel_id TEXT NOT NULL, status TEXT NOT NULL, mission_id TEXT, automation_id TEXT, activation_json TEXT NOT NULL, started_at TEXT COLLATE "C" NOT NULL, finished_at TEXT COLLATE "C");
    CREATE INDEX zero_ha_sentinel_activations_sentinel ON zero_ha_sentinel_activations(sentinel_id, started_at);
    CREATE TABLE zero_ha_sentinel_files (sentinel_id TEXT NOT NULL, path TEXT COLLATE "C" NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, author_kind TEXT NOT NULL, author TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (sentinel_id, path));
    CREATE TABLE zero_ha_sentinel_file_revisions (sentinel_id TEXT NOT NULL, path TEXT COLLATE "C" NOT NULL, revision INTEGER NOT NULL, content TEXT NOT NULL, digest TEXT NOT NULL, author_kind TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (sentinel_id, path, revision));
    CREATE TABLE zero_ha_sentinel_triggers (id TEXT COLLATE "C" PRIMARY KEY, sentinel_id TEXT NOT NULL, automation_id TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL, next_fire_at TEXT COLLATE "C", active_claim TEXT, trigger_json TEXT NOT NULL);
    CREATE INDEX zero_ha_sentinel_triggers_due ON zero_ha_sentinel_triggers(enabled, next_fire_at);
    CREATE INDEX zero_ha_sentinel_triggers_sentinel ON zero_ha_sentinel_triggers(sentinel_id);
    CREATE TABLE zero_ha_agent_turns (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, session_id TEXT, seq INTEGER, origin TEXT NOT NULL, origin_json TEXT NOT NULL, trigger_id TEXT, status TEXT NOT NULL, idempotency_key TEXT, cost_usd DOUBLE PRECISION, error TEXT, note TEXT, skipped_reason TEXT, owner_pid INTEGER, queued_at TEXT COLLATE "C", started_at TEXT COLLATE "C", finished_at TEXT COLLATE "C", legacy_activation_id TEXT);
    CREATE INDEX zero_ha_agent_turns_agent ON zero_ha_agent_turns(agent_id, started_at);
    CREATE INDEX zero_ha_agent_turns_legacy ON zero_ha_agent_turns(legacy_activation_id);
    CREATE UNIQUE INDEX zero_ha_agent_turns_key ON zero_ha_agent_turns(agent_id, idempotency_key);
    CREATE TABLE zero_ha_workflow_definitions (id TEXT COLLATE "C" PRIMARY KEY, revision INTEGER NOT NULL, definition_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT COLLATE "C" NOT NULL);
    CREATE TABLE zero_ha_workflow_definition_versions (workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, definition_json TEXT NOT NULL, parent_revision INTEGER, restored_from_revision INTEGER, digest TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (workflow_id, revision));
    CREATE TABLE zero_ha_workflow_executions (id TEXT COLLATE "C" PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_revision INTEGER NOT NULL, session_id TEXT NOT NULL, status TEXT NOT NULL, execution_json TEXT NOT NULL, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX zero_ha_workflow_executions_workflow ON zero_ha_workflow_executions(workflow_id, created_at);
    CREATE INDEX zero_ha_workflow_executions_session ON zero_ha_workflow_executions(session_id, created_at);
    CREATE TABLE zero_ha_workflow_execution_results (execution_id TEXT PRIMARY KEY, result_json TEXT NOT NULL);
    CREATE TABLE zero_ha_workflow_triggers (id TEXT COLLATE "C" PRIMARY KEY, workflow_id TEXT NOT NULL, enabled INTEGER NOT NULL, next_fire_at TEXT COLLATE "C" NOT NULL, active_claim TEXT, trigger_json TEXT NOT NULL);
    CREATE INDEX zero_ha_workflow_triggers_due ON zero_ha_workflow_triggers(enabled, next_fire_at);
    CREATE TABLE zero_ha_learning_events (id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT COLLATE "C" NOT NULL);
    CREATE INDEX zero_ha_learning_events_project ON zero_ha_learning_events(project_id, updated_at);
    CREATE TABLE zero_ha_learning_work (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, available_at BIGINT NOT NULL, lease_until BIGINT, claim_token TEXT, owner TEXT, UNIQUE (event_id, kind));
    CREATE INDEX zero_ha_learning_work_ready ON zero_ha_learning_work(status, available_at, lease_until);
    CREATE TABLE zero_ha_webhook_deliveries (key TEXT PRIMARY KEY, claimed_at BIGINT NOT NULL, expires_at BIGINT NOT NULL);
    CREATE INDEX zero_ha_webhook_deliveries_expires ON zero_ha_webhook_deliveries(expires_at);`,
  },
  {
    version: 10,
    name: "findings record: tombstones, origins, references and case graph kinds",
    // A deleted row stays as a tombstone (deleted, its row reduced to the id) so a replica that still holds it cannot
    // publish it again; `blocks` names the local database it came from. `origin` names the local database that
    // published a row last. `refs` holds `field=value` pairs a change through the record selects rows by.
    sql: `ALTER TABLE zero_ha_findings_record DROP CONSTRAINT IF EXISTS zero_ha_findings_record_kind_check;
    ALTER TABLE zero_ha_findings_record ADD CONSTRAINT zero_ha_findings_record_kind_check
      CHECK (kind IN ('scan', 'case', 'finding', 'verdict', 'history', 'event', 'work_item', 'artifact'));
    ALTER TABLE zero_ha_findings_record
      ADD COLUMN IF NOT EXISTS origin TEXT,
      ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS blocks TEXT,
      ADD COLUMN IF NOT EXISTS refs TEXT[] NOT NULL DEFAULT '{}';
    -- JSON text may hold escaped NUL characters, which ->> refuses; the references never need them.
    UPDATE zero_ha_findings_record r SET refs = array_remove(ARRAY[
      'scanId=' || NULLIF(j.v->>'scanId', ''), 'findingId=' || NULLIF(j.v->>'findingId', ''),
      'fingerprint=' || NULLIF(j.v->>'fingerprint', ''), 'findingFingerprint=' || NULLIF(j.v->>'findingFingerprint', ''),
      'caseId=' || NULLIF(j.v->>'caseId', ''), 'repo=' || NULLIF(j.v->>'repo', ''),
      'target=' || NULLIF(j.v->>'target', ''), 'mode=' || NULLIF(j.v->>'mode', '')], NULL)
      FROM (SELECT kind, id, replace(row, '\\u0000', '\\u0001')::json AS v FROM zero_ha_findings_record) j
     WHERE j.kind = r.kind AND j.id = r.id;
    CREATE INDEX IF NOT EXISTS zero_ha_findings_record_refs ON zero_ha_findings_record USING GIN (refs);
    CREATE INDEX IF NOT EXISTS zero_ha_findings_record_origin ON zero_ha_findings_record(origin) WHERE NOT deleted;
    DROP INDEX IF EXISTS zero_ha_findings_record_family;
    CREATE INDEX IF NOT EXISTS zero_ha_findings_record_family ON zero_ha_findings_record(fingerprint) WHERE kind = 'finding' AND NOT deleted;`,
  },
  {
    version: 11,
    name: "replica leases, turn owners and shared cursors",
    // A replica renews its lease row; work it owns names it, so another replica closes the work out once the lease lapses.
    // Cursors hold the audit sink's place, so a new leader continues where the last one stopped.
    sql: `CREATE TABLE zero_ha_replica_leases (
      replica_id TEXT PRIMARY KEY,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      renewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX zero_ha_replica_leases_expires ON zero_ha_replica_leases(expires_at);
    ALTER TABLE zero_ha_agent_turns ADD COLUMN owner_replica TEXT;
    CREATE INDEX zero_ha_agent_turns_open_owner ON zero_ha_agent_turns(owner_replica) WHERE status IN ('queued', 'running');
    CREATE TABLE zero_ha_cursors (
      name TEXT PRIMARY KEY,
      value BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`,
  },
  {
    version: 12,
    name: "thread leases and transcripts",
    // Lease and update times are milliseconds of database time. Transcripts are JSON text, not JSONB, as in the findings record.
    sql: `CREATE TABLE zero_ha_threads (thread_id TEXT PRIMARY KEY, saved_id TEXT NOT NULL, owner TEXT, owner_url TEXT, epoch INTEGER NOT NULL, lease_expires_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
    CREATE INDEX zero_ha_threads_owner ON zero_ha_threads(owner);
    CREATE INDEX zero_ha_threads_saved ON zero_ha_threads(saved_id);
    CREATE TABLE zero_ha_thread_transcripts (saved_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, seq BIGINT NOT NULL, body TEXT, blob_key TEXT, size BIGINT NOT NULL, digest TEXT NOT NULL, turn_in_flight INTEGER NOT NULL, writer TEXT, deleted INTEGER NOT NULL, updated_at BIGINT NOT NULL);
    CREATE UNIQUE INDEX zero_ha_thread_transcripts_seq ON zero_ha_thread_transcripts(seq);
    CREATE TABLE zero_ha_cluster_secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL, created_at BIGINT NOT NULL);`,
  },
  {
    version: 13,
    name: "collaboration compare-and-swap version",
    // The room document was replaced whole. A version turns that replace into a compare-and-swap, so a write on one
    // replica cannot drop a member another replica added between its read and its write.
    sql: `ALTER TABLE zero_ha_collaboration ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 0;`,
  },
  {
    version: 14,
    name: "shared reports",
    // One report list per workspace, replaced whole by a compare-and-swap on the version. JSON text, not JSONB, as in
    // the findings record: notes may hold characters JSONB refuses.
    sql: `CREATE TABLE zero_ha_engagements (
      workspace TEXT PRIMARY KEY,
      engagements TEXT NOT NULL,
      version BIGINT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );`,
  },
  {
    version: 15,
    name: "shared worker list",
    // Each replica replaces its own rows every few seconds; a replica that stops publishing drops out of the list.
    // Publish times are milliseconds of database time; heartbeats stay ISO text, sorted with the C collation.
    sql: `CREATE TABLE zero_ha_workers (
      replica TEXT NOT NULL,
      id TEXT NOT NULL,
      row TEXT NOT NULL,
      heartbeat_at TEXT COLLATE "C" NOT NULL,
      published_at BIGINT NOT NULL,
      PRIMARY KEY (replica, id)
    );
    CREATE INDEX zero_ha_workers_heartbeat ON zero_ha_workers(heartbeat_at);`,
  },
];

/** Apply pending migrations. Returns the versions applied by this call. */
export async function runMigrations(pool: Pool, migrations: readonly Migration[] = MIGRATIONS): Promise<number[]> {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  sorted.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new MigrationError("Migration versions must run 1, 2, 3 with no gaps.");
  });
  const client = await pool.connect();
  const applied: number[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    try {
      await client.query("CREATE TABLE IF NOT EXISTS zero_schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      const done = await client.query("SELECT COALESCE(MAX(version), 0) AS v FROM zero_schema_migrations");
      const current = Number(done.rows[0].v);
      const newest = sorted.at(-1)?.version ?? 0;
      if (current > newest) throw new MigrationError(`The database is at schema version ${current}, newer than this build (${newest}). Upgrade this replica first.`);
      for (const migration of sorted) {
        if (migration.version <= current) continue;
        await client.query("BEGIN");
        try {
          await client.query(migration.sql);
          await client.query("INSERT INTO zero_schema_migrations (version, name) VALUES ($1, $2)", [migration.version, migration.name]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
        applied.push(migration.version);
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
  return applied;
}
