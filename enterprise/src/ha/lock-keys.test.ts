// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Every HA advisory lock key must be distinct, or unrelated writers queue behind one lock.
import { describe, expect, it } from "vitest";
import { LEADER_KEYS } from "./leader.js";
import { MIGRATION_LOCK_KEY } from "./migrate.js";
import { AUDIT_LOCK_KEY } from "./postgres-audit-log.js";
import { FINDINGS_RECORD_LOCK_KEY } from "./postgres-findings-record.js";
import { SHARED_STORE_LOCK_KEYS } from "./postgres-shared-sql.js";

describe("HA advisory lock keys", () => {
  it("are all distinct, so unrelated writers never queue behind one lock", () => {
    const keys = [MIGRATION_LOCK_KEY, ...Object.values(LEADER_KEYS), AUDIT_LOCK_KEY, FINDINGS_RECORD_LOCK_KEY, ...Object.values(SHARED_STORE_LOCK_KEYS)];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
