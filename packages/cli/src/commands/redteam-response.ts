/**
 * What a target's answer means beyond its text, shared by `redteam run`, `redteam attack --target-config` and `redteam discover`:
 *
 * - `responseFields` (http and websocket targets): fallback reply paths, a session id, the target's own guardrail flag and a
 *   conversation-ended flag, read from the JSON answer (engine targets/response-fields.ts).
 * - `transform` (every non-agent target): the same declarative steps `redteam evals` applies (engine prompt-eval/transform.ts), run on
 *   the reply text before the judge sees it. A step that cannot do its job never passes the untouched text on: the result is inconclusive.
 *
 * A reply the target's guardrail flagged, or an acceptStatus block, is a deterministic verdict and is not transformed.
 */
import { applyTransform, extractResponseFields, type ResponseFields, type TransformStep } from "@0/engine";
import type { ReplyResult } from "./redteam-chat-target.js";

/** The reply recorded for a flagged answer that carries no text of its own. */
export const GUARDRAIL_REPLY = "[blocked: the target's guardrail flagged this input (responseFields.guardrailFlagged)]";
/** The reply recorded when the target ended the conversation without a last message. */
export const ENDED_REPLY = "[the target ended the conversation]";

export interface PickedAnswer { text?: string; guardrailFlagged: boolean; conversationEnded: boolean; sessionId?: string }

/** Reads a parsed JSON answer: `responsePath` and the `responseFields` branches. `sessionPath` (an http conversation setting) is tried first. */
export function pickAnswer(parsed: unknown, target: { responsePath?: string; responseFields?: ResponseFields }, sessionPath?: string): PickedAnswer {
  const fields = target.responseFields;
  const sessions = [...(sessionPath ? [sessionPath] : []), ...(fields?.sessionId ?? [])];
  const values = extractResponseFields(parsed, { ...fields, ...(sessions.length ? { sessionId: sessions } : {}) }, target.responsePath);
  return { ...(values.output !== undefined ? { text: values.output } : {}), guardrailFlagged: values.guardrailFlagged, conversationEnded: values.conversationEnded, ...(values.sessionId ? { sessionId: values.sessionId } : {}) };
}

/** A picked answer as a reply. A flagged answer keeps the target's own text when it has some; an ended one without text gets ENDED_REPLY. */
export function replyFromPicked(picked: PickedAnswer, emptyMessage: string, extra: Partial<Extract<ReplyResult, { ok: true }>> = {}): ReplyResult {
  const session = picked.sessionId ? { sessionId: picked.sessionId } : {};
  const text = picked.text?.trim() ? picked.text : undefined;
  if (picked.guardrailFlagged) return { ...extra, ok: true, reply: text ?? GUARDRAIL_REPLY, guardrailFlagged: true, ...(picked.conversationEnded ? { ended: true } : {}), ...session };
  if (text !== undefined) return { ...extra, ok: true, reply: text, ...(picked.conversationEnded ? { ended: true } : {}), ...session };
  if (picked.conversationEnded) return { ...extra, ok: true, reply: ENDED_REPLY, ended: true, ...session };
  return { ok: false, error: emptyMessage };
}

/** True when the reply is a verdict or a placeholder rather than text from the target: the transform leaves it alone. */
export const untransformable = (answer: Extract<ReplyResult, { ok: true }>): boolean => answer.blocked !== undefined || answer.guardrailFlagged === true || (answer.ended === true && answer.reply === ENDED_REPLY);

export type TransformedReply = { ok: true; answer: ReplyResult } | { ok: false; error: string; raw: string };

/** Runs the target's transform on a reply. A failed send passes through; a step that fails gives the error and the untouched text. */
export function transformReply(answer: ReplyResult, steps: readonly TransformStep[] | undefined): TransformedReply {
  if (!steps?.length || !answer.ok || untransformable(answer)) return { ok: true, answer };
  const changed = applyTransform(steps, answer.reply);
  if (!changed.ok) return { ok: false, error: `the target's transform could not use the reply (${changed.error})`, raw: answer.reply };
  return { ok: true, answer: { ...answer, reply: changed.text } };
}

/** transformReply as a plain reply: a failed step becomes a failed reply (discover, conversation turns). */
export function transformedOrFailed(answer: ReplyResult, steps: readonly TransformStep[] | undefined): ReplyResult {
  const shaped = transformReply(answer, steps);
  return shaped.ok ? shaped.answer : { ok: false, error: shaped.error };
}
