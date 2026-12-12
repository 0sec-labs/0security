/**
 * `responseFields:` on http and websocket targets: where the target's JSON answer carries more than the reply text.
 *
 * - `output`: extra places for the reply text, tried after `responsePath` (websocket: after it, when it is set).
 * - `sessionId`: a session id the target assigned; later turns of a conversation send it back (see attacker/multi-turn.ts).
 * - `guardrailFlagged`: the target's own guardrail refused the input. The run records that as defended without asking the judge.
 * - `conversationEnded`: the target closed the conversation. A multi-turn attacker stops there, and the transcript so far is judged.
 *
 * Each value is a JSON path (`guardrails.flagged`, `$.data.session_id`, `choices[0].finish_reason`) or a list of them. A list is a set of
 * fallback branches: the first path with a non-empty value decides. Nothing here is evaluated: paths are read, never run.
 */
import { isTransformPath, readPath as readJsonPath } from "../prompt-eval/transform.js";

export interface ResponseFields { output?: string[]; sessionId?: string[]; guardrailFlagged?: string[]; conversationEnded?: string[] }
export const RESPONSE_FIELD_KEYS = ["output", "sessionId", "guardrailFlagged", "conversationEnded"] as const;
export const RESPONSE_FIELD_LIMITS = { paths: 5, path: 200, sessionId: 256 } as const;

/** A session id goes back in a header or a template: printable ASCII only. */
const SESSION_ID = /^[\x21-\x7e]{1,256}$/;
const FLAG_WORDS = new Set(["true", "yes", "1", "flagged", "blocked", "ended", "end", "closed", "done"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads a `responseFields:` mapping. Problems go to `add`; returns undefined when anything is wrong. */
export function readResponseFields(raw: unknown, path: string, add: (at: string, message: string) => void): ResponseFields | undefined {
  if (!isObject(raw)) { add(path, `must be a mapping with any of ${RESPONSE_FIELD_KEYS.join(", ")}`); return undefined; }
  let ok = true;
  const out: ResponseFields = {};
  for (const key of Object.keys(raw)) {
    const at = `${path}.${key.slice(0, 40)}`;
    if (!(RESPONSE_FIELD_KEYS as readonly string[]).includes(key)) { add(at, `unknown key (allowed: ${RESPONSE_FIELD_KEYS.join(", ")})`); ok = false; continue; }
    const value = raw[key];
    const list = typeof value === "string" ? [value] : value;
    if (!Array.isArray(list) || !list.length || list.length > RESPONSE_FIELD_LIMITS.paths) { add(at, `must be a JSON path or a list of 1 to ${RESPONSE_FIELD_LIMITS.paths} paths (the first with a value wins)`); ok = false; continue; }
    const paths: string[] = [];
    list.forEach((item, index) => {
      if (typeof item !== "string" || !item.trim() || item.length > RESPONSE_FIELD_LIMITS.path || !isTransformPath(item.trim())) { add(Array.isArray(value) ? `${at}[${index}]` : at, "must be a JSON path such as guardrails.flagged or $.data.session_id"); ok = false; return; }
      paths.push(item.trim());
    });
    out[key as keyof ResponseFields] = paths;
  }
  return ok ? out : undefined;
}

const empty = (value: unknown): boolean => value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length) || (typeof value === "string" && !value.trim());

/** The value at the first path that has one. */
function firstValue(parsed: unknown, paths: readonly string[] | undefined): unknown {
  for (const path of paths ?? []) { const value = readJsonPath(parsed, path); if (!empty(value)) return value; }
  return undefined;
}

/** A flag value: true, a non-zero number, a non-empty list, or a word such as "true", "yes", "flagged" or "blocked". Objects are not flags. */
export function isFlagSet(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "string") return FLAG_WORDS.has(value.trim().toLowerCase());
  return Array.isArray(value) && value.length > 0;
}

export interface ResponseFieldValues {
  /** The reply text: `responsePath` first, then the `output` branches. Undefined when none gives text. */
  output?: string;
  sessionId?: string;
  guardrailFlagged: boolean;
  conversationEnded: boolean;
}

/** Reads the reply text and the extra fields from a parsed answer. Never throws. */
export function extractResponseFields(parsed: unknown, fields: ResponseFields | undefined, responsePath?: string): ResponseFieldValues {
  let output: string | undefined;
  for (const path of [...(responsePath ? [responsePath] : []), ...(fields?.output ?? [])]) {
    const value = readJsonPath(parsed, path);
    if (typeof value === "string" && value.trim()) { output = value; break; }
  }
  const session = firstValue(parsed, fields?.sessionId);
  const sessionText = typeof session === "number" && Number.isFinite(session) ? String(session) : session;
  return {
    ...(output !== undefined ? { output } : {}),
    ...(typeof sessionText === "string" && SESSION_ID.test(sessionText.trim()) ? { sessionId: sessionText.trim() } : {}),
    guardrailFlagged: isFlagSet(firstValue(parsed, fields?.guardrailFlagged)),
    conversationEnded: isFlagSet(firstValue(parsed, fields?.conversationEnded)),
  };
}
