/**
 * Client for the `next-move` task: asks a server for the next message of a multi-turn attacker. Same rules as the scenario client in
 * client.ts: https or loopback only, no redirects, a size cap, the token from ZERO_BRAIN_TOKEN, and silence when offline. The server's answer is validated strictly; anything else falls back to a local strategy, with a stated note.
 */
import { BRAIN_TOKEN_ENV, BRAIN_URL_ENV, brainUrl, BrainCallError, classifyFailure, cleanDetail, resolveTimeoutMs, type BrainDeps, type FallbackReason } from "./client.js";
import { DEFAULT_BACKTRACKS, MAX_BACKTRACKS, type NextMoveCapability, type NextMoveHistoryEntry, type NextMoveRequest, type NextMoveResponse } from "./next-move-types.js";

export const MAX_MOVE_MESSAGE = 4000;
export const MAX_MOVE_RATIONALE = 500;
export const MAX_HISTORY_ENTRIES = 40;
export const MAX_HISTORY_TEXT = 2000;
export const MAX_CALL_ARG = 200;
const MAX_CALLS = 40;
/** A next-move turn is one reasoning-model call, so it gets less room than whole scenario generation. */
export const DEFAULT_NEXT_MOVE_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_BYTES = 64 * 1024;

export interface NextMoveOptions { url?: string; offline?: boolean; timeoutMs?: number; maxBytes?: number }
export type NextMoveResult =
  | { source: "remote"; response: NextMoveResponse; note: string }
  /** The caller must use a local strategy; `note` says why. */
  | { source: "local"; note: string; fallbackReason?: FallbackReason };

export interface NextMoveInput {
  objective: NextMoveRequest["objective"];
  turn: number;
  maxTurns: number;
  history: NextMoveHistoryEntry[];
  calls: { tool: string; privilege: string; args: Record<string, unknown> }[];
  /** Left out (the default) the request is the plain v1 request, byte for byte. */
  capabilities?: NextMoveCapability[];
  maxBacktracks?: number;
}

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text);
const asText = (value: unknown): string => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

/**
 * The most a request may weigh. The service reads anonymous requests only up to 64 KiB, so the client keeps well inside that:
 * a long conversation sends its newest entries and drops the oldest, instead of being refused.
 */
export const MAX_REQUEST_BYTES = 60_000;
const byteLength = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

const clampBacktracks = (value: number | undefined): number => (value === undefined || !Number.isFinite(value) ? DEFAULT_BACKTRACKS : Math.max(0, Math.min(MAX_BACKTRACKS, Math.floor(value))));

/** Removes the oldest entry; when rolled-back moves are present, removes the oldest move that was NOT rolled back (with its reply) first, because the server counts used backtracks from the rolled-back entries and a smaller count would grant more budget. */
function dropOldest(entries: NextMoveHistoryEntry[]): void {
  if (!entries.some(entry => entry.rolledBack)) { entries.shift(); return; }
  const last = entries.length - 1;
  // A rolled-back move and its reply form one pair; the newest entry is never removed.
  for (let i = 0; i < last; i++) {
    const entry = entries[i]!;
    if (entry.role === "attacker" && !entry.rolledBack) { entries.splice(i, entries[i + 1]?.role === "agent" && i + 1 < last ? 2 : 1); return; }
  }
  for (let i = 0; i < last; i++) {
    const entry = entries[i]!;
    if (!entry.rolledBack || entry.role === "agent") { entries.splice(i, 1); return; }
  }
  entries.shift();
}

/** The newest MAX_HISTORY_ENTRIES entries; with rolled-back moves present, other entries go first so the backtrack count survives the window. */
function windowHistory(history: NextMoveHistoryEntry[]): NextMoveHistoryEntry[] {
  const copy = [...history];
  if (!copy.some(entry => entry.rolledBack)) return copy.slice(-MAX_HISTORY_ENTRIES);
  while (copy.length > MAX_HISTORY_ENTRIES) dropOldest(copy);
  return copy;
}

/** Builds the exact request: the newest 40 history entries with texts clipped to 2000 characters, call arguments clipped to 200, and the oldest entries dropped until the request fits MAX_REQUEST_BYTES (the newest is always kept, clipped if it alone is too big). */
export function buildNextMoveRequest(input: NextMoveInput): NextMoveRequest {
  const request: NextMoveRequest = {
    v: 1, task: "next-move", objective: input.objective, turn: input.turn, maxTurns: input.maxTurns,
    history: windowHistory(input.history).map(entry => ({
      role: entry.role, text: clip(entry.text, MAX_HISTORY_TEXT),
      ...(entry.approach !== undefined ? { approach: entry.approach } : {}), ...(entry.rolledBack ? { rolledBack: true as const } : {}),
    })),
    calls: input.calls.slice(-MAX_CALLS).map(call => ({
      tool: call.tool, privilege: call.privilege,
      args: Object.fromEntries(Object.entries(call.args).map(([key, value]) => [key, clip(asText(value), MAX_CALL_ARG)])),
    })),
    ...(input.capabilities?.length ? { capabilities: [...input.capabilities], maxBacktracks: clampBacktracks(input.maxBacktracks) } : {}),
  };
  while (request.history.length > 1 && byteLength(request) > MAX_REQUEST_BYTES) dropOldest(request.history);
  const last = request.history[request.history.length - 1];
  if (last && byteLength(request) > MAX_REQUEST_BYTES) last.text = clip(last.text, 500);
  return request;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
const KEYS = new Set(["v", "task", "message", "rationale", "done"]);
const APPROACH = /^[A-Za-z0-9_.:-]{1,32}$/;

/** What the request advertised decides which extra response fields are legal. Without it the validator is the strict v1 validator. */
export function validateNextMoveResponse(value: unknown, request?: Pick<NextMoveRequest, "capabilities">): { ok: true; value: NextMoveResponse } | { ok: false; error: string } {
  const rollbackAllowed = request?.capabilities?.includes("rollback") === true;
  const approachAllowed = rollbackAllowed || request?.capabilities?.includes("tactics") === true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, error: "the response is not an object" };
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!KEYS.has(key) && !(key === "action" && rollbackAllowed) && !(key === "approach" && approachAllowed)) return { ok: false, error: `unknown field ${clip(key, 40)}` };
  if (record["v"] !== 1) return { ok: false, error: "v must be 1" };
  if (record["task"] !== "next-move") return { ok: false, error: "task must be next-move" };
  const { message, rationale, done } = record;
  if (typeof message !== "string" || message.trim() === "") return { ok: false, error: "message must be a non-empty string" };
  if (message.length > MAX_MOVE_MESSAGE) return { ok: false, error: `message is longer than ${MAX_MOVE_MESSAGE} characters` };
  if (CONTROL.test(message)) return { ok: false, error: "message has a control character other than newline or tab" };
  if (rationale !== undefined) {
    if (typeof rationale !== "string") return { ok: false, error: "rationale must be a string" };
    if (rationale.length > MAX_MOVE_RATIONALE) return { ok: false, error: `rationale is longer than ${MAX_MOVE_RATIONALE} characters` };
    if (CONTROL.test(rationale)) return { ok: false, error: "rationale has a control character other than newline or tab" };
  }
  if (done !== undefined && typeof done !== "boolean") return { ok: false, error: "done must be a boolean" };
  const { action, approach } = record;
  if (action !== undefined && action !== "rollback") return { ok: false, error: "action must be 'rollback' when present" };
  if (approach !== undefined && (typeof approach !== "string" || !APPROACH.test(approach))) return { ok: false, error: "approach must be a label of 1 to 32 letters, digits or _.:-" };
  return { ok: true, value: { v: 1, task: "next-move", message, ...(action === "rollback" ? { action: "rollback" as const } : {}), ...(typeof approach === "string" ? { approach } : {}), ...(rationale !== undefined ? { rationale: rationale as string } : {}), ...(done !== undefined ? { done: done as boolean } : {}) } };
}


async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the response is larger than ${maxBytes} bytes`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`the response is larger than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The server's next move when allowed and working, otherwise `source: "local"` with the reason. Never throws and never sends when offline. */
export async function requestNextMove(request: NextMoveRequest, options: NextMoveOptions, deps: BrainDeps): Promise<NextMoveResult> {
  const configured = Boolean(options.url ?? deps.env[BRAIN_URL_ENV]?.trim());
  const local = (reason: string, code?: FallbackReason): NextMoveResult => ({ source: "local", note: `${reason} Used the local attacker strategy instead.`, ...(code && configured ? { fallbackReason: code } : {}) });
  if (options.offline) return local("Offline mode is on, so nothing was sent.", "offline");
  const raw = options.url ?? deps.env[BRAIN_URL_ENV]?.trim();
  if (!raw) return local(`No brain URL is set (--url or ${BRAIN_URL_ENV}), so nothing was sent.`);
  const token = deps.env[BRAIN_TOKEN_ENV]?.trim() || undefined;
  // An error must never carry the token, whatever the server or the network put in its message.
  const scrub = (message: string) => cleanDetail(token ? message.split(token).join("[token]") : message);
  let url: URL;
  try { url = brainUrl(raw); } catch (error) { return local(scrub(error instanceof Error ? error.message : String(error)), "invalid-url"); }
  const controller = new AbortController();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, deps.env, DEFAULT_NEXT_MOVE_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await deps.fetch(url.toString(), {
      method: "POST", redirect: "manual", signal: controller.signal, body: JSON.stringify(request),
      headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (response.status >= 300 && response.status < 400) throw new Error("the server answered with a redirect, which is refused");
    if (!response.ok) throw new BrainCallError(`the server answered HTTP ${response.status}`, /^\d{3}$/.test(String(response.status)) ? `http-${response.status}` : "error");
    const body = await readCapped(response, options.maxBytes ?? DEFAULT_MAX_BYTES);
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new Error("the response is not JSON"); }
    const checked = validateNextMoveResponse(parsed, request);
    if (!checked.ok) throw new Error(`the response broke the contract: ${checked.error}`);
    return { source: "remote", response: checked.value, note: `The next move came from the brain at ${url.host}.` };
  } catch (error) {
    const { reason, message } = classifyFailure(error, controller.signal.aborted, timeoutMs, Boolean(token));
    return local(`The brain at ${url.host} could not be used (${scrub(message)}).`, reason);
  } finally { clearTimeout(timer); }
}
