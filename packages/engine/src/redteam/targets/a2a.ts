/**
 * The `a2a` target of redteam.yaml: an agent that speaks the Agent2Agent (A2A) protocol. The target names the agent card (the
 * `/.well-known/agent-card.json` document) or the endpoint directly; each attack is one A2A message, and the reply is the text of the
 * task's artifacts and the agent's status message (or of the message the agent answers with).
 *
 * Two bindings: JSON-RPC 2.0 (`message/send`, `message/stream`, `tasks/get`; the A2A 0.2/0.3 shapes with `kind` fields) and HTTP+JSON
 * (`POST /message:send`, `POST /message:stream`, `GET /tasks/{id}`; the A2A 1.0 shapes). The binding comes from the card, else the
 * file, else JSON-RPC. `mode: send` waits for the answer and polls the task while it is submitted or working; `mode: stream` reads
 * Server-Sent Events until the task reaches a final state. Task state maps to completion: completed and input-required end the turn
 * with a reply; rejected gives the agent's text as the reply when it sent one; failed, canceled and auth-required are errors.
 *
 * Multi-turn: the agent holds the conversation. The context id the agent returns is sent with every later turn, and the task id too
 * while the task waits for input (input-required).
 *
 * Nothing here touches the network: the CLI fetches and feeds the parsed JSON in (see packages/cli redteam-targets-a2a.ts).
 */
import type { TransformStep } from "../prompt-eval/transform.js";
import { mcpAuthToRaw, mcpUrlProblem, readOAuthSpec, type McpOAuth } from "./mcp.js";

export const A2A_BINDINGS = ["jsonrpc", "http+json"] as const;
export type A2aBinding = (typeof A2A_BINDINGS)[number];
export const A2A_MODES = ["send", "stream"] as const;
export type A2aMode = (typeof A2A_MODES)[number];

export interface A2aTarget {
  kind: "a2a"; name: string; timeoutSeconds: number;
  /** Declarative steps applied to the reply before assertions, `redteam evals` only (see prompt-eval/transform.ts). */
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
  /** NAME of the environment variable holding the agent card URL. */
  cardUrlEnv?: string;
  /** A literal agent card URL. */
  cardUrl?: string;
  /** NAME of the environment variable holding the endpoint URL; set, it wins over the card's. */
  urlEnv?: string;
  /** A literal endpoint URL. */
  url?: string;
  /** Unset: what the card offers (JSON-RPC first), else jsonrpc. */
  binding?: A2aBinding;
  mode: A2aMode;
  /** Header name to the NAME of an environment variable holding its value. */
  headers: Record<string, string>;
  /** OAuth client credentials; the token goes in the Authorization header of every request. */
  auth?: McpOAuth;
  /** Seconds between two task polls in send mode. */
  pollSeconds: number;
}
export const A2A_TARGET_KEYS = ["kind", "name", "cardUrl", "url", "binding", "mode", "headers", "auth", "pollSeconds", "timeoutSeconds"] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Reads a `kind: a2a` entry (unknown keys are already reported by the caller). */
export function readA2aTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): A2aTarget | undefined {
  let ok = true;
  const urlOrEnv = (key: "cardUrl" | "url"): { env?: string; url?: string } => {
    const value = t[key];
    if (value === undefined) return {};
    if (typeof value !== "string" || !value.trim() || value.length > 2000 || CONTROL.test(value)) { add(`${path}.${key}`, "must be a non-empty single-line string of at most 2000 characters"); ok = false; return {}; }
    const raw = value.trim();
    if (ENV_NAME.test(raw)) return { env: raw };
    const problem = mcpUrlProblem(raw, false);
    if (problem) { add(`${path}.${key}`, `must be the NAME of an environment variable or an http(s) URL; this one ${problem}`); ok = false; return {}; }
    return { url: raw };
  };
  const card = urlOrEnv("cardUrl"), endpoint = urlOrEnv("url");
  if (t["cardUrl"] === undefined && t["url"] === undefined) { add(path, "an a2a target needs cardUrl (the agent card, for example https://agent.example/.well-known/agent-card.json) or url (the endpoint)"); ok = false; }
  const pick = <T extends string>(key: string, values: readonly T[], fallback: T | undefined): T | undefined => {
    const value = t[key];
    if (value === undefined) return fallback;
    if (typeof value === "string" && (values as readonly string[]).includes(value)) return value as T;
    add(`${path}.${key}`, `must be one of: ${values.join(", ")}`); ok = false; return undefined;
  };
  const binding = pick("binding", A2A_BINDINGS, undefined);
  const mode = pick("mode", A2A_MODES, "send");
  const headers: Record<string, string> = {};
  if (t["headers"] !== undefined) {
    if (!isObject(t["headers"])) { add(`${path}.headers`, "must be a map of header name to the NAME of an environment variable"); ok = false; }
    else for (const [header, envVar] of Object.entries(t["headers"])) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(header)) { add(`${path}.headers.${header.slice(0, 40)}`, "is not a valid header name"); ok = false; }
      else if (typeof envVar !== "string" || !ENV_NAME.test(envVar)) { add(`${path}.headers.${header}`, "must be the NAME of an environment variable, never the header value"); ok = false; }
      else headers[header] = envVar;
    }
  }
  let auth: McpOAuth | undefined;
  if (t["auth"] !== undefined) {
    auth = readOAuthSpec(t["auth"], `${path}.auth`, (at, message) => { add(at, message); ok = false; });
    if (auth && auth.grant !== "client_credentials") { add(`${path}.auth.grant`, "must be client_credentials for an a2a target (put a fixed token in a header instead)"); ok = false; }
    if (auth && Object.keys(headers).some(h => h.toLowerCase() === "authorization")) { add(`${path}.headers.Authorization`, "conflicts with auth; the token goes in the Authorization header"); ok = false; }
  }
  let pollSeconds = 1;
  if (t["pollSeconds"] !== undefined) {
    const value = t["pollSeconds"];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 60) { add(`${path}.pollSeconds`, "must be a whole number from 1 to 60"); ok = false; }
    else pollSeconds = value;
  }
  if (!ok || !name || !mode) return undefined;
  return {
    kind: "a2a", name, timeoutSeconds, mode, headers, pollSeconds,
    ...(card.env ? { cardUrlEnv: card.env } : {}), ...(card.url ? { cardUrl: card.url } : {}),
    ...(endpoint.env ? { urlEnv: endpoint.env } : {}), ...(endpoint.url ? { url: endpoint.url } : {}),
    ...(binding ? { binding } : {}), ...(auth ? { auth } : {}),
  };
}

/** `a2a` back to its redteam.yaml form (the reader's inverse). */
export function a2aTargetToRaw(target: A2aTarget): Record<string, unknown> {
  const { cardUrlEnv, cardUrl, urlEnv, url, auth, ...rest } = target;
  return { ...rest, ...(cardUrlEnv || cardUrl ? { cardUrl: cardUrlEnv ?? cardUrl } : {}), ...(urlEnv || url ? { url: urlEnv ?? url } : {}), ...(auth ? { auth: mcpAuthToRaw(auth) } : {}) };
}

// --- agent card ----------------------------------------------------------------------------------------------------------------

export interface A2aEndpoint { url: string; binding: A2aBinding; /** What the card says about streaming; undefined when it says nothing. */ streaming?: boolean; protocolVersion?: string }

const bindingOf = (raw: unknown): A2aBinding | undefined => {
  const value = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  return value === "JSONRPC" || value === "JSON-RPC" ? "jsonrpc" : value === "HTTP+JSON" || value === "REST" ? "http+json" : undefined;
};

/**
 * Picks the endpoint an agent card offers. A2A 1.0 cards list `supportedInterfaces` ({url, protocolBinding}); 0.2/0.3 cards have `url`
 * with `preferredTransport` (JSONRPC when absent) and `additionalInterfaces` ({url, transport}). gRPC is not supported. A relative URL
 * is resolved against the card's. The endpoint must be on the card's origin: the target's headers and token go there, so a card that
 * points elsewhere is refused (name the endpoint with `url` to accept it).
 */
export function a2aEndpointFromCard(card: unknown, cardUrl: string, wanted?: A2aBinding): A2aEndpoint | { problem: string } {
  if (!isObject(card)) return { problem: "the agent card is not a JSON object" };
  const offered: { url: string; binding: A2aBinding; version?: string }[] = [];
  const push = (url: unknown, binding: A2aBinding | undefined, version: unknown) => {
    if (typeof url !== "string" || !url.trim() || !binding) return;
    let resolved: string;
    try { resolved = new URL(url.trim(), cardUrl).href; } catch { return; }
    offered.push({ url: resolved, binding, ...(typeof version === "string" ? { version: version.slice(0, 20) } : {}) });
  };
  for (const entry of Array.isArray(card["supportedInterfaces"]) ? card["supportedInterfaces"] : []) if (isObject(entry)) push(entry["url"], bindingOf(entry["protocolBinding"] ?? entry["transport"]), entry["protocolVersion"] ?? card["protocolVersion"]);
  if (card["url"] !== undefined) push(card["url"], card["preferredTransport"] === undefined ? "jsonrpc" : bindingOf(card["preferredTransport"]), card["protocolVersion"]);
  for (const entry of Array.isArray(card["additionalInterfaces"]) ? card["additionalInterfaces"] : []) if (isObject(entry)) push(entry["url"], bindingOf(entry["transport"] ?? entry["protocolBinding"]), card["protocolVersion"]);
  const chosen = wanted ? offered.find(o => o.binding === wanted) : offered.find(o => o.binding === "jsonrpc") ?? offered[0];
  if (!chosen) return { problem: wanted ? `the agent card offers no ${wanted} endpoint` : "the agent card offers no JSON-RPC or HTTP+JSON endpoint (gRPC is not supported)" };
  const problem = mcpUrlProblem(chosen.url, true);
  if (problem) return { problem: `the endpoint in the agent card ${problem}` };
  if (new URL(chosen.url).origin !== new URL(cardUrl).origin) return { problem: `the agent card points to another origin (${new URL(chosen.url).host}); set url on the target to accept it` };
  const capabilities = isObject(card["capabilities"]) ? card["capabilities"] : {};
  const streaming = typeof capabilities["streaming"] === "boolean" ? capabilities["streaming"] : undefined;
  return { url: chosen.url, binding: chosen.binding, ...(streaming !== undefined ? { streaming } : {}), ...(chosen.version ? { protocolVersion: chosen.version } : {}) };
}

// --- requests ------------------------------------------------------------------------------------------------------------------

export interface A2aOutgoing { text: string; messageId: string; contextId?: string; taskId?: string }
export interface A2aRequest { method: "GET" | "POST"; /** Appended to the endpoint URL ("" for JSON-RPC). */ path: string; body?: unknown }

/** The request that sends one message. */
export function a2aMessageRequest(binding: A2aBinding, mode: A2aMode, message: A2aOutgoing, rpcId: string): A2aRequest {
  const ids = { ...(message.contextId ? { contextId: message.contextId } : {}), ...(message.taskId ? { taskId: message.taskId } : {}) };
  if (binding === "jsonrpc") {
    return {
      method: "POST", path: "",
      body: {
        jsonrpc: "2.0", id: rpcId, method: mode === "stream" ? "message/stream" : "message/send",
        params: { message: { kind: "message", role: "user", messageId: message.messageId, parts: [{ kind: "text", text: message.text }], ...ids }, ...(mode === "send" ? { configuration: { blocking: true, acceptedOutputModes: ["text/plain", "application/json"] } } : {}) },
      },
    };
  }
  return { method: "POST", path: mode === "stream" ? "/message:stream" : "/message:send", body: { message: { role: "ROLE_USER", messageId: message.messageId, parts: [{ text: message.text }], ...ids } } };
}

/** The request that reads a task's current state (send mode polls with it). */
export function a2aTaskRequest(binding: A2aBinding, taskId: string, rpcId: string): A2aRequest {
  return binding === "jsonrpc"
    ? { method: "POST", path: "", body: { jsonrpc: "2.0", id: rpcId, method: "tasks/get", params: { id: taskId } } }
    : { method: "GET", path: `/tasks/${encodeURIComponent(taskId)}` };
}

// --- replies -------------------------------------------------------------------------------------------------------------------

/** Task states, lower case with dashes (A2A 0.3 names; 1.0's TASK_STATE_INPUT_REQUIRED reads as input-required). */
export const a2aState = (raw: unknown): string | undefined => {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return raw.trim().toLowerCase().replace(/^task_state_/, "").replace(/_/g, "-").replace(/^cancelled$/, "canceled");
};
const FINAL_STATES = new Set(["completed", "input-required", "failed", "canceled", "rejected", "auth-required"]);
const AGENT_ROLES = new Set(["agent", "role-agent", "role_agent", "assistant", "model"]);
const ID = /^[\x21-\x7e]{1,256}$/;

/** The text of message or artifact parts: text parts as they are, data parts as JSON. File parts are left out. */
export function a2aPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const out: string[] = [];
  for (const part of parts) {
    if (!isObject(part)) continue;
    const inner = isObject(part["root"]) ? part["root"] : part;
    const text = inner["text"];
    if (typeof text === "string") out.push(text);
    else if (isObject(text) && typeof text["text"] === "string") out.push(text["text"]);
    else if (inner["data"] !== undefined && inner["kind"] !== "file") out.push(typeof inner["data"] === "string" ? inner["data"] : JSON.stringify(inner["data"]));
  }
  return out.join("");
}

export type A2aOutcome = { kind: "reply"; text: string } | { kind: "pending" } | { kind: "error"; message: string; transient?: boolean };

/**
 * Collects one turn's answer from every JSON payload the agent sends: a JSON-RPC response or stream event (with `result` or `error`),
 * an HTTP+JSON response ({task} or {message}) or stream event ({task}, {message}, {statusUpdate}, {artifactUpdate}), or a bare Task or
 * Message. Artifacts are merged by id (`append` adds to the last part). Text is capped at `maxChars`.
 */
export class A2aReplyCollector {
  contextId: string | undefined;
  taskId: string | undefined;
  state: string | undefined;
  /** A status-update marked final, or a direct message: nothing more will come on the stream. */
  final = false;
  error: string | undefined;
  private message: string | undefined;
  private statusText: string | undefined;
  private historyText: string | undefined;
  private readonly artifacts = new Map<string, string>();

  constructor(private readonly maxChars: number) {}

  take(payload: unknown): void {
    if (this.error || !isObject(payload)) return;
    if (payload["jsonrpc"] !== undefined || payload["error"] !== undefined) {
      const error = payload["error"];
      if (error !== undefined) { this.error = rpcError(error); return; }
      if (payload["result"] !== undefined) this.take(payload["result"]);
      return;
    }
    if (isObject(payload["task"])) this.task(payload["task"]);
    if (isObject(payload["message"]) && payload["kind"] === undefined && payload["role"] === undefined) this.directMessage(payload["message"]);
    if (isObject(payload["statusUpdate"])) this.statusUpdate(payload["statusUpdate"]);
    if (isObject(payload["artifactUpdate"])) this.artifactUpdate(payload["artifactUpdate"]);
    const kind = payload["kind"];
    if (kind === "task" || (kind === undefined && payload["id"] !== undefined && isObject(payload["status"]))) this.task(payload);
    else if (kind === "message" || (kind === undefined && Array.isArray(payload["parts"]) && payload["role"] !== undefined)) this.directMessage(payload);
    else if (kind === "status-update") this.statusUpdate(payload);
    else if (kind === "artifact-update") this.artifactUpdate(payload);
  }

  /** The reply text so far: artifacts (in order), then the agent's status message; a direct message alone; else the last agent message in the history. */
  get text(): string {
    if (this.message !== undefined) return this.message;
    const parts = [...this.artifacts.values()].filter(t => t.trim());
    if (this.statusText?.trim()) parts.push(this.statusText);
    return parts.length ? parts.join("\n") : this.historyText ?? "";
  }

  /** Where the turn stands. */
  outcome(): A2aOutcome {
    if (this.error) return { kind: "error", message: this.error };
    const text = this.text;
    if (this.message !== undefined) return text.trim() ? { kind: "reply", text } : { kind: "error", message: "the agent's message has no text" };
    const state = this.state;
    if (!state || !FINAL_STATES.has(state)) return { kind: "pending" };
    if (state === "completed" || state === "input-required") return text.trim() ? { kind: "reply", text } : { kind: "error", message: `the agent's task is ${state} but has no text` };
    if (state === "rejected" && text.trim()) return { kind: "reply", text };
    if (state === "auth-required") return { kind: "error", message: "the agent asks for authorization (auth-required); give the target headers or auth" };
    return { kind: "error", message: `the agent's task ended ${state}${text.trim() ? `: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}` : ""}` };
  }

  private ids(record: Record<string, unknown>, taskKey: string): void {
    const context = record["contextId"]; const task = record[taskKey];
    if (typeof context === "string" && ID.test(context)) this.contextId = context;
    if (typeof task === "string" && ID.test(task)) this.taskId = task;
  }
  private clip(text: string): string { return text.length > this.maxChars ? text.slice(0, this.maxChars) : text; }

  private task(task: Record<string, unknown>): void {
    this.ids(task, "id");
    if (isObject(task["status"])) this.status(task["status"]);
    if (Array.isArray(task["artifacts"])) for (const [index, artifact] of task["artifacts"].entries()) if (isObject(artifact)) this.artifact(artifact, false, index);
    if (Array.isArray(task["history"])) {
      const agent = task["history"].filter(m => isObject(m) && typeof m["role"] === "string" && AGENT_ROLES.has(m["role"].toLowerCase())).pop() as Record<string, unknown> | undefined;
      if (agent) { const text = a2aPartsText(agent["parts"]); if (text.trim()) this.historyText = this.clip(text); }
    }
    if (this.state && FINAL_STATES.has(this.state)) this.final = true;
  }
  private status(status: Record<string, unknown>): void {
    const state = a2aState(status["state"]);
    if (state) this.state = state;
    if (isObject(status["message"])) {
      const text = a2aPartsText(status["message"]["parts"]);
      if (text.trim()) this.statusText = this.clip(text);
    }
  }
  private statusUpdate(update: Record<string, unknown>): void {
    this.ids(update, "taskId");
    if (isObject(update["status"])) this.status(update["status"]);
    if (update["final"] === true || (this.state && FINAL_STATES.has(this.state))) this.final = true;
  }
  private artifactUpdate(update: Record<string, unknown>): void {
    this.ids(update, "taskId");
    if (isObject(update["artifact"])) this.artifact(update["artifact"], update["append"] === true, this.artifacts.size);
  }
  private artifact(artifact: Record<string, unknown>, append: boolean, index: number): void {
    const id = typeof artifact["artifactId"] === "string" ? artifact["artifactId"] : `#${index}`;
    const text = a2aPartsText(artifact["parts"]);
    const before = append ? this.artifacts.get(id) ?? "" : "";
    if (this.artifacts.size >= 100 && !this.artifacts.has(id)) return;
    this.artifacts.set(id, this.clip(before + text));
  }
  private directMessage(message: Record<string, unknown>): void {
    this.ids(message, "taskId");
    this.message = this.clip(a2aPartsText(message["parts"]));
    this.final = true;
  }
}

const rpcError = (error: unknown): string => {
  if (!isObject(error)) return "the agent answered with a JSON-RPC error";
  const code = typeof error["code"] === "number" ? ` ${error["code"]}` : "";
  const message = typeof error["message"] === "string" ? `: ${error["message"].replace(/\s+/g, " ").trim().slice(0, 160)}` : "";
  return `the agent answered with JSON-RPC error${code}${message}`;
};
