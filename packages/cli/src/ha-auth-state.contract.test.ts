// Sign-in state and counter stores: memory always, PostgreSQL when ZERO_TEST_POSTGRES_URL names a server.
import { randomBytes } from "node:crypto";
import { afterAll, describe } from "vitest";
import { MemoryAuthStateStore, MemoryCounterStore } from "@0/engine/storage";
import { dropTestSchema, openHaSessionStore } from "./ha-bridge.js";
import { applyTestLicense } from "./web/__fixtures__/test-license.js";
import { authStateContract, counterContract } from "./web/__fixtures__/auth-state-contract.js";

authStateContract("memory", async () => { const s = new MemoryAuthStateStore(); return { a: s, b: s, done: async () => undefined }; });
counterContract("memory", async () => { const s = new MemoryCounterStore(); return { a: s, b: s, done: async () => undefined }; });

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!POSTGRES_URL)("Postgres sign-in state and counters (needs ZERO_TEST_POSTGRES_URL)", () => {
  const schemas: string[] = [];
  const restores: Array<() => void> = [];
  const env = () => ({ ...process.env, ZERO_HA_DATABASE_URL: POSTGRES_URL! });
  afterAll(async () => {
    for (const schema of schemas.splice(0)) await dropTestSchema(env(), schema);
    for (const restore of restores.splice(0)) restore();
  });
  const open = async () => {
    restores.push(applyTestLicense(["ha"]));
    const schema = `t_${randomBytes(6).toString("hex")}`;
    schemas.push(schema);
    // Two handles with separate pools on one schema, like two replicas.
    const a = (await openHaSessionStore(env(), { schema }))!;
    const b = (await openHaSessionStore(env(), { schema }))!;
    return { a, b, done: async () => { await a.store.close(); await b.store.close(); } };
  };
  authStateContract("Postgres", async () => { const h = await open(); return { a: h.a.state, b: h.b.state, done: h.done }; });
  counterContract("Postgres", async () => { const h = await open(); return { a: h.a.counters, b: h.b.counters, done: h.done }; });
});
