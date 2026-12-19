// Webhook delivery ids that several replicas share. A provider may send one delivery to any replica, and may
// send it again; the first replica to claim its key acts on it, every other claim inside the window is refused.
// One server keeps these in memory (DeliveryDedupe in the CLI). See docs/design/ha-server.md, Phase 5.
import { createHash } from "node:crypto";
import type { SharedSqlDatabase } from "./shared-sql.js";

export interface WebhookDeliveryStore {
  /** True when the key is new and is now claimed for `ttlMs`; false when it was claimed inside that window. */
  claim(key: string, ttlMs: number): Promise<boolean>;
  /** Forgets a key so a retry of a delivery that was not acted on is accepted. */
  release(key: string): Promise<void>;
}

/** Rows older than their window are removed on every this-many claims. */
const PRUNE_EVERY = 200;

/** Insert-once claims in the shared database. Keys are stored as SHA-256 hashes. */
export class SharedWebhookDeliveryStore implements WebhookDeliveryStore {
  #claims = 0;
  constructor(private readonly db: SharedSqlDatabase, private readonly now: () => number = Date.now) {}
  async claim(key: string, ttlMs: number): Promise<boolean> {
    const at = this.now();
    if (++this.#claims % PRUNE_EVERY === 0) await this.db.run("DELETE FROM zero_ha_webhook_deliveries WHERE expires_at <= ?", [at]);
    // One statement: a new key inserts; an expired one is taken over; a live one changes nothing.
    const changed = await this.db.run(
      `INSERT INTO zero_ha_webhook_deliveries (key, claimed_at, expires_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET claimed_at = excluded.claimed_at, expires_at = excluded.expires_at WHERE zero_ha_webhook_deliveries.expires_at <= ?`,
      [hashKey(key), at, at + ttlMs, at],
    );
    return changed > 0;
  }
  async release(key: string): Promise<void> {
    await this.db.run("DELETE FROM zero_ha_webhook_deliveries WHERE key = ?", [hashKey(key)]);
  }
}

const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");
