// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Collaboration rooms in the shared database, one JSON document per workspace. The version column makes a save a
// compare-and-swap, so two replicas that read the same version cannot both write: the loser re-reads and applies its
// change again instead of silently dropping the other replica's member.
import type { Pool } from "pg";

export interface HaCollaborationRoom {
  kind: "conversation" | "report" | "workflow";
  id: string;
  revision: number;
  createdBy: { userId: string; displayName: string };
  createdAt: number;
  members: Array<{ userId: string; displayName: string; role: "owner" | "editor" | "viewer"; joinedAt: number }>;
}

export class PostgresCollaborationRoomStore {
  readonly workspaceId: string;
  readonly #pool: Pool;
  constructor(pool: Pool, workspaceId: string) {
    if (!workspaceId) throw new Error("A workspace is required.");
    this.#pool = pool;
    this.workspaceId = workspaceId;
  }

  async load(): Promise<{ rooms: HaCollaborationRoom[]; version: number }> {
    const found = await this.#pool.query("SELECT rooms, version FROM zero_ha_collaboration WHERE workspace_id = $1", [this.workspaceId]);
    const row = found.rows[0];
    return { rooms: Array.isArray(row?.rooms) ? row.rooms as HaCollaborationRoom[] : [], version: Number(row?.version ?? 0) };
  }

  async save(rooms: HaCollaborationRoom[], expectedVersion: number): Promise<boolean> {
    if (rooms.length > 1000) throw Object.assign(new Error("Collaboration room limit reached."), { statusCode: 409 });
    // One statement, so the compare and the write cannot be split by another replica's write.
    const updated = await this.#pool.query(
      `INSERT INTO zero_ha_collaboration (workspace_id, rooms, version, updated_at) VALUES ($1, $2::jsonb, 1, now())
         ON CONFLICT (workspace_id) DO UPDATE SET rooms = EXCLUDED.rooms, version = zero_ha_collaboration.version + 1, updated_at = now()
         WHERE zero_ha_collaboration.version = $3
       RETURNING version`,
      [this.workspaceId, JSON.stringify(rooms), expectedVersion],
    );
    return updated.rowCount === 1;
  }

  async close(): Promise<void> { /* pool owned by the session handle */ }
}
