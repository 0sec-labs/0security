import { EventEmitter } from "node:events";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { PostgresChangeFeed } from "./change-feed.js";

class FakePoolClient extends EventEmitter {
  released = false;
  async query(): Promise<{ rows: unknown[] }> { return { rows: [] }; }
  release(): void { this.released = true; }
}

describe("PostgresChangeFeed listener cleanup", () => {
  it("detaches notification, error, and end listeners before releasing PoolClient", async () => {
    const client = new FakePoolClient();
    const pool = {
      connect: async () => client as unknown as PoolClient,
      query: async () => ({ rows: [] }),
    } as unknown as Pool;

    const feed = new PostgresChangeFeed(pool, { replicaId: "r-1" });
    await feed.start();
    expect(client.listenerCount("notification")).toBe(1);
    expect(client.listenerCount("error")).toBe(1);
    expect(client.listenerCount("end")).toBe(1);

    await feed.close();
    expect(client.released).toBe(true);
    expect(client.listenerCount("notification")).toBe(0);
    expect(client.listenerCount("error")).toBe(0);
    expect(client.listenerCount("end")).toBe(0);
  });
});
