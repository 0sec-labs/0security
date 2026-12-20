import { describe, expect, it } from "vitest";
import { LEADER_KEYS } from "./leader.js";
import { MIGRATION_LOCK_KEY } from "./migrate.js";
import { AUDIT_LOCK_KEY } from "./postgres-audit-log.js";
import { FINDINGS_RECORD_LOCK_KEY } from "./postgres-findings-record.js";
import { SHARED_STORE_LOCK_KEYS } from "./postgres-shared-sql.js";

describe("HA advisory lock keys", () => {
  it("keeps all advisory lock keys distinct", () => {
    const keys = [
      MIGRATION_LOCK_KEY,
      LEADER_KEYS.scheduler,
      AUDIT_LOCK_KEY,
      ...Object.values(SHARED_STORE_LOCK_KEYS),
      FINDINGS_RECORD_LOCK_KEY,
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
