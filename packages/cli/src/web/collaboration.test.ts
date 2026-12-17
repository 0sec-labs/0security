import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CollaborationService, type CollaborationIdentity } from "./collaboration.js";

let directory: string;
let now: number;
let identities: Map<string, CollaborationIdentity>;
let service: CollaborationService;
const actor = (userId: string, role: CollaborationIdentity["role"] = "editor", workspaceId = "team-a"): CollaborationIdentity => ({ userId, displayName: userId.toUpperCase(), workspaceId, role });
function reopen() { return new CollaborationService({ workspaceId: "team-a", stateDir: directory, resolveSession: session => identities.get(session), now: () => now, presenceMs: 2000 }); }
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "0-collaboration-")); now = 10000;
  identities = new Map([["owner-session", actor("alice", "owner")], ["bob-session", actor("bob")], ["alice-other-session", actor("alice", "owner")], ["viewer-session", actor("reader", "viewer")], ["foreign-session", actor("mallory", "owner", "team-b")]]);
  service = reopen(); await service.register("chat-a", "owner-session");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("authenticated shared resource rooms", () => {
  it("requires authenticated workspace sessions for reads, overview, presence and writes", async () => {
    await expect(service.snapshot("chat-a", "missing")).rejects.toThrow("authenticated team session");
    await expect(service.overview("missing")).rejects.toThrow("authenticated team session");
    await expect(service.snapshot("chat-a", "foreign-session")).rejects.toThrow("does not belong");
    await expect(service.assertWriter("chat-a", "foreign-session")).rejects.toThrow("does not belong");
    await expect(service.heartbeat("chat-a", "bob-session", { typing: true, userId: "alice" })).rejects.toThrow("Invalid presence update");
  });
  it("allows all owner/editor sessions to write directly without exclusive ownership", async () => {
    expect((await service.assertWriter("chat-a", "owner-session")).userId).toBe("alice");
    expect((await service.assertWriter("chat-a", "bob-session")).userId).toBe("bob");
    expect((await reopen().assertWriter("chat-a", "alice-other-session")).userId).toBe("alice");
    expect((await service.snapshot("chat-a", "bob-session")).canWrite).toBe(true);
    expect((await service.snapshot("chat-a", "alice-other-session")).canWrite).toBe(true);
    expect(await service.snapshot("chat-a", "bob-session")).not.toHaveProperty("controller");
    expect(await service.snapshot("chat-a", "bob-session")).not.toHaveProperty("proposals");
    await expect(service.assertWriter("missing", "bob-session")).rejects.toThrow("not found");
  });
  it("lets viewers join/view but denies resource writes and honors current role revocation", async () => {
    expect((await service.heartbeat("chat-a", "viewer-session", { typing: false })).viewer.role).toBe("viewer");
    expect((await service.snapshot("chat-a", "viewer-session")).canWrite).toBe(false);
    await expect(service.assertWriter("chat-a", "viewer-session")).rejects.toThrow("viewers");
    identities.set("bob-session", actor("bob", "viewer"));
    await expect(service.assertWriter("chat-a", "bob-session")).rejects.toThrow("viewers");
    identities.delete("owner-session");
    await expect(service.assertWriter("chat-a", "owner-session")).rejects.toThrow("authenticated");
  });
  it("persists joined member attribution privately without persisting live presence", async () => {
    await service.heartbeat("chat-a", "bob-session", { typing: true });
    const snapshot = await reopen().snapshot("chat-a", "bob-session");
    expect(snapshot.members.map(member => member.userId)).toEqual(["alice", "bob"]);
    expect(snapshot.presence).toEqual([]);
    const path = join(directory, readdirSync(directory).find(name => name.endsWith(".json"))!);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(snapshot)).not.toContain("bob-session");
  });
  it("aggregates presence by user across browser sessions and resource kind without leaking session credentials", async () => {
    await service.heartbeat("chat-a", "owner-session", { typing: false });
    await service.heartbeat("chat-a", "alice-other-session", { typing: true });
    await service.registerRoom("report", "chat-a", "bob-session");
    await service.heartbeatRoom("report", "chat-a", "bob-session", { typing: false });
    await service.registerRoom("workflow", "workflow-a", "viewer-session");
    await service.heartbeatRoom("workflow", "workflow-a", "viewer-session", { typing: false });
    const overview = await service.overview("viewer-session");
    expect(overview.rooms.map(room => [room.kind, room.id])).toEqual([["conversation", "chat-a"], ["report", "chat-a"], ["workflow", "workflow-a"]]);
    expect(overview.rooms[0]?.presence).toEqual([{ userId: "alice", displayName: "ALICE", viewing: true, typing: true, updatedAt: 10000 }]);
    expect(overview.rooms[1]?.presence[0]?.userId).toBe("bob");
    expect(JSON.stringify(overview)).not.toContain("owner-session");
    await service.heartbeat("chat-a", "alice-other-session", { typing: true, viewing: false });
    expect((await service.snapshot("chat-a", "bob-session")).presence[0]?.typing).toBe(false);
  });
  it("expires viewing/typing presence, removes logout and never invents active participants", async () => {
    await service.heartbeat("chat-a", "bob-session", { typing: true });
    identities.delete("bob-session");
    expect((await service.overview("viewer-session")).rooms).toEqual([]);
    await service.heartbeat("chat-a", "owner-session", { typing: true });
    now += 2001;
    expect((await service.snapshot("chat-a", "viewer-session")).presence).toEqual([]);
    expect((await service.overview("viewer-session")).rooms).toEqual([]);
  });
  it("tracks tabs sharing one authenticated cookie independently and aggregates their user presence", async () => {
    const tabA = "e29cc625-63b4-4517-a7a8-08f3e2ae44f0";
    const tabB = "e29cc625-63b4-4517-a7a8-08f3e2ae44f1";
    await service.heartbeat("chat-a", "bob-session", { typing: true, clientId: tabA });
    await service.heartbeat("chat-a", "bob-session", { typing: false, clientId: tabB });
    expect((await service.snapshot("chat-a", "viewer-session")).presence).toEqual([{ userId: "bob", displayName: "BOB", viewing: true, typing: true, updatedAt: now }]);
    await service.heartbeat("chat-a", "bob-session", { typing: false, viewing: false, clientId: tabA });
    expect((await service.snapshot("chat-a", "viewer-session")).presence[0]).toMatchObject({ userId: "bob", typing: false });
    // Legacy clients remain a separate compatible tab slot.
    await service.heartbeat("chat-a", "bob-session", { typing: true });
    await service.heartbeat("chat-a", "bob-session", { typing: false, viewing: false });
    expect((await service.snapshot("chat-a", "viewer-session")).presence[0]).toMatchObject({ userId: "bob", typing: false });
    await service.heartbeat("chat-a", "bob-session", { typing: true, clientId: tabA });
    now += 2001;
    expect((await service.overview("viewer-session")).rooms).toEqual([]);
    await service.heartbeat("chat-a", "bob-session", { typing: true, clientId: tabA });
    await service.heartbeat("chat-a", "bob-session", { typing: true, clientId: tabB });
    identities.delete("bob-session");
    expect((await service.snapshot("chat-a", "viewer-session")).presence).toEqual([]);
  });
  it("rejects invalid tab IDs and bounds active tabs without blocking existing tab refresh or leave", async () => {
    await expect(service.heartbeat("chat-a", "bob-session", { typing: false, clientId: "owner-session" })).rejects.toThrow("Invalid presence update");
    for (let index = 0; index < 512; index++) await service.heartbeat("chat-a", "bob-session", { typing: false, clientId: "00000000-0000-4000-8000-" + String(index).padStart(12, "0") });
    const tab = "00000000-0000-4000-8000-000000000000";
    expect(async () => await service.heartbeat("chat-a", "bob-session", { typing: true, clientId: tab })).not.toThrow();
    await expect(service.heartbeat("chat-a", "bob-session", { typing: false, clientId: "00000000-0000-4000-8000-999999999999" })).rejects.toThrow("active tab limit");
    await service.heartbeat("chat-a", "bob-session", { typing: false, viewing: false, clientId: tab });
    expect(async () => await service.heartbeat("chat-a", "bob-session", { typing: false, clientId: "00000000-0000-4000-8000-999999999999" })).not.toThrow();
  // Exercise real durable writes for every tab; shared-runner fsync can exceed 20s.
  }, 60_000);
  it("migrates prior joined rooms and removes obsolete controller/proposal state", async () => {
    const path = join(directory, readdirSync(directory).find(name => name.endsWith(".json"))!);
    const prior = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, workspaceId: prior.workspaceId, conversations: prior.rooms.map((room: Record<string, unknown>) => ({ ...room, lease: { token: "obsolete" }, proposals: [{ text: "obsolete" }] })) }));
    expect((await reopen().snapshot("chat-a", "owner-session")).members[0]?.userId).toBe("alice");
    await service.heartbeat("chat-a", "bob-session", { typing: false });
    const updated = readFileSync(path, "utf8");
    expect(JSON.parse(updated).schemaVersion).toBe(2);
    expect(updated).not.toContain("obsolete");
  });
  it("fails closed on corrupted workspace storage and live locks, recovers dead writer locks", async () => {
    const path = join(directory, readdirSync(directory).find(name => name.endsWith(".json"))!);
    writeFileSync(path + ".lock", String(process.pid));
    await expect(service.heartbeat("chat-a", "owner-session", { typing: false })).rejects.toThrow("busy");
    writeFileSync(path + ".lock", "2147483647");
    expect((await service.heartbeat("chat-a", "owner-session", { typing: false })).canWrite).toBe(true);
    const saved = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...saved, workspaceId: "foreign-team" }));
    await expect(service.snapshot("chat-a", "owner-session")).rejects.toThrow("Invalid collaboration storage");
    await expect(service.heartbeat("chat-a", "bob-session", { typing: false })).rejects.toThrow("Invalid collaboration storage");
  });
});
