import type { ConsoleMessageInput, ConsoleSessionSnapshot } from "@0/engine/shared";
import { reduceConversation } from "./transcript";

/** A message the person has sent that the server has not shown back yet. */
export interface OptimisticSend {
  id: string;
  sessionId: string;
  text: string;
  attachments?: ConsoleMessageInput["attachments"];
  queued: boolean;
  /** The server has it once it shows this many turns with the same text (or, for a queued one, this many queued messages). */
  expectedTurns: number;
  expectedQueued: number;
}

export const OPTIMISTIC_PREFIX = "optimistic-";
const ACTIVE = ["working", "waiting", "cancelling"];

const turnCount = (snapshot: ConsoleSessionSnapshot, text: string) =>
  reduceConversation(snapshot).filter((turn) => turn.user.text === text).length;

export function createOptimisticSend(shown: ConsoleSessionSnapshot, sessionId: string, input: ConsoleMessageInput): OptimisticSend {
  const queued = input.mode === "queue";
  return {
    id: `${OPTIMISTIC_PREFIX}${Math.random().toString(36).slice(2)}`,
    sessionId,
    text: input.text,
    attachments: input.attachments?.filter((item) => item.kind === "image"),
    queued,
    expectedTurns: turnCount(shown, input.text) + 1,
    expectedQueued: shown.queuedMessages.length + 1,
  };
}

function arrivalCheck(server: ConsoleSessionSnapshot) {
  let counts: Map<string, number> | undefined;
  return (item: OptimisticSend) => {
    // A confirmed queue entry needs no transcript. A queued message may also have started.
    if (item.queued && server.queuedMessages.length >= item.expectedQueued) return true;
    if (!counts) {
      counts = new Map();
      for (const { user } of reduceConversation(server)) {
        counts.set(user.text, (counts.get(user.text) ?? 0) + 1);
      }
    }
    return (counts.get(item.text) ?? 0) >= item.expectedTurns;
  };
}

export function settledSends(server: ConsoleSessionSnapshot, pending: OptimisticSend[]): OptimisticSend[] {
  return pending.filter(arrivalCheck(server));
}

/** The thread as the person expects to see it: their just-sent messages are already there, in place, until the server confirms them. */
export function withOptimisticSends(server: ConsoleSessionSnapshot, sessionId: string, pending: OptimisticSend[]): ConsoleSessionSnapshot {
  const arrived = arrivalCheck(server);
  const waiting = pending.filter((item) => item.sessionId === sessionId && !arrived(item));
  if (!waiting.length) return server;
  const sent = waiting.filter((item) => !item.queued);
  const queued = waiting.filter((item) => item.queued);
  return {
    ...server,
    messages: [
      ...server.messages,
      ...sent.map((item) => ({
        role: "user" as const,
        content: [
          ...(item.text ? [{ type: "text" as const, text: item.text }] : []),
          ...(item.attachments ?? []).flatMap((attachment) => {
            const match = /^data:([^;,]+);base64,(.*)$/s.exec(attachment.value);
            return match ? [{ type: "image" as const, mediaType: match[1], data: match[2], name: attachment.name }] : [];
          }),
        ],
      })),
    ] as ConsoleSessionSnapshot["messages"],
    queuedMessages: [
      ...server.queuedMessages,
      ...queued.map((item) => ({ id: item.id, text: item.text, attachments: item.attachments, createdAt: new Date(0).toISOString() })),
    ],
    // The previous turn's outcome belongs to the previous turn; it must not paint over the new message.
    ...(sent.length ? { lastOutcome: null } : {}),
    session: sent.length && !ACTIVE.includes(server.session.status) ? { ...server.session, status: "working" as const } : server.session,
  };
}
