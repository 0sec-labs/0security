import type { IncomingMessage, ServerResponse } from "node:http";
import { TeamAuth, TeamAuthError, getSessionId } from "./team-auth.js";
import { CollaborationService, type CollaborationEvent } from "./collaboration.js";

const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_PENDING_CHANGES = 32;

/** Local authenticated push transport. Caller must authorize origin and control token first. */
export async function handleTeamPresenceStream(
  req: IncomingMessage, res: ServerResponse, url: URL,
  auth: TeamAuth, collaboration: CollaborationService | undefined,
  options: { keepAliveMs?: number } = {},
): Promise<boolean> {
  if (url.pathname !== "/api/team/events") return false;
  if (req.method !== "GET") throw new TeamAuthError("Use GET for team events.", 405);
  if (!auth.enabled || !collaboration) throw new TeamAuthError("Team mode is not configured.", 404);
  const sessionId = getSessionId(req);
  const original = await auth.resolveSessionId(sessionId);
  if (!sessionId || !original) throw new TeamAuthError("Sign in to this workspace.");
  // Verify the room service belongs to this same authenticated workspace before sending headers.
  const initial = await collaboration.overview(sessionId);
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store",
    "Connection": "keep-alive", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff",
  });
  res.flushHeaders?.();
  let closed = false;
  let blocked = false;
  let pendingPresence: string | undefined;
  const pendingChanges = new Map<string, { kind: string; id: string }>();
  let allChanged = false;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  // Session checks are database reads now, so stream work runs one step at a time, in arrival order.
  let queue: Promise<void> = Promise.resolve();
  const enqueue = (step: () => Promise<void>) => {
    queue = queue.then(() => (closed ? undefined : step())).catch(() => cleanup(false));
  };
  const cleanup = (end: boolean) => {
    if (closed) return;
    closed = true; unsubscribe?.();
    if (timer) clearInterval(timer);
    req.removeListener("aborted", onDisconnect);
    req.socket?.removeListener("close", onDisconnect);
    res.removeListener("close", onDisconnect);
    res.removeListener("error", onDisconnect);
    res.removeListener("drain", onDrain);
    pendingPresence = undefined; pendingChanges.clear();
    if (end && !res.writableEnded && !res.destroyed) res.end();
  };
  const onDisconnect = () => cleanup(false);
  const authorized = async (): Promise<boolean> => {
    const actor = await auth.resolveSessionId(sessionId);
    if (closed) return false;
    if (!actor || actor.workspaceId !== original.workspaceId || actor.userId !== original.userId) { cleanup(true); return false; }
    return true;
  };
  const frame = (event: string, data: unknown): string => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
  const write = async (body: string): Promise<boolean> => {
    if (!(await authorized())) return false;
    if (Buffer.byteLength(body) > MAX_FRAME_BYTES) { cleanup(true); return false; }
    try { blocked = !res.write(body); return !blocked; }
    catch { cleanup(false); return false; }
  };
  const publishPresence = async () => {
    if (!(await authorized())) return;
    let body: string;
    try { body = frame("presence", await collaboration.overview(sessionId)); } catch { cleanup(true); return; }
    if (Buffer.byteLength(body) > MAX_FRAME_BYTES) { cleanup(true); return; }
    if (blocked) pendingPresence = body;
    else await write(body);
  };
  const publishChanged = async (event: Extract<CollaborationEvent, { type: "changed" }>) => {
    if (!(await authorized())) return;
    if (!blocked) { await write(frame("changed", { kind: event.kind, id: event.id })); return; }
    if (allChanged) return;
    pendingChanges.set(event.kind + ":" + event.id, { kind: event.kind, id: event.id });
    if (pendingChanges.size > MAX_PENDING_CHANGES) { pendingChanges.clear(); allChanged = true; }
  };
  const onDrain = () => enqueue(async () => {
    if (!(await authorized())) return;
    blocked = false;
    if (pendingPresence) { const body = pendingPresence; pendingPresence = undefined; if (!(await write(body))) return; }
    if (allChanged) { allChanged = false; await write(frame("changed", { all: true })); return; }
    for (const [key, change] of pendingChanges) { pendingChanges.delete(key); if (!(await write(frame("changed", change)))) return; }
  });
  req.on("aborted", onDisconnect);
  req.socket?.on("close", onDisconnect);
  res.on("close", onDisconnect);
  res.on("error", onDisconnect);
  res.on("drain", onDrain);
  unsubscribe = collaboration.subscribe(event => { if (event.type === "presence") enqueue(publishPresence); else enqueue(() => publishChanged(event)); });
  timer = setInterval(() => enqueue(publishPresence), Math.max(10, Math.min(10000, options.keepAliveMs ?? 10000)));
  timer.unref?.();
  enqueue(() => write(frame("presence", initial)).then(() => undefined));
  return true;
}
