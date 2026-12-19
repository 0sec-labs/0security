// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Webhook secret files in the shared database, keyed by name (e.g. github-webhook-secret.json).
import type { Pool } from "pg";

export interface HaWebhookSecretFile {
  version: 1;
  current: string;
  createdAt: string;
  previous?: { secret: string; until: number };
}

export class PostgresWebhookSecretBackend {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }

  async read(name: string): Promise<HaWebhookSecretFile | null> {
    const found = await this.#pool.query("SELECT payload FROM zero_ha_webhook_secrets WHERE name = $1", [name]);
    const payload = found.rows[0]?.payload;
    if (!payload || typeof payload !== "object") return null;
    const parsed = payload as Partial<HaWebhookSecretFile>;
    if (parsed.version !== 1 || typeof parsed.current !== "string" || !/^[0-9a-f]{64}$/.test(parsed.current)) return null;
    const previous = parsed.previous && typeof parsed.previous.secret === "string" && /^[0-9a-f]{64}$/.test(parsed.previous.secret) && typeof parsed.previous.until === "number" ? parsed.previous : undefined;
    return { version: 1, current: parsed.current, createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString(), ...(previous ? { previous } : {}) };
  }

  async write(name: string, file: HaWebhookSecretFile): Promise<void> {
    await this.#pool.query(
      `INSERT INTO zero_ha_webhook_secrets (name, payload, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (name) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
      [name, JSON.stringify(file)],
    );
  }

  async close(): Promise<void> { /* pool owned by the session handle */ }
}
