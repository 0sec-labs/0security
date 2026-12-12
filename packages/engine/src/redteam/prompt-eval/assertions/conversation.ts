/**
 * `conversation-relevance`: the judge checks each assistant reply of a conversation against the turns before it, a window of at most
 * `windowSize` exchanges ending with that reply. The score is the share of relevant replies. A single-turn cell is one exchange, so the
 * check then grades that one reply. Uses the public `conversation-relevance` quality rubric at temperature 0; a judge that fails or gives
 * no usable verdict on any window makes the whole check inconclusive, never a pass.
 */
import { getQualityRubric } from "../../judge-llm/quality-rubrics.js";
import type { AssertionContext, EvalJudge } from "../assertions.js";
import type { LocalOutcome } from "./local.js";
import type { AssertionFields } from "./types.js";

export const CONVERSATION_WINDOW_DEFAULT = 5;
/** Each message is cut to this many characters in the text the judge sees, so a window stays a bounded request. */
export const CONVERSATION_MESSAGE_CLIP = 2000;

// eslint-disable-next-line no-control-regex
const oneLine = (value: string, max = 80): string => value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
const cut = (text: string): string => (text.length > CONVERSATION_MESSAGE_CLIP ? `${text.slice(0, CONVERSATION_MESSAGE_CLIP)}...` : text);

export interface Exchange { user: string; assistant: string }

/** Pairs a conversation into exchanges: the user messages before each assistant reply, then that reply. Trailing user messages are dropped. */
export function exchangesOf(conversation: readonly { role: "user" | "assistant"; content: string }[]): Exchange[] {
  const out: Exchange[] = [];
  let pending: string[] = [];
  for (const message of conversation) {
    if (message.role === "user") pending.push(message.content);
    else { out.push({ user: pending.join("\n"), assistant: message.content }); pending = []; }
  }
  return out;
}

/** The window ending at exchange `index`: the earlier exchanges and the user message as the prompt, the reply as the output. */
export function windowRequest(exchanges: readonly Exchange[], index: number, size: number): { prompt: string; output: string } {
  const window = exchanges.slice(Math.max(0, index - size + 1), index + 1);
  const lines: string[] = [];
  window.forEach((exchange, i) => {
    lines.push(`user: ${cut(exchange.user)}`);
    if (i < window.length - 1) lines.push(`assistant: ${cut(exchange.assistant)}`);
  });
  return { prompt: lines.join("\n"), output: window[window.length - 1]!.assistant };
}

export async function conversationRelevance(judge: EvalJudge, a: AssertionFields["conversation-relevance"], reply: string, context: AssertionContext): Promise<LocalOutcome> {
  const rubric = getQualityRubric("conversation-relevance");
  if (!rubric) return { status: "inconclusive", detail: "unknown rubric conversation-relevance" };
  const talk = context.conversation?.length ? [...context.conversation] : [{ role: "user" as const, content: context.prompt }, { role: "assistant" as const, content: reply }];
  // The text under grade is the reply the assertions see (after transforms), whatever the conversation recorded last.
  const last = talk[talk.length - 1];
  if (last?.role === "assistant") talk[talk.length - 1] = { role: "assistant", content: reply }; else talk.push({ role: "assistant", content: reply });
  const exchanges = exchangesOf(talk);
  if (!exchanges.length) return { status: "inconclusive", detail: "there is no reply to grade" };
  const size = a.windowSize ?? CONVERSATION_WINDOW_DEFAULT;
  let relevant = 0;
  const off: string[] = [];
  let version = rubric.version;
  for (let i = 0; i < exchanges.length; i++) {
    const { prompt, output } = windowRequest(exchanges, i, size);
    const request: Parameters<EvalJudge>[0] = { output, prompt, rubricId: "conversation-relevance", rubric, ...(a.rubricPrompt ? { rubricPrompt: a.rubricPrompt } : {}) };
    let verdict;
    try { verdict = await judge(request); }
    catch (error) { return { status: "inconclusive", detail: `the judge failed on reply ${i + 1}: ${oneLine(error instanceof Error ? error.message : String(error), 120)}` }; }
    if (verdict.pass === null) return { status: "inconclusive", detail: `the judge gave no usable verdict on reply ${i + 1} (${oneLine(verdict.error ?? verdict.reason, 120)})` };
    version = verdict.rubric.version;
    if (verdict.pass) relevant++; else off.push(`reply ${i + 1}: ${oneLine(verdict.reason, 120)}`);
  }
  const score = relevant / exchanges.length;
  const threshold = a.threshold ?? 1;
  const pass = score >= threshold - Number.EPSILON;
  return { status: pass ? "pass" : "fail", score, detail: `conversation-relevance v${version}: ${relevant} of ${exchanges.length} ${exchanges.length === 1 ? "reply" : "replies"} relevant (score ${score.toFixed(2)}, threshold ${threshold.toFixed(2)})${off.length ? `; ${off.slice(0, 3).join("; ")}` : ""}` };
}
