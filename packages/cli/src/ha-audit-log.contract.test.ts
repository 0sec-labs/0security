import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe } from "vitest";
import { SqliteAuditLogStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { auditLogStoreContract, type AuditLogHarness } from "./web/__fixtures__/audit-log-store-contract.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

auditLogStoreContract("SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-audit-store-"));
  dirs.push(dir);
  const path = join(dir, "0.db");
  return { open: async () => new SqliteAuditLogStore({ dbPath: path }) };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres audit log (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const harness = async (): Promise<AuditLogHarness> => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    return { open: async () => (await openHaSessionStore(env(), { schema }))!.audit };
  };
  auditLogStoreContract("Postgres", harness, !POSTGRES_URL);
});
