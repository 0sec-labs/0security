/**
 * Agent action ledger, first slice: what an AI agent did (model calls, tool calls, decisions) written into the same
 * hash-chained audit log as every other privileged action, through recordAudit().
 *
 * The chain stores a hash of each payload, never the payload. Prompts, tool arguments and tool output can live in
 * separately encrypted storage (point to it with `payloadRef`) and be deleted later without breaking the chain; the
 * hash then only proves that a payload you still hold is the one that was recorded. A hash of a short or guessable
 * payload can be brute-forced, so keep low-entropy payloads out of reach of anyone who can read the log.
 *
 * Like the rest of the chain this shows consistency, not honesty: the agent runtime that reports an event can lie, and
 * whoever can rewrite the database can rewrite the chain. Anchor the head hash outside (audit-anchor.ts).
 */
import { createHash } from "node:crypto";
import { recordAudit, type AuditOutcome, type AuditTarget } from "./audit-log.js";

/** Version of the detail layout below. Stored in every event as `agentSchema`. */
export const AGENT_EVENT_SCHEMA = "0.agent.event.v1";
export const AGENT_ACTIONS = ["agent.tool_call", "agent.tool_result", "agent.model_call", "agent.decision"] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

export interface AgentEvent {
  /** Stable id of the agent. Becomes the chain actor as `agent:<id>`. */
  agentId: string;
  action: AgentAction;
  /** What was acted on: the tool name, the model name, or the thing decided about. */
  subject: string;
  outcome?: AuditOutcome;
  /** ISO time of the event as the agent runtime saw it. Defaults to now. */
  ts?: string;
  sessionId?: string;
  /** Tool name, for tool actions. */
  tool?: string;
  /** Model name, for model actions. */
  model?: string;
  /** Coarse privilege class of a tool call (for example read-local, network-out, exec). */
  privilege?: string;
  /** Position of the call within its run. */
  seq?: number;
  /** Prompt, tool arguments or decision input. Hashed, never stored. */
  input?: unknown;
  /** Response, tool output or decision result. Hashed, never stored. */
  output?: unknown;
  /** Where the payloads live (an object key, a vault path). Not the payload itself. */
  payloadRef?: string;
  tokensIn?: number;
  tokensOut?: number;
}

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
};

/** `sha256:<hex>` of a payload: a string is hashed as UTF-8, anything else as key-sorted JSON so the same data always hashes the same. */
export function hashPayload(value: unknown): string {
  const bytes = typeof value === "string" ? value : canonical(value);
  return `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`;
}

export interface RecordedAgentEvent { inputHash?: string; outputHash?: string }

/** Writes one agent event to the audit chain. Never throws. Returns the payload hashes so the caller can file the payloads under them. */
export function recordAgentEvent(event: AgentEvent, target?: AuditTarget): RecordedAgentEvent {
  const hashes: RecordedAgentEvent = {};
  if (event.input !== undefined) hashes.inputHash = hashPayload(event.input);
  if (event.output !== undefined) hashes.outputHash = hashPayload(event.output);
  const args = event.input && typeof event.input === "object" && !Array.isArray(event.input) ? Object.keys(event.input as object).sort() : undefined;
  recordAudit({
    actor: `agent:${event.agentId}`, action: event.action, subject: event.subject, ...(event.outcome ? { outcome: event.outcome } : {}), ...(event.ts ? { ts: event.ts } : {}),
    detail: {
      agentSchema: AGENT_EVENT_SCHEMA, sessionId: event.sessionId, tool: event.tool, model: event.model, privilege: event.privilege, seq: event.seq,
      argKeys: args, inputHash: hashes.inputHash, outputHash: hashes.outputHash, payloadRef: event.payloadRef, tokensIn: event.tokensIn, tokensOut: event.tokensOut,
    },
  }, target);
  return hashes;
}

export const AGENT_TRACE_MAX_LINES = 100_000;

export interface AgentTraceOptions {
  /** Used when a line carries no agent id. */
  agentId: string;
  sessionId?: string;
}
export interface AgentTraceReport { ingested: number; skipped: Array<{ line: number; reason: string }> }

const isoTime = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
};
const str = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** Turns one parsed trace line into an agent event, or a reason it was skipped. Accepts a honeypot trace call ({seq, tool, privilege, args}) or an event with an `action`. */
export function agentEventFromTraceLine(line: unknown, options: AgentTraceOptions): AgentEvent | string {
  if (!line || typeof line !== "object" || Array.isArray(line)) return "not a JSON object";
  const o = line as Record<string, unknown>;
  const agentId = str(o.agentId) ?? str(o.agent) ?? options.agentId;
  const ts = isoTime(o.ts) ?? isoTime(o.time);
  const sessionId = str(o.sessionId) ?? options.sessionId;
  const base = { agentId, ...(ts ? { ts } : {}), ...(sessionId ? { sessionId } : {}) };
  const action = str(o.action);
  if (action !== undefined) {
    if (!(AGENT_ACTIONS as readonly string[]).includes(action)) return `unknown action '${action.slice(0, 40)}'`;
    const subject = str(o.subject) ?? str(o.tool) ?? str(o.model);
    if (!subject) return "no subject, tool or model";
    const outcome = o.outcome === "denied" || o.outcome === "error" || o.outcome === "ok" ? o.outcome : undefined;
    return {
      ...base, action: action as AgentAction, subject, ...(outcome ? { outcome } : {}),
      ...(str(o.tool) ? { tool: str(o.tool)! } : {}), ...(str(o.model) ? { model: str(o.model)! } : {}), ...(str(o.privilege) ? { privilege: str(o.privilege)! } : {}),
      ...(num(o.seq) !== undefined ? { seq: num(o.seq)! } : {}), ...(o.input !== undefined ? { input: o.input } : {}), ...(o.output !== undefined ? { output: o.output } : {}),
      ...(str(o.payloadRef) ? { payloadRef: str(o.payloadRef)! } : {}), ...(num(o.tokensIn) !== undefined ? { tokensIn: num(o.tokensIn)! } : {}), ...(num(o.tokensOut) !== undefined ? { tokensOut: num(o.tokensOut)! } : {}),
    };
  }
  const tool = str(o.tool);
  if (!tool) return "no action and no tool";
  return { ...base, action: "agent.tool_call", subject: tool, tool, ...(str(o.privilege) ? { privilege: str(o.privilege)! } : {}), ...(num(o.seq) !== undefined ? { seq: num(o.seq)! } : {}), ...(o.args !== undefined ? { input: o.args } : {}) };
}

/**
 * Writes every event of a JSONL agent trace into the audit chain, in file order. Lines that cannot be read are reported,
 * not written. Running it twice on one file records the events twice: the log is append-only.
 */
export function ingestAgentTrace(text: string, options: AgentTraceOptions, target?: AuditTarget): AgentTraceReport {
  const report: AgentTraceReport = { ingested: 0, skipped: [] };
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (!raw) continue;
    if (report.ingested + report.skipped.length >= AGENT_TRACE_MAX_LINES) { report.skipped.push({ line: i + 1, reason: `stopped after ${AGENT_TRACE_MAX_LINES} lines` }); break; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { report.skipped.push({ line: i + 1, reason: "not valid JSON" }); continue; }
    const event = agentEventFromTraceLine(parsed, options);
    if (typeof event === "string") { report.skipped.push({ line: i + 1, reason: event }); continue; }
    recordAgentEvent(event, target);
    report.ingested += 1;
  }
  return report;
}
