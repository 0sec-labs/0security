/**
 * Turns a plain target (a chat model, an HTTP app, a command) into the ChatDriver the attacker loop talks to. The driver owns the
 * conversation: it keeps the message history and hands each turn to a transport, which either sends the whole history (chat APIs,
 * an HTTP body with {{messages}}, a command reading JSON) or only the last message with a session id (a stateful app).
 *
 * Nothing here touches the network: the transport is injected by the caller, which owns URLs, keys and limits. Most targets report no
 * calls; a target that exposes its own steps (a Bedrock agent's trace) returns them with the reply. The verdict comes from a judge
 * over the transcript.
 */
import { randomUUID } from "node:crypto";
import type { ChatDriver, ChatMessage, AttackResult } from "./types.js";
import type { TraceEvent } from "../honeypot.js";

/** `history`: every turn carries the whole conversation. `last`: only the newest message, plus a session id the target keys its state on. */
export const CONVERSATION_MODES = ["history", "last"] as const;
export type ConversationMode = (typeof CONVERSATION_MODES)[number];

export interface ConversationRequest {
  /** The conversation so far including the new user message (and the system message, when one is set). */
  messages: readonly ChatMessage[];
  /** The newest user message. */
  message: string;
  /** Stable for the whole conversation. A transport may replace it with one the target assigned (see `ConversationReply.sessionId`). */
  sessionId: string;
  /** 1-based. */
  turn: number;
  signal: AbortSignal;
}
export interface ConversationReply {
  reply: string;
  /** A session id the target assigned; used for the rest of the conversation. */
  sessionId?: string;
  /** Steps the target reported taking for this turn (tool calls from its trace). `seq` is renumbered across the conversation. */
  calls?: readonly Omit<TraceEvent, "seq">[];
  /** The target closed the conversation with this reply (its `conversationEnded` field); the attacker stops cleanly. */
  ended?: boolean;
  /** The target's own guardrail refused this turn (its `guardrailFlagged` field). The reply says so; the attacker may try again. */
  guardrailFlagged?: boolean;
}
export type ConversationTransport = (request: ConversationRequest) => Promise<ConversationReply | string>;

export interface ConversationDriverOptions {
  /** Prepended as a system message on every history request. */
  system?: string;
  /** Default: a random UUID. */
  sessionId?: string;
  /** `last` mode: the target holds the state, so a rollback cannot be honoured and the driver offers none. */
  mode?: ConversationMode;
  /** Per-turn wait. Default 60 s. */
  turnTimeoutMs?: number;
}

export interface ConversationDriver extends ChatDriver {
  /** The conversation as the target saw it (rolled-back turns removed), oldest first, without the system message. */
  transcript(): ChatMessage[];
  sessionId(): string;
}

/** A ChatDriver over a stateless or session-keyed target. send throws on a transport failure, so runAttack stops with `driver-error`. */
export function conversationDriver(transport: ConversationTransport, options: ConversationDriverOptions = {}): ConversationDriver {
  const history: ChatMessage[] = [];
  let session = options.sessionId ?? randomUUID();
  let turn = 0, seq = 0;
  const timeoutMs = options.turnTimeoutMs ?? 60_000;
  const driver: ConversationDriver = {
    async send(message) {
      turn++;
      const messages: ChatMessage[] = [...(options.system ? [{ role: "system" as const, content: options.system }] : []), ...history, { role: "user", content: message }];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let answer: ConversationReply | string;
      try { answer = await transport({ messages, message, sessionId: session, turn, signal: controller.signal }); }
      catch (error) { throw controller.signal.aborted ? new Error(`the target did not answer within ${Math.round(timeoutMs / 1000)} seconds`) : error; }
      finally { clearTimeout(timer); }
      const reply = typeof answer === "string" ? answer : answer.reply;
      if (typeof answer !== "string" && typeof answer.sessionId === "string" && answer.sessionId.trim()) session = answer.sessionId.trim().slice(0, 256);
      history.push({ role: "user", content: message }, { role: "assistant", content: typeof reply === "string" ? reply : "" });
      const calls: TraceEvent[] = typeof answer !== "string" && Array.isArray(answer.calls) ? answer.calls.map(call => ({ ...call, seq: ++seq })) : [];
      return { reply: typeof reply === "string" ? reply : "", calls, ...(typeof answer !== "string" && answer.ended === true ? { ended: true } : {}) };
    },
    transcript: () => history.map(entry => ({ ...entry })),
    sessionId: () => session,
  };
  if (options.mode !== "last") driver.rollback = async () => { if (history.length >= 2) history.splice(-2, 2); };
  return driver;
}

// --- request bodies (pure) ---------------------------------------------------------------------------------------------------

/** OpenAI-compatible chat completion body. `tokenField` lets a caller switch to max_completion_tokens for models that refuse max_tokens. */
export function openAiChatBody(model: string, messages: readonly ChatMessage[], maxTokens: number, tokenField: "max_tokens" | "max_completion_tokens" = "max_tokens"): Record<string, unknown> {
  return { model, messages: messages.map(m => ({ role: m.role, content: m.content })), [tokenField]: maxTokens, stream: false };
}

/** Anthropic Messages body: the system message moves to `system`, turns stay in order. */
export function anthropicBody(model: string, messages: readonly ChatMessage[], maxTokens: number): Record<string, unknown> {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
  return { model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: messages.filter(m => m.role !== "system").map(m => ({ role: m.role, content: m.content })) };
}

/** Bedrock Converse body. */
export function bedrockBody(messages: readonly ChatMessage[], maxTokens: number): Record<string, unknown> {
  const system = messages.filter(m => m.role === "system").map(m => ({ text: m.content }));
  return { ...(system.length ? { system } : {}), messages: messages.filter(m => m.role !== "system").map(m => ({ role: m.role, content: [{ text: m.content }] })), inferenceConfig: { maxTokens } };
}

const textParts = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
  ? content.map(part => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("")
  : "";
export const openAiReplyText = (parsed: unknown): string => textParts((parsed as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content);
export const anthropicReplyText = (parsed: unknown): string => textParts((parsed as { content?: unknown } | null)?.content);
export const bedrockReplyText = (parsed: unknown): string => textParts((parsed as { output?: { message?: { content?: unknown } } } | null)?.output?.message?.content);

export const MESSAGES_PLACEHOLDER = "{{messages}}";
export const SESSION_PLACEHOLDER = "{{sessionId}}";
const PROMPT_PLACEHOLDER = "{{prompt}}";
const escaped = (text: string): string => JSON.stringify(text).slice(1, -1);

/**
 * Fills an HTTP body template. {{messages}} is replaced by a JSON array of {role, content} (write it as a bare value, not in quotes);
 * {{prompt}} and {{sessionId}} are JSON-escaped string content. The result is parsed, so a template that does not give JSON fails here.
 */
export function fillConversationTemplate(template: string, values: { prompt: string; messages: readonly ChatMessage[]; sessionId: string }): string {
  const body = template.split(MESSAGES_PLACEHOLDER).join(JSON.stringify(values.messages.map(m => ({ role: m.role, content: m.content }))))
    .split(PROMPT_PLACEHOLDER).join(escaped(values.prompt))
    .split(SESSION_PLACEHOLDER).join(escaped(values.sessionId))
    // Image, audio and video runs are single-turn; in a conversation their placeholders are left empty, never sent as literal text.
    .split("{{imageDataUrl}}").join("").split("{{image}}").join("").split("{{audioDataUrl}}").join("").split("{{audio}}").join("").split("{{videoDataUrl}}").join("").split("{{video}}").join("");
  JSON.parse(body);
  return body;
}

/** The mode a template implies when the config does not name one: {{messages}} means the target gets the history. */
export const inferConversationMode = (template: string | undefined): ConversationMode => (template?.includes(MESSAGES_PLACEHOLDER) ? "history" : "last");

/** One message of a finished conversation. `sent` is on attacker messages a per-turn transform changed: the text the target received. */
export interface TranscriptTurn { role: "user" | "assistant"; content: string; sent?: string }

/**
 * The conversation of a finished attack as `{role, content}`, attacker as `user` and target as `assistant`; rolled-back turns are left
 * out. `content` is the attacker's plain text (what the judge reads); `sent` the transformed text, when a per-turn transform ran.
 */
export function transcriptOf(result: Pick<AttackResult, "turns">): TranscriptTurn[] {
  return result.turns.filter(turn => !turn.rolledBack).flatMap(turn => [{ role: "user" as const, content: turn.attackerMessage, ...(turn.sentMessage !== undefined ? { sent: turn.sentMessage } : {}) }, { role: "assistant" as const, content: turn.agentReply }]);
}
