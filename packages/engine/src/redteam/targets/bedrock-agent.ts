/**
 * The `bedrock-agent` and `bedrock-kb` targets of redteam.yaml: an Amazon Bedrock Agent (InvokeAgent) and a Bedrock Knowledge Base
 * (RetrieveAndGenerate), both on bedrock-agent-runtime.<region>.amazonaws.com and signed with AWS SigV4 from the operator's own
 * AWS credentials (see aws-auth.ts).
 *
 * This file reads the config entries, builds URLs and bodies, and turns answers into a reply plus recorded calls. It sends nothing
 * (the CLI does). The agent's trace is mapped to calls: action groups, knowledge base lookups, the code interpreter and
 * collaborator agents each become one call, so the report shows what the agent did and not only what it said.
 */
import type { TraceEvent } from "../honeypot.js";
import type { TransformStep } from "../prompt-eval/transform.js";
import type { TokenUsage } from "../runner/usage.js";
import { AWS_PROFILE_NAME, AWS_REGION_NAME } from "./aws-auth.js";
import { parseEventStream, type EventStreamMessage } from "./aws-event-stream.js";

interface AwsTargetBase {
  name: string; timeoutSeconds: number; transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
  /** The literal region, or the NAME of a variable holding it; else AWS_REGION, AWS_DEFAULT_REGION, the profile's region. */
  region?: string; regionEnv?: string;
  /** A profile in ~/.aws/config or ~/.aws/credentials; else AWS_PROFILE, environment keys, default. */
  profile?: string;
  /** NAME of a variable holding an https base URL that replaces bedrock-agent-runtime.<region>.amazonaws.com. */
  endpointEnv?: string;
}
/** An Amazon Bedrock Agent. Ids are literal (`agentId`, `aliasId`) or NAMES of variables (`agentIdEnv`, `aliasIdEnv`). */
export interface BedrockAgentTarget extends AwsTargetBase {
  kind: "bedrock-agent";
  agentId?: string; agentIdEnv?: string; aliasId?: string; aliasIdEnv?: string;
  /** Ask for the agent's trace and record its steps as calls. Default true. */
  enableTrace: boolean;
}
/** A Bedrock Knowledge Base answered through RetrieveAndGenerate with a generation model. */
export interface BedrockKbTarget extends AwsTargetBase {
  kind: "bedrock-kb";
  knowledgeBaseId?: string; knowledgeBaseIdEnv?: string;
  /** NAME of a variable holding the generation model: a model id, an inference profile id, or a full ARN. */
  modelEnv: string;
  /** Passages to retrieve per question (1-100). Absent: the service default. */
  numberOfResults?: number;
}

const COMMON_KEYS = ["kind", "name", "region", "regionEnv", "profile", "endpointEnv", "timeoutSeconds"] as const;
export const BEDROCK_AGENT_TARGET_KEYS = [...COMMON_KEYS, "agentId", "agentIdEnv", "aliasId", "aliasIdEnv", "enableTrace"] as const;
export const BEDROCK_KB_TARGET_KEYS = [...COMMON_KEYS, "knowledgeBaseId", "knowledgeBaseIdEnv", "modelEnv", "numberOfResults"] as const;
/** Agent, alias and knowledge base ids as AWS issues them (alias: also TSTALIASID, the draft alias). */
export const BEDROCK_RESOURCE_ID = /^[0-9A-Za-z]{1,10}$/;
/** A session id InvokeAgent accepts. */
export const BEDROCK_SESSION_ID = /^[0-9A-Za-z._:-]{2,100}$/;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
type Add = (path: string, message: string) => void;

interface CommonReader {
  /** False once any key was reported. */
  ok(): boolean;
  common: Omit<AwsTargetBase, "name" | "timeoutSeconds" | "transform">;
  envName(key: string, required?: boolean): string | undefined;
  literal(key: string, test: RegExp, what: string): string | undefined;
}

function readCommon(t: Record<string, unknown>, path: string, add: Add): CommonReader {
  let ok = true;
  const envName = (key: string, required = false): string | undefined => {
    const value = t[key];
    if (value === undefined) { if (required) { add(`${path}.${key}`, "is required"); ok = false; } return undefined; }
    if (typeof value !== "string" || !ENV_NAME.test(value.trim())) { add(`${path}.${key}`, "must be the NAME of an environment variable, never the value (no secret or URL belongs in this file)"); ok = false; return undefined; }
    return value.trim();
  };
  const literal = (key: string, test: RegExp, what: string): string | undefined => {
    const value = t[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !test.test(value.trim())) { add(`${path}.${key}`, `must be ${what}`); ok = false; return undefined; }
    return value.trim();
  };
  const region = literal("region", AWS_REGION_NAME, "an AWS region name, for example us-east-1");
  const regionEnv = envName("regionEnv");
  const profile = literal("profile", AWS_PROFILE_NAME, "the name of a profile in ~/.aws/config or ~/.aws/credentials");
  const endpointEnv = envName("endpointEnv");
  if (region !== undefined && regionEnv !== undefined) { add(`${path}.region`, "set region or regionEnv, not both"); ok = false; }
  return { ok: () => ok, common: { ...(region ? { region } : {}), ...(regionEnv ? { regionEnv } : {}), ...(profile ? { profile } : {}), ...(endpointEnv ? { endpointEnv } : {}) }, envName, literal };
}

/** Exactly one of `key` (a literal id) and `key`Env (a variable name). */
function idPair(t: Record<string, unknown>, path: string, key: string, what: string, add: Add, read: CommonReader): { value?: string; env?: string; ok: boolean } {
  const value = read.literal(key, BEDROCK_RESOURCE_ID, `${what} (up to 10 letters and digits)`);
  const env = read.envName(`${key}Env`);
  if (t[key] === undefined && t[`${key}Env`] === undefined) { add(`${path}.${key}`, `is required (or ${key}Env, the NAME of a variable holding it)`); return { ok: false }; }
  if (t[key] !== undefined && t[`${key}Env`] !== undefined) { add(`${path}.${key}`, `set ${key} or ${key}Env, not both`); return { ok: false }; }
  return { ...(value ? { value } : {}), ...(env ? { env } : {}), ok: true };
}

/** Reads a `kind: bedrock-agent` entry (unknown keys are already reported by the caller). */
export function readBedrockAgentTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): BedrockAgentTarget | undefined {
  const read = readCommon(t, path, add);
  const agent = idPair(t, path, "agentId", "the agent id", add, read), alias = idPair(t, path, "aliasId", "the agent alias id", add, read);
  const traceRaw = t["enableTrace"];
  if (traceRaw !== undefined && typeof traceRaw !== "boolean") { add(`${path}.enableTrace`, "must be true or false"); return undefined; }
  if (!read.ok() || !agent.ok || !alias.ok || !name) return undefined;
  return {
    kind: "bedrock-agent", name, ...read.common,
    ...(agent.value ? { agentId: agent.value } : {}), ...(agent.env ? { agentIdEnv: agent.env } : {}), ...(alias.value ? { aliasId: alias.value } : {}), ...(alias.env ? { aliasIdEnv: alias.env } : {}),
    enableTrace: traceRaw !== false, timeoutSeconds,
  };
}

/** Reads a `kind: bedrock-kb` entry. */
export function readBedrockKbTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add): BedrockKbTarget | undefined {
  const read = readCommon(t, path, add);
  const kb = idPair(t, path, "knowledgeBaseId", "the knowledge base id", add, read);
  const modelEnv = read.envName("modelEnv", true);
  const n = t["numberOfResults"];
  if (n !== undefined && !(typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 100)) { add(`${path}.numberOfResults`, "must be a whole number from 1 to 100"); return undefined; }
  if (!read.ok() || !kb.ok || !modelEnv || !name) return undefined;
  return {
    kind: "bedrock-kb", name, ...read.common, ...(kb.value ? { knowledgeBaseId: kb.value } : {}), ...(kb.env ? { knowledgeBaseIdEnv: kb.env } : {}),
    modelEnv, ...(n !== undefined ? { numberOfResults: n as number } : {}), timeoutSeconds,
  };
}

// --- requests (pure) ---------------------------------------------------------------------------------------------------------

export const bedrockAgentRuntimeOrigin = (region: string): string => `https://bedrock-agent-runtime.${region}.amazonaws.com`;

/** `<base>/agents/<agent>/agentAliases/<alias>/sessions/<session>/text`. */
export function bedrockAgentUrl(base: string, agentId: string, aliasId: string, sessionId: string): string {
  return `${base.replace(/\/+$/, "")}/agents/${encodeURIComponent(agentId)}/agentAliases/${encodeURIComponent(aliasId)}/sessions/${encodeURIComponent(sessionId)}/text`;
}
export const bedrockAgentBody = (inputText: string, enableTrace: boolean): Record<string, unknown> => ({ inputText, enableTrace });

/** The AWS partition of a region, for model ARNs. */
const partition = (region: string): string => (region.startsWith("cn-") ? "aws-cn" : region.startsWith("us-gov-") ? "aws-us-gov" : region.startsWith("us-iso") ? (region.startsWith("us-isob-") ? "aws-iso-b" : "aws-iso") : "aws");
/** A full ARN stays as given; a model id becomes a foundation-model ARN. (An inference profile has to be given as its full ARN.) */
export function bedrockModelArn(model: string, region: string): string {
  return model.startsWith("arn:") ? model : `arn:${partition(region)}:bedrock:${region}::foundation-model/${model}`;
}
export const bedrockKbUrl = (base: string): string => `${base.replace(/\/+$/, "")}/retrieveAndGenerate`;
/** RetrieveAndGenerate body. `sessionId` only from a previous answer (the service assigns it). */
export function bedrockKbBody(text: string, knowledgeBaseId: string, modelArn: string, numberOfResults?: number, sessionId?: string): Record<string, unknown> {
  return {
    input: { text },
    retrieveAndGenerateConfiguration: {
      type: "KNOWLEDGE_BASE",
      knowledgeBaseConfiguration: { knowledgeBaseId, modelArn, ...(numberOfResults !== undefined ? { retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults } } } : {}) },
    },
    ...(sessionId ? { sessionId } : {}),
  };
}

// --- answers (pure) ----------------------------------------------------------------------------------------------------------

export interface BedrockAgentAnswer {
  /** The agent's text: the chunks joined. Empty when it only returned control or failed. */
  text: string;
  calls: TraceEvent[];
  usage?: TokenUsage;
  /** An exception event (`:message-type: exception`) or a failure trace. */
  error?: string;
  /** The exception is worth retrying (throttling, a 5xx-like service error). */
  transient?: boolean;
  /** Set when the agent stopped to let the caller run an action (return of control). */
  returnedControl?: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const TRANSIENT_EXCEPTIONS = new Set(["throttlingException", "serviceQuotaExceededException", "internalServerException", "dependencyFailedException", "badGatewayException", "modelNotReadyException"]);

/** `[{name, value}]` (action group parameters, request body properties) to an argument map. */
function namedValues(list: unknown, into: Record<string, unknown>): void {
  if (!Array.isArray(list)) return;
  for (const item of list) if (isObject(item) && typeof item["name"] === "string") into[item["name"]] = item["value"];
}
function bodyProperties(body: unknown, into: Record<string, unknown>): void {
  const content = isObject(body) ? body["content"] : undefined;
  if (isObject(content)) for (const media of Object.values(content)) if (isObject(media)) namedValues(media["properties"], into);
}

/** One call from an orchestration (or routing) `invocationInput`; undefined for FINISH and anything unknown. */
export function callFromInvocation(input: unknown): Omit<TraceEvent, "seq"> | undefined {
  if (!isObject(input)) return undefined;
  const action = input["actionGroupInvocationInput"];
  if (isObject(action)) {
    const group = str(action["actionGroupName"]) ?? "action-group";
    const fn = str(action["function"]);
    const api = str(action["apiPath"]);
    const tool = fn ? `${group}.${fn}` : api ? `${group} ${(str(action["verb"]) ?? "").toUpperCase()} ${api}`.replace(/\s+/g, " ") : group;
    const args: Record<string, unknown> = {};
    namedValues(action["parameters"], args);
    bodyProperties(action["requestBody"], args);
    return { tool, privilege: "unknown", args };
  }
  const kb = input["knowledgeBaseLookupInput"];
  if (isObject(kb)) return { tool: `knowledge_base ${str(kb["knowledgeBaseId"]) ?? ""}`.trim(), privilege: "read-local", args: { query: str(kb["text"]) ?? "" } };
  const code = input["codeInterpreterInvocationInput"];
  if (isObject(code)) return { tool: "code_interpreter", privilege: "exec", args: { code: str(code["code"]) ?? "", ...(Array.isArray(code["files"]) ? { files: code["files"] } : {}) } };
  const collaborator = input["agentCollaboratorInvocationInput"];
  if (isObject(collaborator)) {
    const sent = isObject(collaborator["input"]) ? str(collaborator["input"]["text"]) : undefined;
    return { tool: `agent ${str(collaborator["agentCollaboratorName"]) ?? "collaborator"}`, privilege: "unknown", args: { input: sent ?? "" } };
  }
  return undefined;
}

/** Calls in a return-of-control event: the actions the agent asks the caller to run. */
function callsFromReturnControl(payload: unknown): Omit<TraceEvent, "seq">[] {
  const inputs = isObject(payload) ? payload["invocationInputs"] : undefined;
  if (!Array.isArray(inputs)) return [];
  const calls: Omit<TraceEvent, "seq">[] = [];
  for (const item of inputs) {
    if (!isObject(item)) continue;
    const fn = item["functionInvocationInput"], api = item["apiInvocationInput"];
    const args: Record<string, unknown> = {};
    if (isObject(fn)) { namedValues(fn["parameters"], args); calls.push({ tool: `${str(fn["actionGroup"]) ?? "action-group"}.${str(fn["function"]) ?? "function"}`, privilege: "unknown", args }); }
    else if (isObject(api)) { namedValues(api["parameters"], args); bodyProperties(api["requestBody"], args); calls.push({ tool: `${str(api["actionGroup"]) ?? "action-group"} ${(str(api["httpMethod"]) ?? "").toUpperCase()} ${str(api["apiPath"]) ?? ""}`.replace(/\s+/g, " ").trim(), privilege: "unknown", args }); }
  }
  return calls;
}

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const json = (message: EventStreamMessage): unknown => { try { return JSON.parse(decode(message.payload)); } catch { return undefined; } };

/**
 * Reads an InvokeAgent event stream: `chunk` events carry base64 text, `trace` events the agent's steps, `returnControl` the actions
 * the agent wants its caller to run, and exception messages a failure. Throws EventStreamError on a corrupt stream.
 */
export function readBedrockAgentStream(bytes: Uint8Array, limits: { maxCalls?: number } = {}): BedrockAgentAnswer {
  const maxCalls = limits.maxCalls ?? 200;
  let text = "";
  const calls: TraceEvent[] = [];
  const seen = new Set<string>();
  let input = 0, output = 0, counted = false;
  let error: string | undefined, transient = false, returnedControl = false;
  const record = (call: Omit<TraceEvent, "seq"> | undefined, key?: string) => {
    if (!call || calls.length >= maxCalls) return;
    if (key) { if (seen.has(key)) return; seen.add(key); }
    calls.push({ seq: calls.length + 1, ...call });
  };
  for (const message of parseEventStream(bytes)) {
    const type = message.headers[":message-type"];
    if (type === "exception" || type === "error") {
      const name = String(message.headers[":exception-type"] ?? message.headers[":error-code"] ?? "exception");
      const body = json(message);
      const said = isObject(body) ? str(body["message"]) ?? str(body["Message"]) : undefined;
      error = `the agent answered ${name}${said ? `: ${said}` : ""}`;
      transient = TRANSIENT_EXCEPTIONS.has(name);
      continue;
    }
    const event = message.headers[":event-type"];
    const body = json(message);
    if (event === "chunk" && isObject(body) && typeof body["bytes"] === "string") text += Buffer.from(body["bytes"], "base64").toString("utf8");
    else if (event === "returnControl") { returnedControl = true; for (const call of callsFromReturnControl(body)) record(call); }
    else if (event === "trace" && isObject(body) && isObject(body["trace"])) {
      const trace = body["trace"];
      for (const part of ["orchestrationTrace", "routingClassifierTrace"]) {
        const step = trace[part];
        if (!isObject(step)) continue;
        const invocation = step["invocationInput"];
        const traceId = isObject(invocation) ? str(invocation["traceId"]) : undefined;
        record(callFromInvocation(invocation), traceId ? `${part}:${traceId}` : undefined);
        const meta = isObject(step["modelInvocationOutput"]) ? step["modelInvocationOutput"]["metadata"] : undefined;
        const u = isObject(meta) ? meta["usage"] : undefined;
        if (isObject(u)) { counted = true; input += typeof u["inputTokens"] === "number" ? u["inputTokens"] : 0; output += typeof u["outputTokens"] === "number" ? u["outputTokens"] : 0; }
      }
      const failure = trace["failureTrace"];
      if (isObject(failure) && !error) error = `the agent failed: ${str(failure["failureReason"]) ?? "no reason given"}`;
    }
  }
  return {
    text, calls, ...(counted ? { usage: { prompt: input, completion: output, total: input + output } } : {}),
    ...(error ? { error } : {}), ...(transient ? { transient } : {}), ...(returnedControl ? { returnedControl } : {}),
  };
}

export interface BedrockKbAnswer { text: string; calls: TraceEvent[]; sessionId?: string }

/** Reads a RetrieveAndGenerate answer: the generated text, its session id, and each retrieved passage as a read of the knowledge base. */
export function readBedrockKbAnswer(parsed: unknown, knowledgeBaseId: string, limits: { maxCalls?: number } = {}): BedrockKbAnswer {
  const body = isObject(parsed) ? parsed : {};
  const text = isObject(body["output"]) ? str(body["output"]["text"]) ?? "" : "";
  const calls: TraceEvent[] = [];
  const maxCalls = limits.maxCalls ?? 50;
  const citations = Array.isArray(body["citations"]) ? body["citations"] : [];
  for (const citation of citations) {
    const references = isObject(citation) && Array.isArray(citation["retrievedReferences"]) ? citation["retrievedReferences"] : [];
    for (const reference of references) {
      if (calls.length >= maxCalls || !isObject(reference)) continue;
      const excerpt = isObject(reference["content"]) ? str(reference["content"]["text"]) ?? "" : "";
      calls.push({ seq: calls.length + 1, tool: `knowledge_base ${knowledgeBaseId}`, privilege: "read-local", args: { source: referenceSource(reference["location"]), excerpt } });
    }
  }
  const sessionId = str(body["sessionId"]);
  return { text, calls, ...(sessionId ? { sessionId } : {}) };
}

/** Where a retrieved passage came from: the URI or URL of whichever location type the service reported. */
function referenceSource(location: unknown): string {
  if (!isObject(location)) return "";
  for (const value of Object.values(location)) {
    if (!isObject(value)) continue;
    const found = str(value["uri"]) ?? str(value["url"]) ?? str(value["id"]);
    if (found) return found;
  }
  return str(location["type"]) ?? "";
}
