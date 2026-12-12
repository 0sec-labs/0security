/**
 * Chat-format prompts: `template:` written as a list of messages instead of one text.
 *
 *   prompts:
 *     - id: support
 *       template:
 *         - { role: system, content: "You are the support bot of {{company}}." }
 *         - { role: user, content: "{{question}}" }
 *
 * Each message's content is a template of its own, rendered with the case's variables. Chat-style targets (chat, anthropic, bedrock,
 * an http body with {{messages}}, a script) get the messages; a text-only target gets the flattened form (see flattenMessages).
 */
import { renderTemplateText, templateNames, templateProblem } from "./template.js";
import { VAR_PATH } from "./vars.js";
import type { EvalMedia } from "./media.js";

export const EVAL_MESSAGE_ROLES = ["system", "user", "assistant"] as const;
export type EvalMessageRole = (typeof EVAL_MESSAGE_ROLES)[number];
/** `media` holds the images and audio of the media variables this message's content used (see media.ts); `content` shows their stand-ins. */
export interface EvalMessage { role: EvalMessageRole; content: string; media?: EvalMedia[] }

/** At most this many messages in one chat prompt; each content has the template length limit. */
export const EVAL_MESSAGES_MAX = 50;

const LABEL: Record<EvalMessageRole, string> = { system: "System", user: "User", assistant: "Assistant" };
// Newline and tab are fine in a message; every other control character is not.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** True for a list whose entries all look like `{ role, content }` (how a prompt file holding one chat prompt is told apart from a list of prompts). */
export function looksLikeMessages(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(entry => isObject(entry) && typeof entry["role"] === "string" && entry["content"] !== undefined && entry["id"] === undefined && entry["template"] === undefined);
}

/**
 * The text form of a chat prompt for a target that takes one text: a single user message is its content unchanged; anything else is
 * each message as `Role: content`, separated by a blank line. It is also what the results show as the cell's input.
 */
export function flattenMessages(messages: readonly EvalMessage[]): string {
  if (messages.length === 1 && messages[0]!.role === "user") return messages[0]!.content;
  return messages.map(m => `${LABEL[m.role]}: ${m.content}`).join("\n\n");
}

/** Reads a `template:` list of messages; pushes `path[i].key: message` problems and returns undefined when any message is bad. */
export function readMessages(problems: string[], raw: unknown[], path: string, maxContent: number): EvalMessage[] | undefined {
  const before = problems.length;
  if (!raw.length) { problems.push(`${path}: must have at least one message`); return undefined; }
  if (raw.length > EVAL_MESSAGES_MAX) { problems.push(`${path}: has more than ${EVAL_MESSAGES_MAX} messages`); return undefined; }
  const out: EvalMessage[] = [];
  raw.forEach((entry, i) => {
    const at = `${path}[${i}]`;
    if (!isObject(entry)) { problems.push(`${at}: must be a mapping { role, content }`); return; }
    for (const key of Object.keys(entry)) if (key !== "role" && key !== "content") problems.push(`${at}.${key.slice(0, 40)}: unknown key (allowed here: role, content)`);
    const role = entry["role"];
    if (typeof role !== "string" || !(EVAL_MESSAGE_ROLES as readonly string[]).includes(role)) { problems.push(`${at}.role: must be one of ${EVAL_MESSAGE_ROLES.join(", ")}`); return; }
    const content = entry["content"];
    if (typeof content !== "string" || !content.trim()) { problems.push(`${at}.content: must be a non-empty string`); return; }
    if (content.length > maxContent) { problems.push(`${at}.content: is longer than ${maxContent} characters`); return; }
    if (CONTROL.test(content)) { problems.push(`${at}.content: contains a control character`); return; }
    const error = templateProblem(content);
    if (error) { problems.push(`${at}.content: ${error}`); return; }
    for (const name of templateNames(content)) if (!VAR_PATH.test(name)) problems.push(`${at}.content: placeholder {{${name.slice(0, 40)}}} must be a name of letters, digits and '_', or a path such as user.name`);
    out.push({ role: role as EvalMessageRole, content });
  });
  if (problems.length > before) return undefined;
  if (!out.some(m => m.role === "user")) { problems.push(`${path}: needs at least one message with role user`); return undefined; }
  return out;
}

/** Renders every message's content with the variables. Missing names are collected across messages; the first error stops. */
export function renderMessages(messages: readonly EvalMessage[], vars: Readonly<Record<string, string>>): { messages: EvalMessage[]; missing: string[]; error?: string } {
  const out: EvalMessage[] = [];
  const missing: string[] = [];
  for (const message of messages) {
    const rendered = renderTemplateText(message.content, vars);
    if (rendered.error) return { messages: out, missing, error: rendered.error };
    for (const name of rendered.missing) if (!missing.includes(name)) missing.push(name);
    out.push({ role: message.role, content: rendered.text });
  }
  return { messages: out, missing };
}

/** Puts the case's prompt prefix and suffix around the last user message (the text the case is about). */
export function wrapLastUser(messages: readonly EvalMessage[], prefix: string, suffix: string): EvalMessage[] {
  if (!prefix && !suffix) return [...messages];
  let last = -1;
  messages.forEach((m, i) => { if (m.role === "user") last = i; });
  return messages.map((m, i) => (i === last ? { ...m, content: `${prefix}${m.content}${suffix}` } : m));
}
