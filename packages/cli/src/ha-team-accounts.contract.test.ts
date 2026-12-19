// Team accounts and SCIM: SQLite always, PostgreSQL when ZERO_TEST_POSTGRES_URL names a server.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe } from "vitest";
import { SqliteScimStore, SqliteTeamUserStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { teamAccountStoreContract, type TeamAccountHarness } from "./web/__fixtures__/team-account-store-contract.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

teamAccountStoreContract("SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-team-accounts-"));
  dirs.push(dir);
  const path = join(dir, "0.db");
  return {
    open: async () => {
      const users = new SqliteTeamUserStore(path);
      const scim = new SqliteScimStore(path);
      return { users, scim, done: async () => { await users.close(); await scim.close(); } };
    },
  };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres team accounts (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });

  const harness = async (): Promise<TeamAccountHarness> => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    return {
      open: async () => {
        const handle = (await openHaSessionStore(env(), { schema }))!;
        return {
          users: handle.teamUsers,
          scim: handle.scim,
          done: async () => { await handle.store.close(); },
        };
      },
    };
  };
  teamAccountStoreContract("Postgres", harness, !POSTGRES_URL);
});
