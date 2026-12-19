import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, describe } from "vitest";
import { FileCollaborationRoomStore, MemoryCollaborationRoomStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { collaborationStoreContract, type CollaborationHarness } from "./web/__fixtures__/collaboration-store-contract.js";

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

collaborationStoreContract("memory", async () => {
  const store = new MemoryCollaborationRoomStore("ws");
  return { open: async () => store };
});

collaborationStoreContract("file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-collab-"));
  dirs.push(dir);
  return { open: async () => new FileCollaborationRoomStore({ workspaceId: "ws", stateDir: dir }) };
});

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres collaboration (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const harness = async (): Promise<CollaborationHarness> => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    return { open: async () => (await openHaSessionStore(env(), { schema }))!.collaboration("ws") };
  };
  collaborationStoreContract("Postgres", harness, !POSTGRES_URL);
});
