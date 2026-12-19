// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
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
  async loadRooms(): Promise<HaCollaborationRoom[]> {
    const found = await this.#pool.query("SELECT rooms FROM zero_ha_collaboration WHERE workspace_id = $1", [this.workspaceId]);
    const rooms = found.rows[0]?.rooms;
    return Array.isArray(rooms) ? rooms as HaCollaborationRoom[] : [];
  }
  async saveRooms(rooms: HaCollaborationRoom[]): Promise<void> {
    if (rooms.length > 1000) throw Object.assign(new Error("Collaboration room limit reached."), { statusCode: 409 });
    await this.#pool.query(
      `INSERT INTO zero_ha_collaboration (workspace_id, rooms, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (workspace_id) DO UPDATE SET rooms = EXCLUDED.rooms, updated_at = now()`,
      [this.workspaceId, JSON.stringify(rooms)],
    );
  }
  async close(): Promise<void> { /* pool owned by the session handle */ }
}
