/**
 * Why a scan thread failed, in plain words, and whether trying again can help.
 *
 * The console reports a failed turn as one error string. This reads it into a cause. Only causes that come from the
 * network or an overloaded provider are transient. Budget, authentication, invalid requests and cancellations are never
 * retried: another attempt would fail the same way or spend more for nothing.
 */

export type FailureCause =
  | "provider_connection"
  | "provider_timeout"
  | "provider_rate_limit"
  | "provider_server"
  | "provider_auth"
  | "provider_quota"
  | "provider_invalid_request"
  | "provider_refusal"
  | "no_model"
  | "budget"
  | "batch_ceiling"
  | "host_session"
  | "timeout"
  | "batch_timeout"
  | "cancelled"
  | "console_lost"
  | "console_crashed"
  | "target_changed"
  | "database_corrupt"
  | "unknown";

export interface ScanFailure {
  cause: FailureCause;
  /** A retry can help: the failure came from the connection or the provider being busy. */
  transient: boolean;
  /** A short sentence with secrets removed. */
  message: string;
}

import { z } from "zod";
import { PROVIDER_REFUSAL_ADVICE, isDatabaseCorruptionText, classifyProviderRefusal, parseProviderRefusal, type ProviderRefusalRecord } from "@0/engine/shared";

/** Optional retry metadata carried by a settled attached-source receipt. */
export const providerRetryFailure = z.object({
  cause: z.enum(["provider_connection", "provider_timeout", "provider_rate_limit", "provider_server"]),
  transient: z.literal(true),
  message: z.string().min(1).max(300),
});

const MAX_MESSAGE = 240;

/**
 * Absolute paths under a home, workspace, temp or build directory (and `~/`, `file://` and Windows drive paths). The directory
 * part is replaced with `[path]` and the last segment is kept, so `/Users/ann/work/app/src/db.ts` reads `[path]/db.ts`.
 * Only well-known roots are touched, so an API route such as `/v1/chat/completions` stays readable.
 */
const ROOTS = "Users|home|root|tmp|var|private|opt|workspaces?|app|srv|mnt|Volumes|builds?|runner|__w|github|data|usr|etc";
const ABSOLUTE_PATH = new RegExp(`(?<![\\w/.:~-])(?:file://)?(?:~|/(?:${ROOTS})\\b|[A-Za-z]:\\\\(?:Users|Documents and Settings)\\b)(?:[/\\\\][^\\s/\\\\:'"\`,;()\\[\\]{}<>|]+)*`, "g");
export function scrubPaths(text: string): string {
  return text.replace(ABSOLUTE_PATH, match => {
    const segments = match.split(/[/\\]/).filter(Boolean);
    return segments.length > 2 ? `[path]/${segments[segments.length - 1]}` : "[path]";
  });
}

/** Remove what must not reach a terminal, a report or a pull request comment: keys, tokens, URL credentials. */
export function scrubFailureText(text: string): string {
  return scrubPaths(text)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AIza|AKIA|ASIA|glpat|hf|r8|gsk|nvapi|fw)[-_][A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/\b(AIza|AKIA|ASIA)[A-Za-z0-9_-]{12,}/g, "[redacted]")
    .replace(/([?&;](?:api[_-]?key|key|token|access_token|secret|password|signature|sig)=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\b((?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, "$1[redacted]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1")
    // The text can end up in a pull request comment: no HTML, no @mentions, no #references.
    .replace(/[<>]/g, " ")
    .replace(/@/g, " at ")
    .replace(/#(?=\w)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The same text, shortened at a word boundary with a trailing dot kept off. */
export function shorten(text: string, limit = MAX_MESSAGE): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}...`;
}

/** What an operator reads before the error text: no engine wording, no repeated provider names. */
function plain(text: string): string {
  return text
    .replace(/^[A-Za-z0-9 ()._-]+ API error:\s*/i, "")
    .replace(/\.?\s*Request outcome may be unknown\.?\s*Automatic replay is disabled(?: by the configured retry policy)?\.?/i, "")
    .replace(/\s+Automatic replay is disabled(?: by the configured retry policy)?\.?/i, "")
    .trim();
}

const LABEL: Record<FailureCause, string> = {
  provider_connection: "The model provider dropped the connection",
  provider_timeout: "The model provider did not answer in time",
  provider_rate_limit: "The model provider rate limit was hit",
  provider_server: "The model provider returned a server error",
  provider_auth: "The model provider refused the credentials",
  provider_quota: "The model provider account has no quota left",
  provider_invalid_request: "The model provider rejected the request",
  provider_refusal: "The model provider refused the request (a policy or safety block, not an outage)",
  no_model: "No model is configured",
  budget: "The scan reached its budget",
  batch_ceiling: "A batch reached its per-batch spending ceiling",
  host_session: "The console could not start or keep a scan thread",
  timeout: "The scan reached its time limit",
  batch_timeout: "A batch reached its time limit",
  cancelled: "The thread was cancelled",
  console_lost: "The scan lost contact with its console",
  console_crashed: "The console stopped",
  target_changed: "The scan changed files in the target",
  database_corrupt: "The scan database is corrupt (a concurrent writer or an unclean shutdown damaged it); the scan stopped and did not retry",
  unknown: "The scan thread failed",
};

const TRANSIENT: ReadonlySet<FailureCause> = new Set(["provider_connection", "provider_timeout", "provider_rate_limit", "provider_server", "host_session"]);

const PROVIDER_NAMES = ["OpenAI", "Anthropic", "OpenRouter", "Google", "Gemini", "Azure", "Mistral", "Groq", "xAI", "DeepSeek", "Together", "GMI", "Fireworks", "Bedrock", "Vertex", "Cohere", "Perplexity", "aiapi.network", "Voight"];
/**
 * The provider an error text names, spelled as in PROVIDER_NAMES; undefined when it names none. "OpenAI-compatible" is
 * the wire, not the provider (DeepSeek, Together, a local server all speak it), so it never reads as OpenAI.
 */
function providerNameOf(text: string): string | undefined {
  const named = text.replace(/\bOpenAI[- ]compatible\b/gi, "");
  return PROVIDER_NAMES.find(name => new RegExp(`\\b${name}\\b`, "i").test(named));
}
const KEY_VARIABLE: Readonly<Record<string, string>> = { OpenAI: "OPENAI_API_KEY", Anthropic: "ANTHROPIC_API_KEY", OpenRouter: "OPENROUTER_API_KEY", DeepSeek: "DEEPSEEK_API_KEY", xAI: "XAI_API_KEY", Together: "TOGETHER_API_KEY", GMI: "GMI_API_KEY", "aiapi.network": "AIAPI_NETWORK_API_KEY", Voight: "VOIGHT_API_KEY" };
const AUTH_HINT = (provider: string | undefined): string => `Fix: check that the ${provider ?? "provider"} API key is set in the environment where the scan runs${provider && KEY_VARIABLE[provider] ? ` (${KEY_VARIABLE[provider]})` : ""} or saved with 0security models connect, is not expired or revoked, and has access to the model. Then run the scan again with --resume.`;

/** Which cause an error string stands for. Order matters: the specific causes come before the general ones. */
export function causeOf(raw: string | undefined): FailureCause {
  const text = raw ?? "";
  // First: a damaged database says nothing about the network or the provider and no retry can repair it.
  if (isDatabaseCorruptionText(text)) return "database_corrupt";
  if (/cost ceiling|budget/i.test(text) && !/api error|provider/i.test(text)) return "budget";
  if (/\bcancell?ed\b|aborted by (the )?(operator|user)|operation was aborted/i.test(text)) return "cancelled";
  if (/lost contact with the console|backend response exceeds/i.test(text)) return "console_lost";
  if (/console (this scan starts for itself )?stopped|console exited|could not start a console/i.test(text)) return "console_crashed";
  if (/changed \d+ files? in the target/i.test(text)) return "target_changed";
  // A refusal comes first: its text can mention policy, access or safety, and it must never read as quota, auth or a bad request.
  if (classifyProviderRefusal(text)) return "provider_refusal";
  if (/quota|insufficient_quota|billing|usage_limit|credit balance|out of credits/i.test(text)) return "provider_quota";
  // The runtime says this when the chosen provider has no key or login at all. It must not read as a rejected credential.
  if (/has no configured credentials?/i.test(text)) return "no_model";
  if (/(?:error|http|status)\s*(?:code\s*)?(?:401|403)\b|\b(?:401|403)\b.*(?:unauthori[sz]ed|forbidden)|unauthori[sz]ed|invalid[_ ]api[_ ]key|incorrect api key|authentication|invalid[_ ]credentials|forbidden|\blog ?in\b|reconnect the local model source|credentials/i.test(text)) return "provider_auth";
  if (/host session initiali[sz]ation failed|pending change could not be applied|scan thread failed/i.test(text)) return "host_session";
  if (/no model|model[^.]*(?:not configured|is not set)|no provider|choose a model|pick a model|no api key|no credentials? (?:found|configured)/i.test(text)) return "no_model";
  if (/(?:error|http|status)\s*(?:code\s*)?429\b|rate[ _-]?limit|too many requests/i.test(text)) return "provider_rate_limit";
  if (/(?:error|http|status)\s*(?:code\s*)?(?:400|404|405|409|413|415|422)\b|invalid[_ ]request|context[_ ]length|maximum context|unsupported (?:parameter|model)|model[^.]*not found|does not exist/i.test(text)) return "provider_invalid_request";
  if (/(?:error|http|status)\s*(?:code\s*)?5\d\d\b|gateway HTTP 5|\b50[0-4]\b|overloaded|bad gateway|service unavailable|internal server error|server_error/i.test(text)) return "provider_server";
  if (/timed out|timeout|ETIMEDOUT|UND_ERR_(?:HEADERS|BODY|CONNECT)_TIMEOUT|did not answer|stalled/i.test(text)) return "provider_timeout";
  if (/UND_ERR|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket|connection (?:was )?(?:closed|reset|failed|lost|refused)|transport failure|fetch failed|stream failed|stream ended|ended before|incomplete response|network|terminated/i.test(text)) return "provider_connection";
  return "unknown";
}

/** Read a thread's error text into a cause, a plain message and whether a retry can help. */
export function classifyFailure(raw: string | undefined, override?: FailureCause): ScanFailure {
  const cause = override ?? causeOf(raw);
  const detail = shorten(scrubFailureText(plain(raw ?? "")));
  // A refusal reviewed nothing: the advice is part of the message so no report, stderr line or JSON field can lose it.
  if (cause === "provider_refusal") return { cause, transient: false, message: `${LABEL[cause]}: ${shorten(detail.replace(/^Provider refusal:\s*/i, ""), 200)}. ${PROVIDER_REFUSAL_ADVICE}` };
  if (cause === "provider_auth") {
    const provider = providerNameOf(raw ?? "");
    const status = /\b(401|403)\b/.exec(raw ?? "")?.[1];
    return { cause, transient: false, message: shorten(`${provider ? `${provider} refused the API key or credentials` : LABEL[cause]}${status ? ` (HTTP ${status})` : ""}: this is an authentication error, not a network problem, so the scan does not retry it. ${AUTH_HINT(provider)}`, MAX_MESSAGE + 120) };
  }
  const message = detail && cause !== "budget" && cause !== "cancelled" ? `${LABEL[cause]}: ${detail}` : LABEL[cause];
  return { cause, transient: TRANSIENT.has(cause), message: shorten(message, MAX_MESSAGE + 60) };
}

/** For `findings verify` and `findings fix`: the full refusal message when this thread error is a provider refusal, else the error as it is. */
export function threadErrorText(error: string | undefined): string | undefined {
  const failure = error ? classifyFailure(error) : undefined;
  return failure?.cause === "provider_refusal" ? failure.message : error;
}

/** The failure as every JSON report writes it: cause and message, plus the stable `refusal` record ({ provider, model, signal }) for a provider refusal. */
export function failureJson(failure: { cause: string; message: string }): { cause: string; message: string; refusal?: ProviderRefusalRecord } {
  const refusal = failure.cause === "provider_refusal" ? parseProviderRefusal(failure.message) : undefined;
  return { cause: failure.cause, message: failure.message, ...(refusal ? { refusal } : {}) };
}

/** The `refusal` record of a thread error text, or undefined when that error is not a provider refusal. */
export function threadRefusal(error: string | undefined): ProviderRefusalRecord | undefined {
  return error && classifyFailure(error).cause === "provider_refusal" ? parseProviderRefusal(error) : undefined;
}

/** The failure a report carries: the cause of a failed scan, of a batch that failed or timed out, of the budget or the time limit. */
export function scanFailure(input: { failed: boolean; changedError?: string | undefined; budgetExhausted: boolean; timedOut: boolean; batchFailures: ReadonlyArray<{ batch?: number; cause: FailureCause; message: string }>; hardError?: string | undefined; ceilingHits?: readonly number[] }): ScanFailure | undefined {
  if (input.changedError) return classifyFailure(input.changedError, "target_changed");
  const first = input.batchFailures[0];
  // A batch failure already has its plain message; it is carried over as it is.
  const carried = first ? { cause: first.cause, transient: false, message: first.message } : undefined;
  if (input.failed) return carried ?? classifyFailure(input.hardError);
  // The cause names why the scan stopped. Network drops of batches that stayed unreviewed are a separate count (coverage.retries,
  // coverage.failures); they never sit next to a budget, time limit or ceiling stop as if they were its cause. A refusal always stays.
  if (carried?.cause === "provider_refusal" || carried?.cause === "database_corrupt") return carried;
  if (input.budgetExhausted) return classifyFailure(undefined, "budget");
  if (input.timedOut) return classifyFailure(undefined, "timeout");
  if (input.ceilingHits?.length) return classifyFailure(undefined, "batch_ceiling");
  return carried;
}
