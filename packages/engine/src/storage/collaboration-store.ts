// Collaboration room registry behind one small async interface. The file store is the single-node default.
// A shared database for several replicas is an enterprise feature (`ha`); see docs/design/ha-server.md.
//
// A room set is one document, so a writer replaces the whole set. `save` is a compare-and-swap on a workspace
// version: two replicas that loaded the same version cannot both win, so a member added on one replica is never
// dropped by a write on the other. The caller re-reads and applies its change again when the swap loses.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { takePidLockFile } from "./stale-lock.js";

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
export const COLLABORATION_ROOM_LIMIT = 1000;
export const COLLABORATION_STATE_MAX_BYTES = 32 * 1024 * 1024;
/** `version` was added to the same document later, so a file written before it reads as version 0. */
const stateSchema = z.object({
  schemaVersion: z.literal(2), workspaceId: z.string(), version: z.number().int().nonnegative().optional(),
  rooms: z.array(collaborationRoomSchema).max(COLLABORATION_ROOM_LIMIT),
}).strict();
/** Rooms joined before resource kinds existed: one `conversations` list. */
const legacySchema = z.object({
  schemaVersion: z.literal(1), workspaceId: z.string(),
  conversations: z.array(z.object({ id: z.string(), revision: z.number(), createdBy: attributionSchema, createdAt: z.number(), members: z.array(memberSchema) }).passthrough()).max(COLLABORATION_ROOM_LIMIT),
}).strict();

/** The whole room set and the version it was read at. Pass the version back to `save`. */
export interface CollaborationRoomSet { rooms: CollaborationRoom[]; version: number }

export interface CollaborationRoomStore {
  readonly workspaceId: string;
  load(): Promise<CollaborationRoomSet>;
  /** Replace every room when the stored version is still `expectedVersion`. False means another writer won first. */
  save(rooms: CollaborationRoom[], expectedVersion: number): Promise<boolean>;
  close(): Promise<void>;
}

/** Rooms in memory. For tests. */
export class MemoryCollaborationRoomStore implements CollaborationRoomStore {
  readonly workspaceId: string;
  #rooms: CollaborationRoom[] = [];
  #version = 0;
  constructor(workspaceId: string) {
    if (!workspaceId) throw new CollaborationStoreError("A workspace is required.", 503);
    this.workspaceId = workspaceId;
  }
  async load(): Promise<CollaborationRoomSet> { return { rooms: structuredClone(this.#rooms), version: this.#version }; }
  async save(rooms: CollaborationRoom[], expectedVersion: number): Promise<boolean> {
    if (expectedVersion !== this.#version) return false;
    const parsed = stateSchema.safeParse({ schemaVersion: 2, workspaceId: this.workspaceId, version: this.#version + 1, rooms });
    if (!parsed.success) throw new CollaborationStoreError("Invalid collaboration state.", 500);
    this.#rooms = structuredClone(parsed.data.rooms);
    this.#version++;
    return true;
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
  #read(): CollaborationRoomSet {
    let fd: number;
    try { fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rooms: [], version: 0 }; throw new CollaborationStoreError("Collaboration storage could not be read.", 500); }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > COLLABORATION_STATE_MAX_BYTES) throw new Error("size");
      const bytes = readFileSync(fd);
      if (bytes.length > COLLABORATION_STATE_MAX_BYTES) throw new Error("size");
      let source: unknown = JSON.parse(bytes.toString("utf8"));
      const legacy = legacySchema.safeParse(source);
      if (legacy.success) source = { schemaVersion: 2, workspaceId: legacy.data.workspaceId, rooms: legacy.data.conversations.map(({ id, revision, createdBy, createdAt, members }) => ({ kind: "conversation", id, revision, createdBy, createdAt, members })) };
      const parsed = stateSchema.parse(source);
      if (parsed.workspaceId !== this.workspaceId || new Set(parsed.rooms.map(row => roomKey(row.kind, row.id))).size !== parsed.rooms.length) throw new Error("workspace");
      return { rooms: parsed.rooms, version: parsed.version ?? 0 };
    } catch { throw new CollaborationStoreError("Invalid collaboration storage.", 500); }
    finally { closeSync(fd); }
  }
  #write(rooms: CollaborationRoom[], version: number): void {
    const state = stateSchema.safeParse({ schemaVersion: 2, workspaceId: this.workspaceId, version, rooms });
    if (!state.success) throw new CollaborationStoreError("Collaboration record limit reached.", 409);
    const data = JSON.stringify(state.data);
    if (Buffer.byteLength(data) > COLLABORATION_STATE_MAX_BYTES) throw new CollaborationStoreError("Collaboration storage limit reached.", 409);
    const temporary = this.#path + "." + randomUUID() + ".tmp";
    try { writeFileSync(temporary, data, { flag: "wx", mode: 0o600 }); renameSync(temporary, this.#path); }
    finally { try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  }
  #mutate<T>(action: () => T): T {
    const release = takePidLockFile(this.#lock);
    if (!release) throw new CollaborationStoreError("Collaboration storage is busy; retry after the writer finishes.", 409);
    try { return action(); }
    finally { release(); }
  }
  async load(): Promise<CollaborationRoomSet> { return this.#read(); }
  async save(rooms: CollaborationRoom[], expectedVersion: number): Promise<boolean> {
    return this.#mutate(() => {
      const current = this.#read();
      if (current.version !== expectedVersion) return false;
      this.#write(rooms, current.version + 1);
      return true;
    });
  }
  async close(): Promise<void> { /* nothing held open */ }
}

const roomKey = (kind: string, id: string): string => kind + ":" + id;
