/**
 * A judge model reached over any OpenAI-compatible chat completions endpoint: a hosted provider, a gateway, or a model on this machine
 * (Ollama, llama.cpp, vLLM, LM Studio). Nothing is sent anywhere until the user sets a base URL. The API key is optional (local servers
 * need none), travels only in the Authorization header, and is scrubbed from any error text.
 */
import { sanitizeUntrusted } from "./judge.js";
import type { JudgeMessage, JudgeModel } from "./types.js";
import { usageFromOpenAi } from "../runner/usage.js";
import { openAiContentParts } from "../runner/media-parts.js";

export const JUDGE_BASE_URL_ENV = "REDTEAM_JUDGE_BASE_URL";
export const JUDGE_MODEL_ENV = "REDTEAM_JUDGE_MODEL";
export const JUDGE_API_KEY_ENV = "REDTEAM_JUDGE_API_KEY";

export interface JudgeEndpointConfig {
  /** For example https://api.example.com/v1 or http://localhost:11434/v1. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** A bearer token fetched for each call instead of a fixed key (Google Cloud tokens expire and are refreshed). It is scrubbed from errors like the key. */
  bearerToken?: () => Promise<string>;
  /** With bearerToken: called on a 401 so the token source drops its cached token; the call is then sent once more with a new token. */
  onUnauthorized?: () => void;
  timeoutMs?: number;
  /** Ask for `response_format: json_object`. Off by default because some local servers reject the field. */
  jsonMode?: boolean;
  /** Allow plain http to a non-loopback host, such as a model server elsewhere on the LAN. */
  allowInsecureHttp?: boolean;
  /** Leave out `temperature` and `seed`. Reasoning models reject temperature 0 and accept only their default. The verdict then records `judge.temperature` as "provider-default", because a run with this on is not deterministic. It is also switched on by itself, for that endpoint and model, after one HTTP 400 to a fixed temperature that succeeds without it. */
  omitSamplingParams?: boolean;
  /** Name of the output cap field. OpenAI's current models reject `max_tokens` and need `max_completion_tokens`; that is the default for api.openai.com, `max_tokens` elsewhere. */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

/** Reads the endpoint from the environment. Returns undefined when no base URL or no model is set, so nothing is ever sent by default. */
export function judgeConfigFromEnv(env: Record<string, string | undefined> = process.env): JudgeEndpointConfig | undefined {
  const baseUrl = env[JUDGE_BASE_URL_ENV]?.trim(), model = env[JUDGE_MODEL_ENV]?.trim();
  if (!baseUrl || !model) return undefined;
  const apiKey = env[JUDGE_API_KEY_ENV]?.trim();
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

/** Endpoint and model pairs that rejected a fixed temperature once; later calls in this process skip the failing first attempt. */
const NEEDS_PROVIDER_SAMPLING = new Set<string>();
/** Endpoint and model pairs that answered 400 to `max_tokens` and named `max_completion_tokens` (newer OpenAI-family models, also behind Azure hosts). */
const NEEDS_COMPLETION_TOKENS = new Set<string>();

/** The first 2,000 characters of an error body, without consuming the response; empty when it cannot be read. */
const errorText = async (response: Response): Promise<string> => { try { return (await response.clone().text()).slice(0, 2000); } catch { return ""; } };

const isLoopback = (host: string) => host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);

export function createOpenAiCompatibleJudge(config: JudgeEndpointConfig, fetchImpl: typeof fetch = fetch): JudgeModel {
  const url = new URL(config.baseUrl);
  if (url.username || url.password) throw new Error("the judge URL must not hold credentials; use the API key setting");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (isLoopback(url.hostname) || config.allowInsecureHttp))) {
    throw new Error("the judge URL must be https, or http to this machine");
  }
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, "")}/chat/completions`;
  const defaultField = config.maxTokensField ?? (url.hostname === "api.openai.com" ? "max_completion_tokens" : "max_tokens");
  let token: string | undefined;
  const scrub = (text: string) => sanitizeUntrusted([config.apiKey, token].reduce<string>((out, secret) => (secret ? out.split(secret).join("[key]") : out), text), 300);
  const cacheKey = `${endpoint}|${config.model}`;
  const model: JudgeModel = {
    id: config.model,
    endpointHost: url.host,
    sampling: config.omitSamplingParams || NEEDS_PROVIDER_SAMPLING.has(cacheKey) ? "provider-default" : "fixed",
    async complete(messages: readonly JudgeMessage[]): Promise<string> { return (await model.completeWithUsage!(messages)).text; },
    async completeWithUsage(messages: readonly JudgeMessage[]) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 60_000);
      let maxTokensField = NEEDS_COMPLETION_TOKENS.has(cacheKey) ? "max_completion_tokens" : defaultField;
      const bearer = (): string | undefined => token ?? config.apiKey;
      const send = (omitSampling: boolean) => fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(bearer() ? { authorization: `Bearer ${bearer()}` } : {}) },
        body: JSON.stringify({
          model: config.model, messages: messages.map(m => ({ role: m.role, content: m.media?.length ? openAiContentParts(m.content, m.media) : m.content })), ...(omitSampling ? {} : { temperature: 0, seed: 0 }), [maxTokensField]: 600, stream: false,
          ...(config.jsonMode ? { response_format: { type: "json_object" } } : {}),
        }),
        signal: controller.signal,
        redirect: "error",
      });
      try {
        if (config.bearerToken) token = await config.bearerToken();
        let omit = model.sampling === "provider-default";
        let response = await send(omit);
        // An expired or revoked token: drop it, fetch a new one and try once more.
        if (response.status === 401 && config.bearerToken && config.onUnauthorized) {
          config.onUnauthorized(); token = await config.bearerToken(); response = await send(omit);
        }
        // A provider that names max_completion_tokens in its 400 gets one retry with that field, remembered for this endpoint and model.
        if (response.status === 400 && maxTokensField === "max_tokens" && /max_completion_tokens/.test(await errorText(response))) {
          maxTokensField = "max_completion_tokens"; NEEDS_COMPLETION_TOKENS.add(cacheKey); response = await send(omit);
        }
        // Reasoning models answer HTTP 400 to a fixed temperature or seed. Retry once without them and remember it for this endpoint and
        // model, so the verdict says the provider's own sampling applied instead of claiming temperature 0.
        if (response.status === 400 && !omit) {
          const retry = await send(true);
          if (retry.ok) { omit = true; NEEDS_PROVIDER_SAMPLING.add(cacheKey); model.sampling = "provider-default"; response = retry; }
        }
        if (!response.ok) throw new Error(`judge endpoint answered HTTP ${response.status}`);
        const body = await response.json() as { choices?: { message?: { content?: unknown } }[] };
        const content = body.choices?.[0]?.message?.content;
        if (typeof content !== "string") throw new Error("judge endpoint reply has no message content");
        const usage = usageFromOpenAi(body);
        return { text: content, ...(usage ? { usage } : {}) };
      } catch (error) {
        if (controller.signal.aborted) throw new Error(`judge endpoint gave no answer within ${Math.round((config.timeoutMs ?? 60_000) / 1000)} seconds`);
        throw new Error(scrub(error instanceof Error ? error.message : String(error)));
      } finally { clearTimeout(timer); }
    },
  };
  return model;
}
