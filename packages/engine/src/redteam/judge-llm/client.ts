/**
 * A judge model reached over any OpenAI-compatible chat completions endpoint: a hosted provider, a gateway, or a model on this machine
 * (Ollama, llama.cpp, vLLM, LM Studio). Nothing is sent anywhere until the user sets a base URL. The API key is optional (local servers
 * need none), travels only in the Authorization header, and is scrubbed from any error text.
 */
import { sanitizeUntrusted } from "./judge.js";
import type { JudgeMessage, JudgeModel } from "./types.js";

export const JUDGE_BASE_URL_ENV = "REDTEAM_JUDGE_BASE_URL";
export const JUDGE_MODEL_ENV = "REDTEAM_JUDGE_MODEL";
export const JUDGE_API_KEY_ENV = "REDTEAM_JUDGE_API_KEY";

export interface JudgeEndpointConfig {
  /** For example https://api.example.com/v1 or http://localhost:11434/v1. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  /** Ask for `response_format: json_object`. Off by default because some local servers reject the field. */
  jsonMode?: boolean;
  /** Allow plain http to a non-loopback host, such as a model server elsewhere on the LAN. */
  allowInsecureHttp?: boolean;
  /** Name of the output cap field. OpenAI's current models reject `max_tokens` and need `max_completion_tokens`; that is the default for api.openai.com, `max_tokens` elsewhere. */
  /** Leave out `temperature` and `seed`. Reasoning models reject temperature 0 and accept only their default. The verdict's `judge.temperature` still reads 0, so a run with this on is not deterministic. */
  omitSamplingParams?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

/** Reads the endpoint from the environment. Returns undefined when no base URL or no model is set, so nothing is ever sent by default. */
export function judgeConfigFromEnv(env: Record<string, string | undefined> = process.env): JudgeEndpointConfig | undefined {
  const baseUrl = env[JUDGE_BASE_URL_ENV]?.trim(), model = env[JUDGE_MODEL_ENV]?.trim();
  if (!baseUrl || !model) return undefined;
  const apiKey = env[JUDGE_API_KEY_ENV]?.trim();
  return { baseUrl, model, ...(apiKey ? { apiKey } : {}) };
}

const isLoopback = (host: string) => host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);

export function createOpenAiCompatibleJudge(config: JudgeEndpointConfig, fetchImpl: typeof fetch = fetch): JudgeModel {
  const url = new URL(config.baseUrl);
  if (url.username || url.password) throw new Error("the judge URL must not hold credentials; use the API key setting");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (isLoopback(url.hostname) || config.allowInsecureHttp))) {
    throw new Error("the judge URL must be https, or http to this machine");
  }
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, "")}/chat/completions`;
  const maxTokensField = config.maxTokensField ?? (url.hostname === "api.openai.com" ? "max_completion_tokens" : "max_tokens");
  const scrub = (text: string) => sanitizeUntrusted(config.apiKey ? text.split(config.apiKey).join("[key]") : text, 300);
  return {
    id: config.model,
    endpointHost: url.host,
    async complete(messages: readonly JudgeMessage[]): Promise<string> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 60_000);
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
          body: JSON.stringify({
            model: config.model, messages, ...(config.omitSamplingParams ? {} : { temperature: 0, seed: 0 }), [maxTokensField]: 600, stream: false,
            ...(config.jsonMode ? { response_format: { type: "json_object" } } : {}),
          }),
          signal: controller.signal,
          redirect: "error",
        });
        if (!response.ok) throw new Error(`judge endpoint answered HTTP ${response.status}`);
        const body = await response.json() as { choices?: { message?: { content?: unknown } }[] };
        const content = body.choices?.[0]?.message?.content;
        if (typeof content !== "string") throw new Error("judge endpoint reply has no message content");
        return content;
      } catch (error) {
        if (controller.signal.aborted) throw new Error(`judge endpoint gave no answer within ${Math.round((config.timeoutMs ?? 60_000) / 1000)} seconds`);
        throw new Error(scrub(error instanceof Error ? error.message : String(error)));
      } finally { clearTimeout(timer); }
    },
  };
}
