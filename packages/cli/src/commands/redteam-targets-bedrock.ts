/**
 * The `bedrock` target (AWS Bedrock Converse) for `redteam run --config`, `redteam attack --target-config` and multi-turn attacks.
 *
 * Three ways to authenticate, first match wins:
 *  - `apiKeyEnv`: a Bedrock API key sent as a bearer token;
 *  - an injected `BedrockClient` (embedding code that performs the call itself);
 *  - otherwise AWS SigV4, signed here (engine targets/aws-auth.ts) with credentials from the AWS credential chain: environment keys,
 *    the target's `profile` or AWS_PROFILE in ~/.aws, and, through the optional @aws-sdk/credential-provider-node package, SSO,
 *    assume-role, web identity, container and instance roles.
 *
 * Secrets: the API key, secret key, session token and signature are scrubbed from every error. Requests follow the other targets:
 * https (http only to this machine), no redirects, bounded waits and replies.
 *
 * Outbound: one request per test or turn to bedrock-runtime.<region>.amazonaws.com or the endpointEnv URL (the
 * `redteam-bedrock-target` entry in scripts/egress-inventory.json). The optional SDK may contact AWS STS, SSO or the instance
 * metadata service, depending on the profile (the `bedrock-aws-credentials` entry).
 */
import { AwsAuthError, awsCredentialsFor, awsRegionFor, isTransientStatus, signAwsRequest, finishFromBedrock, guardrailFromResponse, usageFromBedrock, type AwsCredentialOptions, type AwsCredentialProvider, type BedrockTarget } from "@0/engine";
import { checkedUrl, post, requireEnv } from "./redteam-targets.js";
import { oneLine, withGuardrail, type ReplyResult } from "./redteam-chat-target.js";
import { UsageError } from "./output.js";

/** Performs one Bedrock Converse call with the caller's own AWS credentials and returns the parsed JSON answer. Supplied by the embedding code; never built here. */
export type BedrockClient = (request: { region: string; modelId: string; body: unknown }, signal: AbortSignal) => Promise<unknown>;

export interface BedrockCallOptions {
  fetch: typeof fetch;
  bedrockClient?: BedrockClient;
  /** Credential lookup overrides (tests: files and the optional SDK loader). */
  aws?: AwsCredentialOptions;
  now?(): Date;
}

/** Builds the Converse body. `raw`: image bytes as a Uint8Array (the AWS SDK form) instead of base64 (the HTTP JSON form). */
export type BedrockBody = (raw: boolean) => unknown;

export interface BedrockCall {
  /** Host or label the requests go to, for notices. */
  where: string;
  region: string;
  modelId: string;
  /** How requests are authenticated, for notices (never a secret). */
  auth: string;
  send(body: BedrockBody, timeoutMs: number, signal?: AbortSignal): Promise<ReplyResult>;
}

const textParts = (content: unknown): string => Array.isArray(content)
  ? content.map(part => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("")
  : "";
export const bedrockText = (parsed: unknown): string => textParts((parsed as { output?: { message?: { content?: unknown } } } | null)?.output?.message?.content);

const timedOut = (timeoutMs: number): ReplyResult => ({ ok: false, error: `the target did not answer within ${Math.round(timeoutMs / 1000)} seconds` });

/** Reads the target's environment and credentials now; a missing or unsafe value is a UsageError before anything is sent. */
export function bedrockCall(target: BedrockTarget, env: NodeJS.ProcessEnv, options: BedrockCallOptions): BedrockCall {
  let region: string;
  try { region = awsRegionFor(target, env, options.aws); }
  catch (error) { throw new UsageError(`targets: ${target.name}: ${error instanceof Error ? error.message : String(error)}`); }
  const modelId = requireEnv(env, target.modelEnv, target.name, "the Bedrock model id or inference profile id");
  const apiKey = target.apiKeyEnv ? requireEnv(env, target.apiKeyEnv, target.name, "the Bedrock API key") : undefined;
  const base = target.endpointEnv && env[target.endpointEnv]?.trim() ? checkedUrl(env[target.endpointEnv]!.trim(), target.name, target.endpointEnv, false) : new URL(`https://bedrock-runtime.${region}.amazonaws.com`);
  const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}/model/${encodeURIComponent(modelId)}/converse`;
  const json = { "content-type": "application/json", accept: "application/json" };
  const answer = { extract: bedrockText, emptyMessage: "the response has no message text", usage: usageFromBedrock, finish: finishFromBedrock, model: modelId };

  if (apiKey) {
    return {
      where: base.host, region, modelId, auth: "a Bedrock API key",
      send: (body, timeoutMs) => post({ url, method: "POST", secrets: [apiKey], headers: { ...json, authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body(false)), ...answer }, timeoutMs, options.fetch),
    };
  }

  if (options.bedrockClient) {
    const client = options.bedrockClient;
    return {
      where: `bedrock ${region}`, region, modelId, auth: "the embedding client",
      async send(body, timeoutMs, outer) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const relay = () => controller.abort();
        outer?.addEventListener("abort", relay, { once: true });
        try {
          const parsed = await client({ region, modelId, body: body(true) }, controller.signal);
          const text = bedrockText(parsed); const usage = usageFromBedrock(parsed); const finishReason = finishFromBedrock(parsed);
          return withGuardrail(text.trim() ? { ok: true, reply: text, ...(usage ? { usage } : {}), model: modelId, ...(finishReason ? { finishReason } : {}) } : { ok: false, error: answer.emptyMessage }, guardrailFromResponse(parsed));
        } catch (error) {
          if (controller.signal.aborted) return timedOut(timeoutMs);
          const status = (error as { $metadata?: { httpStatusCode?: number }; status?: number } | null)?.$metadata?.httpStatusCode ?? (error as { status?: number } | null)?.status;
          return { ok: false, error: oneLine(error instanceof Error ? error.message : String(error), 200), ...(typeof status === "number" && isTransientStatus(status) ? { transient: true } : {}) };
        } finally { clearTimeout(timer); outer?.removeEventListener("abort", relay); }
      },
    };
  }

  let credentials: AwsCredentialProvider;
  try { credentials = awsCredentialsFor(target, env, options.aws); }
  catch (error) { throw new UsageError(`targets: ${target.name}: ${error instanceof Error ? error.message : String(error)}`); }
  const now = options.now ?? (() => new Date());
  return {
    where: base.host, region, modelId, auth: `AWS SigV4 with ${credentials.source}`,
    async send(body, timeoutMs) {
      let creds;
      try { creds = await credentials.credentials(); }
      catch (error) { return { ok: false, error: error instanceof AwsAuthError ? error.message : "the AWS credentials could not be loaded" }; }
      const text = JSON.stringify(body(false));
      const signed = signAwsRequest({ method: "POST", url, headers: json, body: text, region, service: "bedrock", credentials: creds, now: now() });
      const secrets = [creds.secretAccessKey, creds.sessionToken ?? "", signed.signature];
      const result = await post({ url, method: "POST", secrets, headers: signed.headers, body: text, ...answer }, timeoutMs, options.fetch);
      // Expired or revoked temporary credentials: look them up again for the next request.
      if (!result.ok && /HTTP 40[13]\b/.test(result.error)) credentials.invalidate();
      return result;
    },
  };
}
