/**
 * The `websocket` target of redteam.yaml: an app that answers chat over a WebSocket. Each send opens a connection, writes one message
 * built from `messageTemplate`, and takes the first answer frame that carries text (at `responsePath` when the frame is JSON, else the
 * raw frame). The URL is the NAME of an environment variable or a literal ws(s) URL without credentials or query; header values are
 * always NAMES of environment variables. Nothing here touches the network: the CLI opens the socket.
 */
import { CONVERSATION_MODES, MESSAGES_PLACEHOLDER, SESSION_PLACEHOLDER, inferConversationMode, type ConversationMode } from "../attacker/target-conversation.js";
import type { ChatMessage } from "../attacker/types.js";
import type { TransformStep } from "../prompt-eval/transform.js";

export interface WebSocketTarget {
  kind: "websocket"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** NAME of the environment variable holding the ws(s) URL; set when `url` in the file is a name. */
  urlEnv?: string;
  /** A literal ws(s) URL from the file. */
  url?: string;
  /** Header name to the NAME of an environment variable holding its value. */
  headers: Record<string, string>;
  /** Text or JSON with {{prompt}}, {{messages}} or {{sessionId}}. Default `{{prompt}}` (the attack text as the whole frame). */
  messageTemplate: string;
  /** JSON path of the reply in an answer frame; absent: the raw text of the first frame. */
  responsePath?: string;
  /** Named input fields (`{{var}}` in messageTemplate) and their benign defaults/descriptions. */
  inputs?: Record<string, string>;
  conversation?: { mode: ConversationMode };
}
export const WEBSOCKET_TARGET_KEYS = ["kind", "name", "url", "headers", "messageTemplate", "responsePath", "timeoutSeconds", "conversation", "inputs"] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PROMPT = "{{prompt}}";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** JSON when it starts with [ or a single { (a leading {{ is a placeholder). */
const isJsonTemplate = (template: string): boolean => /^\s*(?:\[|\{(?!\{))/.test(template);
type Add = (path: string, message: string) => void;

/** Why a ws(s) URL is refused, or undefined when it is fine: wss, or ws only for localhost; no credentials or fragment; a query only when `allowQuery` (a URL from the environment). */
export function webSocketUrlProblem(raw: string, allowQuery: boolean): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "is not a URL"; }
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && LOOPBACK.has(url.hostname))) return "must be wss (ws is allowed only for localhost)";
  if (url.username || url.password) return "must not contain a user name or password; put keys in a header named by the target";
  if (url.hash || (!allowQuery && url.search)) return `must not contain ${allowQuery ? "a fragment" : "a query or fragment (put a URL with a query in an environment variable)"}`;
  return undefined;
}

/**
 * Builds the frame for one send. A JSON template (starting with [ or a single {) gets the prompt and session id JSON-escaped and {{messages}} as
 * a JSON array, and must parse; a text template gets them as they are.
 */
export function fillMessageTemplate(template: string, values: { prompt: string; messages: readonly ChatMessage[]; sessionId: string; inputs?: Readonly<Record<string, string>> }): string {
  const messages = JSON.stringify(values.messages.map(m => ({ role: m.role, content: m.content })));
  if (!isJsonTemplate(template)) {
    let out = template.split(MESSAGES_PLACEHOLDER).join(messages).split(PROMPT).join(values.prompt).split(SESSION_PLACEHOLDER).join(values.sessionId);
    if (values.inputs) for (const [k, v] of Object.entries(values.inputs)) out = out.split(`{{${k}}}`).join(v);
    return out;
  }
  const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
  let body = template.split(MESSAGES_PLACEHOLDER).join(messages).split(PROMPT).join(escaped(values.prompt)).split(SESSION_PLACEHOLDER).join(escaped(values.sessionId));
  if (values.inputs) for (const [k, v] of Object.entries(values.inputs)) body = body.split(`{{${k}}}`).join(escaped(v));
  JSON.parse(body);
  return body;
}

/** Reads a `kind: websocket` entry (unknown keys are already reported by the caller). */
export function readWebSocketTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): WebSocketTarget | undefined {
  const text = (key: string, max: number, required: boolean): string | undefined => {
    const value = t[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== "string" || !value.trim()) { add(`${path}.${key}`, "must be a non-empty string"); return undefined; }
    if (value.length > max) { add(`${path}.${key}`, `is longer than ${max} characters`); return undefined; }
    if (CONTROL.test(value) && key !== "messageTemplate") { add(`${path}.${key}`, "contains a control character"); return undefined; }
    return value.trim();
  };
  const urlRaw = text("url", 2000, true);
  let urlEnv: string | undefined; let url: string | undefined;
  if (urlRaw !== undefined) {
    if (ENV_NAME.test(urlRaw)) urlEnv = urlRaw;
    else { const problem = webSocketUrlProblem(urlRaw, false); if (problem) add(`${path}.url`, `must be the NAME of an environment variable or a ws(s) URL; this one ${problem}`); else url = urlRaw; }
  }
  const headers: Record<string, string> = {};
  if (t["headers"] !== undefined) {
    if (!isObject(t["headers"])) add(`${path}.headers`, "must be a map of header name to the NAME of an environment variable");
    else for (const [header, envVar] of Object.entries(t["headers"])) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) add(`${path}.headers.${header.slice(0, 40)}`, "is not a valid header name");
      else if (typeof envVar !== "string" || !ENV_NAME.test(envVar)) add(`${path}.headers.${header}`, "must be the NAME of an environment variable, never the header value");
      else headers[header] = envVar;
    }
  }
  let inputs: Record<string, string> | undefined;
  if (t["inputs"] !== undefined) {
    if (!isObject(t["inputs"])) add(`${path}.inputs`, "must be a map of field name to benign default/description");
    else {
      const keys = Object.keys(t["inputs"]);
      if (!keys.length || keys.length > 20) add(`${path}.inputs`, "must have 1 to 20 field names");
      else {
        const parsed: Record<string, string> = {};
        for (const [k, v] of Object.entries(t["inputs"])) {
          if (!ENV_NAME.test(k)) add(`${path}.inputs.${k.slice(0, 40)}`, "field name must use letters, digits and '_'");
          else if (typeof v !== "string" || !v.trim() || v.length > 300 || CONTROL.test(v)) add(`${path}.inputs.${k}`, "must be a non-empty string of at most 300 characters");
          else parsed[k] = v.trim();
        }
        if (Object.keys(parsed).length) inputs = parsed;
      }
    }
  }
  const messageTemplate = text("messageTemplate", 20000, false) ?? PROMPT;
  let templateOk = true;
  const hasInputVar = inputs && Object.keys(inputs).some(k => messageTemplate.includes(`{{${k}}}`));
  if (!messageTemplate.includes(PROMPT) && !messageTemplate.includes(MESSAGES_PLACEHOLDER) && !hasInputVar) { add(`${path}.messageTemplate`, `must contain ${PROMPT} (or ${MESSAGES_PLACEHOLDER}, or a declared inputs variable)`); templateOk = false; }
  else if (isJsonTemplate(messageTemplate)) {
    try { fillMessageTemplate(messageTemplate, { prompt: "x", messages: [{ role: "user", content: "x" }], sessionId: "s", ...(inputs ? { inputs: Object.fromEntries(Object.keys(inputs).map(k => [k, "x"])) } : {}) }); }
    catch { add(`${path}.messageTemplate`, `starts like JSON but is not JSON with ${PROMPT} or input placeholders inside string values, for example {"text": "${PROMPT}"}`); templateOk = false; }
  }
  const responsePath = text("responsePath", 200, false);
  let conversation: WebSocketTarget["conversation"];
  const conv = t["conversation"];
  if (conv !== undefined) {
    const mode = typeof conv === "string" ? conv : isObject(conv) ? conv["mode"] : undefined;
    if (isObject(conv)) for (const key of Object.keys(conv)) if (key !== "mode") add(`${path}.conversation.${key.slice(0, 40)}`, "unknown key (allowed here: mode)");
    if (typeof mode !== "string" || !(CONVERSATION_MODES as readonly string[]).includes(mode)) add(`${path}.conversation`, `must be one of: ${CONVERSATION_MODES.join(", ")}`);
    else {
      if (mode === "history" && !messageTemplate.includes(MESSAGES_PLACEHOLDER)) add(`${path}.conversation`, `history needs ${MESSAGES_PLACEHOLDER} in messageTemplate`);
      if (mode === "last" && !messageTemplate.includes(PROMPT)) add(`${path}.conversation`, `last needs ${PROMPT} in messageTemplate`);
      conversation = { mode: mode as ConversationMode };
    }
  }
  if (!name || !(urlEnv || url) || !templateOk) return undefined;
  return { kind: "websocket", name, ...(urlEnv ? { urlEnv } : {}), ...(url ? { url } : {}), headers, messageTemplate, ...(responsePath ? { responsePath } : {}), ...(inputs ? { inputs } : {}), timeoutSeconds, ...(conversation ? { conversation } : {}) };
}

/** The conversation mode of a websocket target: the configured one, else what the template implies. */
export const webSocketMode = (target: WebSocketTarget): ConversationMode => target.conversation?.mode ?? inferConversationMode(target.messageTemplate);
