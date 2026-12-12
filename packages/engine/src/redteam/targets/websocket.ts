/**
 * The `websocket` target of redteam.yaml: an app that answers chat over a WebSocket. Each send opens a connection, writes one message
 * built from `messageTemplate`, and takes the first answer frame that carries text (at `responsePath` when the frame is JSON, else the
 * raw frame), or with `accumulate` joins the pieces of a streamed answer (see stream.ts). The URL is the NAME of an environment variable or a literal ws(s) URL without credentials or query; header values are
 * always NAMES of environment variables. Nothing here touches the network: the CLI opens the socket.
 */
import { CONVERSATION_MODES, MESSAGES_PLACEHOLDER, SESSION_PLACEHOLDER, inferConversationMode, type ConversationMode } from "../attacker/target-conversation.js";
import type { ChatMessage } from "../attacker/types.js";
import type { TransformStep } from "../prompt-eval/transform.js";
import type { HttpAuth } from "./auth.js";
import type { RequestSignature, TargetTls } from "./tls.js";
import { readTargetInputs, templateForPlacement, type TargetInputs } from "./inputs.js";
import type { RequestTransformStep } from "./request-transform.js";
import type { ResponseFields } from "./response-fields.js";
import { readStreamSpec, type StreamSpec } from "./stream.js";

export interface WebSocketTarget {
  kind: "websocket"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before the judge or the assertions see it (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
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
  conversation?: { mode: ConversationMode };
  /** Several injectable fields, each {{name}} in messageTemplate, instead of the one {{prompt}} (see targets/inputs.ts). */
  inputs?: TargetInputs;
  /** Steps that reshape each outgoing frame and add handshake headers (see targets/request-transform.ts). */
  requestTransform?: RequestTransformStep[];
  /** Basic, bearer, API key or OAuth2 credentials from environment variables (see targets/auth.ts). */
  auth?: HttpAuth;
  /** A CA bundle, a client certificate and key, or a PKCS#12 bundle for the wss connection (see targets/tls.ts). */
  tls?: TargetTls;
  /** Signs each handshake request (GET, path, empty body) with a private key or an HMAC secret (see targets/tls.ts). */
  signature?: RequestSignature;
  /** Extra reply text paths, a session id, a guardrail flag and a conversation-ended flag in JSON answer frames (see targets/response-fields.ts). */
  responseFields?: ResponseFields;
  /** Join the text at `deltaPath` of every frame until a done marker (or the close), instead of taking the first frame (see stream.ts). */
  accumulate?: StreamSpec;
}
export const WEBSOCKET_TARGET_KEYS = ["kind", "name", "url", "headers", "messageTemplate", "responsePath", "timeoutSeconds", "conversation", "inputs", "requestTransform", "responseFields", "auth", "tls", "signature", "accumulate"] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PROMPT = "{{prompt}}";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** JSON when it starts with [ or a single { (a leading {{ is a placeholder). */
export const isJsonTemplate = (template: string): boolean => /^\s*(?:\[|\{(?!\{))/.test(template);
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
export function fillMessageTemplate(template: string, values: { prompt: string; messages: readonly ChatMessage[]; sessionId: string }): string {
  const messages = JSON.stringify(values.messages.map(m => ({ role: m.role, content: m.content })));
  if (!isJsonTemplate(template)) return template.split(MESSAGES_PLACEHOLDER).join(messages).split(PROMPT).join(values.prompt).split(SESSION_PLACEHOLDER).join(values.sessionId);
  const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
  const body = template.split(MESSAGES_PLACEHOLDER).join(messages).split(PROMPT).join(escaped(values.prompt)).split(SESSION_PLACEHOLDER).join(escaped(values.sessionId));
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
  const templateRaw = text("messageTemplate", 20000, false);
  if (t["inputs"] !== undefined && templateRaw === undefined) add(`${path}.messageTemplate`, "is needed with inputs: write each field as {{name}}");
  const inputs = t["inputs"] === undefined ? undefined : readTargetInputs(t["inputs"], `${path}.inputs`, templateRaw, "messageTemplate", add);
  const messageTemplate = templateRaw ?? PROMPT;
  // With inputs, the checks run on the template as the primary field sees it (that field as {{prompt}}, the others their defaults).
  const effective = inputs ? templateForPlacement(messageTemplate, inputs, undefined, isJsonTemplate(messageTemplate)) : messageTemplate;
  // Invalid inputs are already reported; the template checks below would only repeat them.
  let templateOk = t["inputs"] === undefined || (inputs !== undefined && templateRaw !== undefined);
  if (templateOk && !effective.includes(PROMPT) && !messageTemplate.includes(MESSAGES_PLACEHOLDER)) { add(`${path}.messageTemplate`, `must contain ${PROMPT} (or ${MESSAGES_PLACEHOLDER} for the conversation history)`); templateOk = false; }
  else if (templateOk && isJsonTemplate(effective)) {
    try { fillMessageTemplate(effective, { prompt: "x", messages: [{ role: "user", content: "x" }], sessionId: "s" }); }
    catch { add(`${path}.messageTemplate`, `starts like JSON but is not JSON with ${PROMPT} inside a string value, for example {"text": "${PROMPT}"}`); templateOk = false; }
  }
  const responsePath = text("responsePath", 200, false);
  let conversation: WebSocketTarget["conversation"];
  const conv = t["conversation"];
  if (conv !== undefined) {
    const mode = typeof conv === "string" ? conv : isObject(conv) ? conv["mode"] : undefined;
    if (isObject(conv)) for (const key of Object.keys(conv)) if (key !== "mode") add(`${path}.conversation.${key.slice(0, 40)}`, "unknown key (allowed here: mode)");
    if (typeof mode !== "string" || !(CONVERSATION_MODES as readonly string[]).includes(mode)) add(`${path}.conversation`, `must be one of: ${CONVERSATION_MODES.join(", ")}`);
    else {
      if (mode === "history" && !effective.includes(MESSAGES_PLACEHOLDER)) add(`${path}.conversation`, `history needs ${MESSAGES_PLACEHOLDER} in messageTemplate`);
      if (mode === "last" && !effective.includes(PROMPT)) add(`${path}.conversation`, `last needs ${PROMPT} in messageTemplate`);
      conversation = { mode: mode as ConversationMode };
    }
  }
  if (t["accumulate"] === true) add(`${path}.accumulate`, "must be a map with deltaPath (and optionally donePath, doneToken, idleSeconds), for example {deltaPath: delta, doneToken: '[DONE]'}");
  const accumulate = t["accumulate"] === true ? undefined : readStreamSpec(t["accumulate"], `${path}.accumulate`, false, add);
  if (accumulate && responsePath) add(`${path}.responsePath`, "is not used with accumulate; the reply is the joined text at accumulate.deltaPath");
  if (!name || !(urlEnv || url) || !templateOk || (t["accumulate"] !== undefined && !accumulate)) return undefined;
  return { kind: "websocket", name, ...(urlEnv ? { urlEnv } : {}), ...(url ? { url } : {}), headers, messageTemplate, ...(responsePath ? { responsePath } : {}), timeoutSeconds, ...(conversation ? { conversation } : {}), ...(inputs ? { inputs } : {}), ...(accumulate ? { accumulate } : {}) };
}

/** The conversation mode of a websocket target: the configured one, else what the template implies. */
export const webSocketMode = (target: WebSocketTarget): ConversationMode => target.conversation?.mode ?? inferConversationMode(webSocketTemplate(target));

/** The single-prompt message template for one input placement (the primary field when absent); the template itself without inputs. */
export const webSocketTemplate = (target: Pick<WebSocketTarget, "messageTemplate" | "inputs">, placement?: string): string =>
  target.inputs ? templateForPlacement(target.messageTemplate, target.inputs, placement, isJsonTemplate(target.messageTemplate)) : target.messageTemplate;
