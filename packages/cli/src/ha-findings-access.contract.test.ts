import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe } from "vitest";
import { FileFindingsAccessKeyStore, MemoryFindingsAccessKeyStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { findingsAccessStoreContract, type FindingsAccessHarness } from "./web/__fixtures__/findings-access-store-contract.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

findingsAccessStoreContract("memory", async () => {
  const store = new MemoryFindingsAccessKeyStore("ws");
  return { open: async () => store };
});

findingsAccessStoreContract("file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-findings-keys-"));
  dirs.push(dir);
  return { open: async () => new FileFindingsAccessKeyStore({ workspaceId: "ws", stateDir: dir }) };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres findings access keys (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const harness = async (): Promise<FindingsAccessHarness> => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    return { open: async () => (await openHaSessionStore(env(), { schema }))!.findingsAccess("ws") };
  };
  findingsAccessStoreContract("Postgres", harness, !POSTGRES_URL);
});
