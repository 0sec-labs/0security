// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Named positions in the shared database: where the audit sink and the SIEM push stopped. Only the leader sends, so
// a new leader reads the place the last one saved and continues from there (docs/design/ha-server.md, Phase 5).
import type { Pool } from "pg";

export class PostgresCursorStore {
  readonly #pool: Pool;
  constructor(pool: Pool) { this.#pool = pool; }
  async load(name: string): Promise<number | null> {
    const result = await this.#pool.query("SELECT value FROM zero_ha_cursors WHERE name = $1", [name]);
    return result.rows[0] ? Number(result.rows[0].value) : null;
  }
  async save(name: string, value: number): Promise<void> {
    await this.#pool.query(
      "INSERT INTO zero_ha_cursors (name, value) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = now()",
      [name, Math.max(0, Math.trunc(value))],
    );
  }
}
