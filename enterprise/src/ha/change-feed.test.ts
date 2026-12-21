// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { PostgresChangeFeed, type HaChangeNotice } from "./change-feed.js";
import { HA_DATABASE_URL_ENV, parseHaDatabaseConfig } from "./config.js";
import { createHaPool } from "./postgres.js";

// A deadline, not a delay: under a full parallel run a LISTEN connection can take seconds to come up.
const until = async (check: () => boolean, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  return check();
};

describe("PostgresChangeFeed", () => {
  it("refuses a channel name that is not a plain identifier", () => {
    expect(() => new PostgresChangeFeed({} as Pool, { replicaId: "r", channel: "x; DROP TABLE y" })).toThrow(/channel/);
  });
});

const URL_UNDER_TEST = process.env.ZERO_TEST_POSTGRES_URL;

describe.skipIf(!URL_UNDER_TEST)("PostgresChangeFeed on PostgreSQL (needs ZERO_TEST_POSTGRES_URL)", () => {
  const config = URL_UNDER_TEST ? parseHaDatabaseConfig({ [HA_DATABASE_URL_ENV]: URL_UNDER_TEST })! : (null as never);
  const pools: Pool[] = [];
  const feeds: PostgresChangeFeed[] = [];
  const replica = (replicaId: string, channel: string) => {
    const pool = createHaPool(config, { max: 3 }); pools.push(pool);
    const feed = new PostgresChangeFeed(pool, { replicaId, channel, reconnectMs: 50 }); feeds.push(feed);
    return { pool, feed };
  };
  afterAll(async () => {
    for (const feed of feeds) await feed.close();
    await Promise.all(pools.map(pool => pool.end().catch(() => undefined)));
  });
  // Channels span the whole database, so each test listens on its own.
  const channel = () => `zero_test_${randomBytes(6).toString("hex")}`;

  it("delivers a notice to the other replicas and not back to the sender", async () => {
    const ch = channel();
    const a = replica("a", ch); const b = replica("b", ch); const c = replica("c", ch);
    await Promise.all([a.feed.start(), b.feed.start(), c.feed.start()]);
    const got = { a: [] as HaChangeNotice[], b: [] as HaChangeNotice[], c: [] as HaChangeNotice[] };
    a.feed.subscribe(n => got.a.push(n)); b.feed.subscribe(n => got.b.push(n)); c.feed.subscribe(n => got.c.push(n));
    a.feed.publish({ kind: "sentinel", id: "s1" });
    a.feed.publish({ kind: "findings", id: "*" });
    expect(await until(() => got.b.length === 2 && got.c.length === 2)).toBe(true);
    // Each publish may go out on its own pooled connection, so the two notices can arrive in either order.
    expect(got.b).toEqual(expect.arrayContaining([{ kind: "sentinel", id: "s1" }, { kind: "findings", id: "*" }]));
    await new Promise(r => setTimeout(r, 100));
    expect(got.a).toEqual([]);
  });

  it("drops payloads that are not notices", async () => {
    const ch = channel();
    const b = replica("b", ch);
    await b.feed.start();
    const got: HaChangeNotice[] = [];
    b.feed.subscribe(n => got.push(n));
    for (const payload of ["not json", JSON.stringify({ r: "x", k: "secrets", i: "1" }), JSON.stringify({ r: "x", k: "sentinel", i: "" }), JSON.stringify({ r: "x", k: "sentinel", i: "ok" })]) {
      await b.pool.query("SELECT pg_notify($1, $2)", [ch, payload]);
    }
    expect(await until(() => got.length === 1)).toBe(true);
    expect(got).toEqual([{ kind: "sentinel", id: "ok" }]);
  });

  it("listens again after its connection is killed and asks receivers to read everything again", async () => {
    const ch = channel();
    const a = replica("a", ch); const b = replica("b", ch);
    await Promise.all([a.feed.start(), b.feed.start()]);
    const got: HaChangeNotice[] = [];
    b.feed.subscribe(n => got.push(n));
    await a.pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query = $1 AND pid <> pg_backend_pid()", [`LISTEN ${ch}`]);
    expect(await until(() => got.some(n => n.kind === "all"))).toBe(true);
    expect(await until(() => b.feed.listening())).toBe(true);
    a.feed.publish({ kind: "sentinel", id: "after" });
    expect(await until(() => got.some(n => n.id === "after"))).toBe(true);
  });
});
