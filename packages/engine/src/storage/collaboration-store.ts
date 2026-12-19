// Collaboration room registry behind one small async interface. The file store is the single-node default.
// A shared database for several replicas is an enterprise feature (`ha`); see docs/design/ha-server.md.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export class CollaborationStoreError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = "CollaborationStoreError"; }
}

const roleSchema = z.enum(["owner", "editor", "viewer"]);
const attributionSchema = z.object({ userId: z.string(), displayName: z.string() });
const memberSchema = attributionSchema.extend({ role: roleSchema, joinedAt: z.number() });
const resourceKindSchema = z.enum(["conversation", "report", "workflow"]);
export type CollaborationRoomKind = z.infer<typeof resourceKindSchema>;
export const collaborationRoomSchema = z.object({
  kind: resourceKindSchema, id: z.string().min(1).max(160), revision: z.number().int().nonnegative(),
  createdBy: attributionSchema, createdAt: z.number(), members: z.array(memberSchema).max(1000),
});
export type CollaborationRoom = z.infer<typeof collaborationRoomSchema>;
const stateSchema = z.object({ schemaVersion: z.literal(2), workspaceId: z.string(), rooms: z.array(collaborationRoomSchema).max(1000) }).strict();

export interface CollaborationRoomStore {
  readonly workspaceId: string;
  loadRooms(): Promise<CollaborationRoom[]>;
  saveRooms(rooms: CollaborationRoom[]): Promise<void>;
  close(): Promise<void>;
}

/** Rooms in memory. For tests. */
export class MemoryCollaborationRoomStore implements CollaborationRoomStore {
  readonly workspaceId: string;
  #rooms: CollaborationRoom[] = [];
  constructor(workspaceId: string) {
    if (!workspaceId) throw new CollaborationStoreError("A workspace is required.", 503);
    this.workspaceId = workspaceId;
  }
  async loadRooms(): Promise<CollaborationRoom[]> { return structuredClone(this.#rooms); }
  async saveRooms(rooms: CollaborationRoom[]): Promise<void> {
    const parsed = stateSchema.safeParse({ schemaVersion: 2, workspaceId: this.workspaceId, rooms });
    if (!parsed.success) throw new CollaborationStoreError("Invalid collaboration state.", 500);
    this.#rooms = structuredClone(parsed.data.rooms);
  }
  async close(): Promise<void> { this.#rooms = []; }
}

/** One JSON file per workspace under `stateDir`, written atomically while a lock file is held. */
export class FileCollaborationRoomStore implements CollaborationRoomStore {
  readonly workspaceId: string;
  readonly #path: string;
  readonly #lock: string;
  constructor(options: { workspaceId: string; stateDir: string }) {
    if (!options.workspaceId || !options.stateDir) throw new CollaborationStoreError("Authenticated workspace collaboration is not configured.", 503);
    this.workspaceId = options.workspaceId;
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    this.#path = join(options.stateDir, createHash("sha256").update(options.workspaceId).digest("hex") + ".json");
    this.#lock = this.#path + ".lock";
  }
  #read(): CollaborationRoom[] {
    let fd: number;
    try { fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new CollaborationStoreError("Collaboration storage is unavailable.", 500); }
    try {
      const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("size");
      const state = stateSchema.parse(JSON.parse(readFileSync(fd).toString("utf8")));
      if (state.workspaceId !== this.workspaceId) throw new Error("workspace");
      return state.rooms;
    } catch { throw new CollaborationStoreError("Invalid collaboration storage.", 500); }
    finally { closeSync(fd); }
  }
  #write(rooms: CollaborationRoom[]): void {
    const state = stateSchema.safeParse({ schemaVersion: 2, workspaceId: this.workspaceId, rooms });
    if (!state.success) throw new CollaborationStoreError("Collaboration room limit reached.", 409);
    const temporary = this.#path + "." + randomUUID() + ".tmp";
    try { writeFileSync(temporary, JSON.stringify(state.data), { flag: "wx", mode: 0o600 }); renameSync(temporary, this.#path); }
    finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  }
  #mutate<T>(action: () => T): T {
    let fd: number;
    try { fd = openSync(this.#lock, "wx", 0o600); }
    catch { throw new CollaborationStoreError("Collaboration storage is busy; retry after the writer finishes.", 409); }
    try { writeFileSync(fd, String(process.pid)); return action(); }
    finally { closeSync(fd); unlinkSync(this.#lock); }
  }
  async loadRooms(): Promise<CollaborationRoom[]> { return this.#read(); }
  async saveRooms(rooms: CollaborationRoom[]): Promise<void> { this.#mutate(() => this.#write(rooms)); }
  async close(): Promise<void> { /* nothing held open */ }
}
