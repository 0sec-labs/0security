import { describe, expect, it } from "vitest";
import { SharedThreadStore, ThreadLeaseLostError, type SharedBlobStore, type SharedSql } from "./shared-threads.js";

function memoryBlobs(): SharedBlobStore & { keys: () => string[] } {
  const map = new Map<string, Buffer>();
  return {
    async put(key, data) { map.set(key, Buffer.from(data)); },
    async get(key) { return map.get(key) ?? null; },
    async delete(key) { map.delete(key); },
    keys: () => [...map.keys()],
  };
}

function fakeDb(): SharedSql {
  const transcripts = new Map<string, Record<string, unknown>>();
  const leases = new Map<string, Record<string, unknown>>([
    ["th-1", { owner: "live-replica", epoch: 2 }],
  ]);
  const api: SharedSql = {
    async all(sql, params = []) {
      if (sql.includes("FROM zero_ha_threads WHERE thread_id")) {
        const row = leases.get(String(params[0]));
        return row ? [row] : [];
      }
      if (sql.includes("FROM zero_ha_thread_transcripts WHERE saved_id")) {
        const row = transcripts.get(String(params[0]));
        return row ? [row] : [];
      }
      if (sql.includes("MAX(seq)")) return [{ seq: transcripts.size }];
      return [];
    },
    async run(sql, params = []) {
      if (sql.includes("INSERT INTO zero_ha_thread_transcripts") || sql.includes("UPDATE zero_ha_thread_transcripts")) {
        const [revision, seq, body, blob_key, size, digest, turn_in_flight, writer, updated_at, saved_id] = params;
        transcripts.set(String(saved_id), { revision, seq, body, blob_key, size, digest, turn_in_flight, writer, deleted: 0, updated_at, saved_id });
      }
      return 1;
    },
    async transaction(fn) { return fn(api); },
  };
  return api;
}

describe("SharedThreadStore blob cleanup on lease loss", () => {
  it("keeps live owner's blob when stale replica flushes identical large transcript", async () => {
    const blobs = memoryBlobs();
    const store = new SharedThreadStore(fakeDb(), { blobs, inlineLimitBytes: 10 });
    const body = "x".repeat(64);
    await store.putTranscript({ savedId: "s-1", body, fence: { threadId: "th-1", owner: "live-replica", epoch: 2 } });
    expect(blobs.keys()).toHaveLength(1);

    await expect(
      store.putTranscript({ savedId: "s-1", body, fence: { threadId: "th-1", owner: "stale-replica", epoch: 1 } }),
    ).rejects.toBeInstanceOf(ThreadLeaseLostError);
    expect(blobs.keys()).toHaveLength(1);
    expect((await store.getTranscript("s-1"))?.body).toBe(body);
  });

  it("still deletes unreferenced blob when stale replica writes different content", async () => {
    const blobs = memoryBlobs();
    const store = new SharedThreadStore(fakeDb(), { blobs, inlineLimitBytes: 10 });
    await store.putTranscript({ savedId: "s-1", body: "a".repeat(64), fence: { threadId: "th-1", owner: "live-replica", epoch: 2 } });
    expect(blobs.keys()).toHaveLength(1);

    await expect(
      store.putTranscript({ savedId: "s-1", body: "b".repeat(64), fence: { threadId: "th-1", owner: "stale-replica", epoch: 1 } }),
    ).rejects.toBeInstanceOf(ThreadLeaseLostError);
    expect(blobs.keys()).toHaveLength(1);
  });
});
