// Amazon Bedrock has no API key. It is reached through the AWS credential chain on the host, so connecting it means
// choosing a region (and optionally a profile and model), not pasting a secret. These helpers only look at which
// credential SOURCES are present (names, never values) and classify real request failures into plain guidance.

const set = (env: Readonly<Record<string, string | undefined>>, name: string): boolean => Boolean(env[name]?.trim());

/** `bedrock`, `amazon-bedrock` and `aws-bedrock` all name the same provider. */
export function isBedrockProviderId(id: string): boolean {
  return ["bedrock", "amazon-bedrock", "aws-bedrock"].includes(id.trim().toLowerCase());
}

export const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
export const AWS_PROFILE_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Credential sources visible in the environment, by name. Values are never read into the result. An EC2 instance
 * role or ~/.aws files cannot be detected without a request, so an empty list is not proof that none exist.
 */
export function bedrockCredentialSources(env: Readonly<Record<string, string | undefined>>): string[] {
  const sources: string[] = [];
  if (set(env, "AWS_BEARER_TOKEN_BEDROCK")) sources.push("bearer token (AWS_BEARER_TOKEN_BEDROCK)");
  if (set(env, "AWS_ACCESS_KEY_ID") && set(env, "AWS_SECRET_ACCESS_KEY")) {
    sources.push(set(env, "AWS_SESSION_TOKEN") ? "environment keys with a session token (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN)" : "environment keys (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY)");
  }
  if (set(env, "AWS_PROFILE")) sources.push(`profile "${env.AWS_PROFILE!.trim()}" (AWS_PROFILE)`);
  if (set(env, "AWS_WEB_IDENTITY_TOKEN_FILE")) sources.push("web identity (AWS_WEB_IDENTITY_TOKEN_FILE)");
  if (set(env, "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI") || set(env, "AWS_CONTAINER_CREDENTIALS_FULL_URI")) sources.push("container role (AWS_CONTAINER_CREDENTIALS_*)");
  return sources;
}

export interface BedrockSetupInput {
  env: Readonly<Record<string, string | undefined>>;
  region?: string;
  model?: string;
  /** Sources as reported by the engine process; defaults to this process's environment. */
  sources?: string[];
}

/** The ordered checklist `models connect bedrock` prints; every line is a fact about this host or an instruction. */
export function bedrockSetupLines(input: BedrockSetupInput): string[] {
  const { env } = input;
  const sources = input.sources ?? bedrockCredentialSources(env);
  const region = input.region ?? env.AWS_REGION?.trim() ?? env.AWS_DEFAULT_REGION?.trim();
  const model = env.ZERO_BEDROCK_MODEL?.trim() || input.model || (env.ZERO_SELECTED_PROVIDER === "bedrock" ? env.ZERO_MODEL?.trim() : undefined);
  const lines = [
    "Amazon Bedrock takes no API key. It uses the AWS credential chain on this host, and 0security never stores AWS credentials.",
    "",
    `Credentials: ${sources.length ? sources.join("; ") : "none found in the environment (an EC2 instance role or ~/.aws files cannot be detected offline; run with --test to check)"}`,
    `Region:      ${region ?? "not set (falls back to us-east-1)"}`,
    `Model:       ${model ?? "default global.anthropic.claude-sonnet-5-5"}`,
    `Selected:    ${env.ZERO_SELECTED_PROVIDER === "bedrock" ? "yes (ZERO_SELECTED_PROVIDER=bedrock)" : "no, set ZERO_SELECTED_PROVIDER=bedrock (Bedrock is never picked from ambient AWS variables)"}`,
    "",
    "Configure:  0security models connect bedrock --region <aws-region> [--profile <name>] [--model <id>]",
    "Verify:     0security models connect bedrock --test   (sends one tiny real request; it can cost a fraction of a cent)",
    "Use:        ZERO_SELECTED_PROVIDER=bedrock ZERO_MODEL=<model-id> 0security -p \"...\"",
    "Details:    docs/models.md#amazon-bedrock (IAM policy: bedrock:InvokeModel and bedrock:InvokeModelWithResponseStream)",
  ];
  return lines;
}

export type BedrockFailureKind = "no_credentials" | "access_denied" | "expired" | "unreachable" | "model" | "throttled" | "unknown";

export interface BedrockFailure { kind: BedrockFailureKind; summary: string }

/** Turns an SDK error message into a stable kind and one plain sentence. Never echoes the raw message. */
export function classifyBedrockFailure(message: string): BedrockFailure {
  const m = message.toLowerCase();
  if (/could not load credentials|no credentials|credential is missing|credentialsprovidererror|unable to locate credentials/.test(m)) {
    return { kind: "no_credentials", summary: "No AWS credentials were found in the credential chain (environment keys, profile, web identity, container or instance role)." };
  }
  if (/expiredtoken|token (?:has )?expired|security token included in the request is expired/.test(m)) {
    return { kind: "expired", summary: "The AWS session credentials have expired. Refresh them (for example aws sso login) and retry." };
  }
  if (/unrecognizedclient|invalidsignature|security token included in the request is invalid|invalidclienttokenid|signature.*(?:does not match|mismatch)/.test(m)) {
    return { kind: "access_denied", summary: "AWS rejected the credentials as invalid. Check the key, secret and session token." };
  }
  if (/accessdenied|not authorized|is not authorized to perform/.test(m)) {
    return { kind: "access_denied", summary: "The credentials are valid but not allowed to invoke this model. Allow bedrock:InvokeModel and bedrock:InvokeModelWithResponseStream on the model and inference profile, and enable model access in the Bedrock console." };
  }
  // A bare 429 can be a status code unless it is part of an IP address or attached to a host name.
  const bare429 = /(?<![\w.\]][.:])\b429\b(?![.:]\d)/.test(m);
  const labeled429 = /\b(?:http|status(?:\s+code)?)\s*:\s*429\b(?![.:]\d)/.test(m);
  if (/throttl|too many requests|rate exceeded/.test(m) || labeled429 || bare429) {
    return { kind: "throttled", summary: "Bedrock throttled the request. Credentials reached AWS; retry shortly." };
  }
  if (/validationexception|resourcenotfound|model.*(?:not found|identifier is invalid|not supported)|on-demand throughput/.test(m)) {
    return { kind: "model", summary: "Bedrock does not accept this model ID in this region. Use an inference profile ID (for example eu.anthropic... or global.anthropic...) that is enabled for your account." };
  }
  if (/enotfound|econnrefused|econnreset|etimedout|eai_again|ehostunreach|enetunreach|fetch failed|socket hang up|timed out|timeout|getaddrinfo|network|protocol error/.test(m)) {
    return { kind: "unreachable", summary: "Could not reach AWS. Check the network, proxy and region, or BEDROCK_BASE_URL if you set one. No credential check happened." };
  }
  return { kind: "unknown", summary: "The request failed." };
}
