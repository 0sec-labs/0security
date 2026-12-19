// Collaboration rooms: who has joined a shared conversation, report or automation, and who is looking at it now.
//
// Durable room membership lives in a `CollaborationRoomStore`, so one server reads a file and a shared database
// serves every replica (see docs/design/ha-server.md). Presence is per replica by design: it is the list of tabs
// this process is serving, and phase 5 carries it across replicas with LISTEN and NOTIFY.
//
// A room set is one document with a version, so a write is a compare-and-swap. When another replica wins the swap
// this one re-reads and applies the change again, which is what keeps a member it added from being dropped.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CollaborationStoreError, FileCollaborationRoomStore, type CollaborationRoom, type CollaborationRoomStore } from "@0/engine/storage";

class CollaborationError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); this.name = "CollaborationError"; }
}
const roleSchema = z.enum(["owner", "editor", "viewer"]);
const identitySchema = z.object({ workspaceId: z.string().min(1).max(256), userId: z.string().min(1).max(256), displayName: z.string().min(1).max(256), role: roleSchema });
export type CollaborationIdentity = z.infer<typeof identitySchema>;
const attributionSchema = z.object({ userId: z.string(), displayName: z.string() });
const memberSchema = attributionSchema.extend({ role: roleSchema, joinedAt: z.number() });
const resourceKindSchema = z.enum(["conversation", "report", "workflow"]);
export type CollaborationResourceKind = z.infer<typeof resourceKindSchema>;
/** Shared state a browser should read again: a room's resource, or (with several replicas) Sentinels and findings. */
const changeKindSchema = z.enum(["conversation", "report", "workflow", "sentinel", "findings"]);
export type CollaborationChangeKind = z.infer<typeof changeKindSchema>;
export type CollaborationEvent = { type: "presence" } | { type: "changed"; kind: CollaborationChangeKind; id: string };
type Room = CollaborationRoom;
interface CollaborationPresence { userId: string; displayName: string; viewing: boolean; typing: boolean; updatedAt: number }
interface CollaborationRoomSnapshot {
  kind: CollaborationResourceKind; id: string; workspaceId: string; revision: number;
  viewer: Omit<CollaborationIdentity, "workspaceId">; canWrite: boolean;
  members: z.infer<typeof memberSchema>[]; presence: CollaborationPresence[];
}
interface CollaborationSnapshot extends Omit<CollaborationRoomSnapshot, "kind" | "id"> { conversationId: string }
interface CollaborationOverview {
  workspaceId: string; viewer: Omit<CollaborationIdentity, "workspaceId">;
  rooms: Array<{ kind: CollaborationResourceKind; id: string; presence: CollaborationPresence[] }>;
}
interface CollaborationOptions {
  workspaceId: string; /** The local file store. Ignored when `store` is given. */
  stateDir?: string;
  /** A store from elsewhere, such as the shared database. */
  store?: CollaborationRoomStore;
  /** Trusted authentication adapter only. Never derive identity from a request body. */
  resolveSession: (serverSessionId: string) => CollaborationIdentity | null | undefined | Promise<CollaborationIdentity | null | undefined>;
  now?: () => number; presenceMs?: number;
}
type PresenceEntry = CollaborationPresence & { sessionId: string };
const MAX_ROOM_PRESENCE = 512;
/** A swap that keeps losing is contention, not a bug: give up and let the caller retry. */
const MAX_SAVE_ATTEMPTS = 8;

/** Local persisted room registry. Remote durable actor hosting is a separate adapter. */
export class CollaborationService {
  readonly #options: CollaborationOptions;
  readonly #store: CollaborationRoomStore;
  readonly #presence = new Map<string, Map<string, PresenceEntry>>();
  readonly #listeners = new Set<(event: CollaborationEvent) => void>();
  #expiryTimer?: ReturnType<typeof setInterval>;
  #presenceNotificationPending = false;
  readonly #presenceMs: number;
  constructor(options: CollaborationOptions) {
    if (!options.workspaceId || (!options.store && !options.stateDir) || typeof options.resolveSession !== "function") throw new CollaborationError("Authenticated workspace collaboration is not configured.", 503);
    this.#options = options;
    this.#store = options.store ?? new FileCollaborationRoomStore({ workspaceId: options.workspaceId, stateDir: options.stateDir! });
    this.#presenceMs = Math.max(1000, Math.min(120000, options.presenceMs ?? 20000));
  }
  #now(): number { return this.#options.now?.() ?? Date.now(); }
  subscribe(listener: (event: CollaborationEvent) => void): () => void {
    this.#listeners.add(listener);
    if (!this.#expiryTimer) {
      this.#expiryTimer = setInterval(() => {
        for (const key of this.#presence.keys()) {
          const at = key.indexOf(":"); void this.#presenceFor(key.slice(0, at) as CollaborationResourceKind, key.slice(at + 1));
        }
      }, 1000);
      this.#expiryTimer.unref?.();
    }
    let closed = false;
    return () => { if (closed) return; closed = true; this.#listeners.delete(listener); if (!this.#listeners.size && this.#expiryTimer) { clearInterval(this.#expiryTimer); this.#expiryTimer = undefined; } };
  }
  #publish(event: CollaborationEvent): void {
    for (const listener of this.#listeners) { try { listener(event); } catch { /* A disconnected observer cannot block room mutations. */ } }
  }
  #notifyPresence(): void {
    if (this.#presenceNotificationPending || !this.#listeners.size) return;
    this.#presenceNotificationPending = true;
    queueMicrotask(() => { this.#presenceNotificationPending = false; this.#publish({ type: "presence" }); });
  }
  /**
   * Trusted post-write adapter only: the caller proves this resource exists in its workspace. With several replicas
   * the change is also relayed to the others; `fromReplica` marks one that came from another replica, which is not relayed again.
   */
  notifyChanged(kind: CollaborationChangeKind, id: string, options: { fromReplica?: boolean } = {}): void {
    if (!z.object({ kind: changeKindSchema, id: z.string().min(1).max(160) }).safeParse({ kind, id }).success) throw new CollaborationError("Invalid changed resource.");
    this.#publish({ type: "changed", kind, id });
    if (!options.fromReplica) this.#relay?.(kind, id);
  }
  #relay: ((kind: CollaborationChangeKind, id: string) => void) | undefined;
  /** Several replicas: where a change made here is sent so the other replicas tell their browsers. */
  relayChanges(relay: ((kind: CollaborationChangeKind, id: string) => void) | undefined): void { this.#relay = relay; }
  async #actor(sessionId: string): Promise<CollaborationIdentity> {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 4096) throw new CollaborationError("An authenticated team session is required.", 401);
    const parsed = identitySchema.safeParse(await this.#options.resolveSession(sessionId));
    if (!parsed.success) throw new CollaborationError("An authenticated team session is required.", 401);
    if (parsed.data.workspaceId !== this.#options.workspaceId) throw new CollaborationError("Session does not belong to this workspace.", 403);
    return parsed.data;
  }
  #editor(actor: CollaborationIdentity): void {
    if (actor.role === "viewer") throw new CollaborationError("Workspace viewers cannot write to shared conversations.", 403);
  }
  /** Read the room set, letting a store's own error keep its status code. */
  async #load(): Promise<{ rooms: Room[]; version: number }> {
    try { return await this.#store.load(); }
    catch (error) { if (error instanceof CollaborationStoreError) throw new CollaborationError(error.message, error.statusCode); throw error; }
  }
  /**
   * Apply `change` to the room set and save it. A lost compare-and-swap means another replica wrote first, so the
   * change is applied again to what that replica left. Returns whatever `change` returned.
   */
  async #mutate<T>(change: (rooms: Room[]) => T): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const current = await this.#load();
      const result = change(current.rooms);
      let saved: boolean;
      try { saved = await this.#store.save(current.rooms, current.version); }
      catch (error) { if (error instanceof CollaborationStoreError) throw new CollaborationError(error.message, error.statusCode); throw error; }
      if (saved) return result;
      if (attempt >= MAX_SAVE_ATTEMPTS) throw new CollaborationError("Collaboration state is busy; retry.", 409);
    }
  }
  #roomKey(kind: CollaborationResourceKind, id: string): string { return kind + ":" + id; }
  #room(rows: Room[], kind: CollaborationResourceKind, id: string): Room {
    const row = rows.find(item => item.kind === kind && item.id === id);
    if (!row) throw new CollaborationError("Shared resource room not found.", 404);
    return row;
  }
  #join(row: Room, actor: CollaborationIdentity): void {
    const member = row.members.find(item => item.userId === actor.userId);
    if (member) { if (member.displayName !== actor.displayName || member.role !== actor.role) row.revision++; member.displayName = actor.displayName; member.role = actor.role; }
    else { row.members.push({ ...this.#attribution(actor), role: actor.role, joinedAt: this.#now() }); row.revision++; }
  }
  #attribution(actor: CollaborationIdentity) { return { userId: actor.userId, displayName: actor.displayName }; }
  #viewer(actor: CollaborationIdentity): Omit<CollaborationIdentity, "workspaceId"> { const { workspaceId: _workspace, ...viewer } = actor; return viewer; }
  async #presenceFor(kind: CollaborationResourceKind, id: string): Promise<CollaborationPresence[]> {
    const entries = this.#presence.get(this.#roomKey(kind, id));
    const presence = new Map<string, CollaborationPresence>();
    for (const [key, entry] of entries ?? []) {
      if (!entry.viewing || entry.updatedAt + this.#presenceMs <= this.#now()) { entries?.delete(key); this.#notifyPresence(); continue; }
      let authenticated: CollaborationIdentity;
      try { authenticated = await this.#actor(entry.sessionId); } catch { entries?.delete(key); this.#notifyPresence(); continue; }
      if (authenticated.userId !== entry.userId) { entries?.delete(key); this.#notifyPresence(); continue; }
      const old = presence.get(entry.userId);
      presence.set(entry.userId, { userId: entry.userId, displayName: authenticated.displayName, viewing: true, typing: Boolean(old?.typing || entry.typing), updatedAt: Math.max(old?.updatedAt ?? 0, entry.updatedAt) });
    }
    return [...presence.values()];
  }
  /** Routing must validate that the underlying resource exists before registration. */
  async registerRoom(kind: CollaborationResourceKind, id: string, sessionId: string): Promise<CollaborationRoomSnapshot> {
    const actor = await this.#actor(sessionId);
    const valid = z.object({ kind: resourceKindSchema, id: z.string().min(1).max(160) }).safeParse({ kind, id });
    if (!valid.success) throw new CollaborationError("Invalid resource room.");
    let joined = false;
    await this.#mutate(rows => {
      let row = rows.find(item => item.kind === kind && item.id === id);
      if (!row) { row = { kind, id, revision: 0, createdBy: this.#attribution(actor), createdAt: this.#now(), members: [] }; rows.push(row); }
      const revision = row.revision; this.#join(row, actor); joined = row.revision !== revision;
    });
    if (joined) this.#notifyPresence();
    return this.roomSnapshot(kind, id, sessionId);
  }
  async register(conversationId: string, sessionId: string): Promise<CollaborationSnapshot> {
    await this.registerRoom("conversation", conversationId, sessionId);
    return this.snapshot(conversationId, sessionId);
  }
  async hasConversation(conversationId: string): Promise<boolean> { return (await this.#load()).rooms.some(row => row.kind === "conversation" && row.id === conversationId); }
  async roomSnapshot(kind: CollaborationResourceKind, id: string, sessionId: string): Promise<CollaborationRoomSnapshot> {
    const actor = await this.#actor(sessionId);
    const row = this.#room((await this.#load()).rooms, kind, id);
    return { kind, id, workspaceId: this.#options.workspaceId, revision: row.revision, viewer: this.#viewer(actor), canWrite: actor.role !== "viewer", members: structuredClone(row.members), presence: await this.#presenceFor(kind, id) };
  }
  async snapshot(conversationId: string, sessionId: string): Promise<CollaborationSnapshot> {
    const { kind: _kind, id: _id, ...snapshot } = await this.roomSnapshot("conversation", conversationId, sessionId);
    return { conversationId, ...snapshot };
  }
  async overview(sessionId: string): Promise<CollaborationOverview> {
    const actor = await this.#actor(sessionId);
    const rooms: CollaborationOverview["rooms"] = [];
    for (const room of (await this.#load()).rooms) {
      const presence = await this.#presenceFor(room.kind, room.id);
      if (presence.length) rooms.push({ kind: room.kind, id: room.id, presence });
    }
    return { workspaceId: this.#options.workspaceId, viewer: this.#viewer(actor), rooms };
  }
  async heartbeatRoom(kind: CollaborationResourceKind, id: string, sessionId: string, input: unknown): Promise<CollaborationRoomSnapshot> {
    const actor = await this.#actor(sessionId);
    const parsed = z.object({ typing: z.boolean(), viewing: z.boolean().default(true), clientId: z.string().uuid().optional() }).strict().safeParse(input);
    if (!parsed.success) throw new CollaborationError("Invalid presence update.");
    await this.#presenceFor(kind, id); // Expired or revoked tabs do not consume the room limit.
    let joined = false;
    await this.#mutate(rows => { const row = this.#room(rows, kind, id); const revision = row.revision; this.#join(row, actor); joined = row.revision !== revision; });
    const key = this.#roomKey(kind, id);
    let entries = this.#presence.get(key);
    if (!entries) { entries = new Map(); this.#presence.set(key, entries); }
    const entryKey = sessionId + ":" + (parsed.data.clientId ?? "legacy");
    const previous = entries.get(entryKey);
    if (parsed.data.viewing && !previous && entries.size >= MAX_ROOM_PRESENCE) throw new CollaborationError("This resource room has reached its active tab limit.", 429);
    if (parsed.data.viewing) entries.set(entryKey, { ...this.#attribution(actor), sessionId, viewing: true, typing: parsed.data.typing, updatedAt: this.#now() });
    else entries.delete(entryKey);
    if (joined || previous?.typing !== (parsed.data.viewing ? parsed.data.typing : undefined) || previous?.displayName !== (parsed.data.viewing ? actor.displayName : undefined)) this.#notifyPresence();
    return this.roomSnapshot(kind, id, sessionId);
  }
  async heartbeat(conversationId: string, sessionId: string, input: unknown): Promise<CollaborationSnapshot> {
    await this.heartbeatRoom("conversation", conversationId, sessionId, input);
    return this.snapshot(conversationId, sessionId);
  }
  /** Any authenticated workspace owner/editor may write directly to shared chats. */
  async assertWriter(conversationId: string, sessionId: string): Promise<CollaborationIdentity> {
    const actor = await this.#actor(sessionId);
    this.#editor(actor);
    this.#room((await this.#load()).rooms, "conversation", conversationId);
    return actor;
  }
}
