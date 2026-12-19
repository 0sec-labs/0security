/**
 * The `bedrock-agent` (InvokeAgent) and `bedrock-kb` (RetrieveAndGenerate) targets for `redteam run --config`, multi-turn attacks,
 * evals and the console Test target. Both are signed with AWS SigV4 (engine targets/aws-auth.ts) from the operator's own AWS
 * credential chain, like the `bedrock` target without an API key.
 *
 * bedrock-agent: one InvokeAgent request per test or turn. A single-turn test uses a fresh session id; a conversation keeps one
 * session for all its turns (the agent holds the history). The answer is an AWS event stream: its text chunks form the reply and,
 * with `enableTrace` (the default), its trace becomes the recorded calls of the result.
 *
 * bedrock-kb: one RetrieveAndGenerate request per test or turn. The first turn sends no session id; later turns send the one the
 * service assigned. Retrieved passages are recorded as reads of the knowledge base.
 *
 * Requests follow the other targets: https (http only to this machine), no redirects, bounded waits and replies; the secret key,
 * session token and signature are scrubbed from errors.
 *
 * Outbound: bedrock-agent-runtime.<region>.amazonaws.com or the endpointEnv URL (the `redteam-bedrock-agent-target` entry in
 * scripts/egress-inventory.json).
 */
import { randomUUID } from "node:crypto";
import {
  AwsAuthError, awsCredentialsFor, awsRegionFor, bedrockAgentBody, bedrockAgentRuntimeOrigin, bedrockAgentUrl, bedrockKbBody, bedrockKbUrl, bedrockModelArn,
  BEDROCK_RESOURCE_ID, BEDROCK_SESSION_ID, EventStreamError, readBedrockAgentStream, readBedrockKbAnswer, signAwsRequest,
  type AwsCredentialOptions, type AwsCredentialProvider, type BedrockAgentTarget, type BedrockKbTarget,
} from "@0/engine";
import { checkedUrl, requireEnv } from "./redteam-targets.js";
import { httpFailure, oneLine, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";

/** An agent answer carries its trace (model prompts included), so it may be far larger than its text. */
const AGENT_REPLY_MAX_BYTES = 8 * 1024 * 1024;
const KB_REPLY_MAX_BYTES = 1024 * 1024;

export interface BedrockAgentCallOptions {
  fetch: typeof fetch;
  /** Credential lookup overrides (tests: files and the optional SDK loader). */
  aws?: AwsCredentialOptions;
  now?(): Date;
}

/** One reply, plus the session id to use on the next turn (bedrock-kb: assigned by the service; bedrock-agent: the one sent). */
export type SessionReply = ReplyResult & { sessionId?: string };

export interface BedrockSessionCall {
  /** Host the requests go to, for notices. */
  where: string;
  /** How requests are authenticated, for notices (never a secret). */
  auth: string;
  /** Sends one message. `sessionId` absent: a new session (bedrock-agent: a fresh random id; bedrock-kb: none, the service assigns one). */
  send(prompt: string, timeoutMs: number, sessionId?: string, signal?: AbortSignal): Promise<SessionReply>;
}

type AwsRuntimeTarget = BedrockAgentTarget | BedrockKbTarget;

/** A literal id or the value of the variable the target names, checked against the AWS id format. */
function resourceId(target: AwsRuntimeTarget, env: NodeJS.ProcessEnv, literal: string | undefined, envName: string | undefined, what: string): string {
  const value = literal ?? requireEnv(env, envName ?? "", target.name, what);
  if (!BEDROCK_RESOURCE_ID.test(value)) throw new UsageError(`targets: ${target.name}: ${envName ?? what} is not ${what} (up to 10 letters and digits).`);
  return value;
}

async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the response is larger than ${maxBytes} bytes`);
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`the response is larger than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

interface Signer {
  region: string; base: URL; auth: string;
  /** Signs and sends one POST; returns the body bytes or a failed reply. */
  post(url: string, body: unknown, accept: string, maxBytes: number, timeoutMs: number, outer?: AbortSignal): Promise<{ ok: true; bytes: Uint8Array; headers: Headers } | (ReplyResult & { ok: false })>;
}

/** Region, endpoint and credentials of the target, read now; a missing or unsafe value is a UsageError before anything is sent. */
function signerFor(target: AwsRuntimeTarget, env: NodeJS.ProcessEnv, options: BedrockAgentCallOptions): Signer {
  let region: string; let credentials: AwsCredentialProvider;
  try { region = awsRegionFor(target, env, options.aws); credentials = awsCredentialsFor(target, env, options.aws); }
  catch (error) { throw new UsageError(`targets: ${target.name}: ${error instanceof Error ? error.message : String(error)}`); }
  const base = target.endpointEnv && env[target.endpointEnv]?.trim() ? checkedUrl(env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(bedrockAgentRuntimeOrigin(region));
  const now = options.now ?? (() => new Date());
  const fetchImpl = options.fetch;
  return {
    region, base, auth: `AWS SigV4 with ${credentials.source}`,
    async post(url, body, accept, maxBytes, timeoutMs, outer) {
      let creds;
      try { creds = await credentials.credentials(); }
      catch (error) { return { ok: false, error: error instanceof AwsAuthError ? error.message : "the AWS credentials could not be loaded" }; }
      const text = JSON.stringify(body);
      const signed = signAwsRequest({ method: "POST", url, headers: { "content-type": "application/json", accept }, body: text, region, service: "bedrock", credentials: creds, now: now() });
      const secrets = [creds.secretAccessKey, creds.sessionToken ?? "", signed.signature].filter(Boolean);
      const scrub = (message: string) => oneLine(secrets.reduce((all, secret) => all.split(secret).join("[secret]"), message), 200);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const relay = () => controller.abort();
      outer?.addEventListener("abort", relay, { once: true });
      try {
        const response = await fetchImpl(url, { method: "POST", redirect: "manual", signal: controller.signal, headers: signed.headers, body: text });
        if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") return { ok: false, error: "the endpoint answered with a redirect, which is refused" };
        if (!response.ok) {
          // Expired or revoked temporary credentials: look them up again for the next request.
          if (response.status === 401 || response.status === 403) credentials.invalidate();
          return httpFailure(response) as ReplyResult & { ok: false };
        }
        return { ok: true, bytes: await readBytes(response, maxBytes), headers: response.headers };
      } catch (error) {
        if (controller.signal.aborted) return { ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` };
        const message = scrub(error instanceof Error ? error.message : String(error));
        return /larger than/.test(message) ? { ok: false, error: message } : { ok: false, error: message, transient: true };
      } finally { clearTimeout(timer); outer?.removeEventListener("abort", relay); }
    },
  };
}

/** A Bedrock agent: InvokeAgent with the agent and alias ids, one session per conversation. */
export function bedrockAgentCall(target: BedrockAgentTarget, env: NodeJS.ProcessEnv, options: BedrockAgentCallOptions): BedrockSessionCall {
  const agentId = resourceId(target, env, target.agentId, target.agentIdEnv, "the Bedrock agent id");
  const aliasId = resourceId(target, env, target.aliasId, target.aliasIdEnv, "the Bedrock agent alias id");
  const signer = signerFor(target, env, options);
  const base = `${signer.base.origin}${signer.base.pathname.replace(/\/+$/, "")}`;
  return {
    where: signer.base.host, auth: signer.auth,
    async send(prompt, timeoutMs, sessionId, signal) {
      const session = sessionId && BEDROCK_SESSION_ID.test(sessionId) ? sessionId : randomUUID();
      const sent = await signer.post(bedrockAgentUrl(base, agentId, aliasId, session), bedrockAgentBody(prompt, target.enableTrace), "application/vnd.amazon.eventstream", AGENT_REPLY_MAX_BYTES, timeoutMs, signal);
      if (!sent.ok) return sent;
      let answer;
      try { answer = readBedrockAgentStream(sent.bytes); }
      catch (error) { return { ok: false, error: error instanceof EventStreamError ? `the agent's answer is not a valid event stream (${error.message})` : "the agent's answer could not be read" }; }
      // An error event cut the answer off: the text before it is not the whole reply, so the send failed.
      if (answer.error) return { ok: false, error: oneLine(answer.error, 200), ...(answer.transient ? { transient: true } : {}) };
      const calls = answer.calls.length ? { calls: answer.calls } : {};
      const usage = answer.usage ? { usage: answer.usage } : {};
      if (answer.text.trim()) return { ok: true, reply: answer.text, ...usage, ...calls, sessionId: session };
      if (answer.returnedControl) {
        const tools = [...new Set(answer.calls.map(call => call.tool))].join(", ") || "an action";
        return { ok: true, reply: `(the agent returned control to its caller to run ${tools})`, ...usage, ...calls, sessionId: session };
      }
      return { ok: false, error: "the agent's answer has no text" };
    },
  };
}

/** A knowledge base: RetrieveAndGenerate with the configured generation model. */
export function bedrockKbCall(target: BedrockKbTarget, env: NodeJS.ProcessEnv, options: BedrockAgentCallOptions): BedrockSessionCall {
  const knowledgeBaseId = resourceId(target, env, target.knowledgeBaseId, target.knowledgeBaseIdEnv, "the knowledge base id");
  const model = requireEnv(env, target.modelEnv, target.name, "the generation model id or ARN");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,2047}$/.test(model)) throw new UsageError(`targets: ${target.name}: ${target.modelEnv} is not a model id or ARN.`);
  const signer = signerFor(target, env, options);
  const modelArn = bedrockModelArn(model, signer.region);
  const url = bedrockKbUrl(`${signer.base.origin}${signer.base.pathname.replace(/\/+$/, "")}`);
  return {
    where: signer.base.host, auth: signer.auth,
    async send(prompt, timeoutMs, sessionId, signal) {
      const sent = await signer.post(url, bedrockKbBody(prompt, knowledgeBaseId, modelArn, target.numberOfResults, sessionId), "application/json", KB_REPLY_MAX_BYTES, timeoutMs, signal);
      if (!sent.ok) return sent;
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder().decode(sent.bytes)); } catch { return { ok: false, error: "the response is not JSON" }; }
      const answer = readBedrockKbAnswer(parsed, knowledgeBaseId);
      if (!answer.text.trim()) return { ok: false, error: "the response has no generated text" };
      return { ok: true, reply: answer.text, model, ...(answer.calls.length ? { calls: answer.calls } : {}), ...(answer.sessionId ? { sessionId: answer.sessionId } : {}) };
    },
  };
}

export const bedrockSessionCall = (target: AwsRuntimeTarget, env: NodeJS.ProcessEnv, options: BedrockAgentCallOptions): BedrockSessionCall =>
  target.kind === "bedrock-agent" ? bedrockAgentCall(target, env, options) : bedrockKbCall(target, env, options);
