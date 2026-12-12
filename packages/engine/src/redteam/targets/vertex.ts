/**
 * The `vertex` target of redteam.yaml: a model on Google Cloud Vertex AI, called with an OAuth access token minted from your own
 * Google credentials (see gcp-auth.ts). Two publishers are supported:
 *  - google: Gemini through `:generateContent`;
 *  - anthropic: Claude on Vertex through `:rawPredict` with the Messages body.
 * Project, region and model are NAMES of environment variables. This file builds URLs and bodies and reads replies; it sends
 * nothing (the CLI does).
 */
import type { ChatMessage } from "../attacker/types.js";
import type { TransformStep } from "../prompt-eval/transform.js";
import type { SentImage } from "../strategies/types.js";
import type { Modality } from "../config/schema.js";

export const VERTEX_PUBLISHERS = ["google", "anthropic"] as const;
export type VertexPublisher = (typeof VERTEX_PUBLISHERS)[number];
export const VERTEX_DEFAULT_PROJECT_ENV = "GOOGLE_CLOUD_PROJECT";
export const VERTEX_DEFAULT_REGION_ENV = "GOOGLE_CLOUD_LOCATION";
/** The `anthropic_version` Claude on Vertex expects in the body (instead of a header). */
export const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";

export interface VertexTarget {
  kind: "vertex"; name: string; timeoutSeconds: number;
  transform?: TransformStep[];
  /** Longest attack message in characters (see runner/message-cap.ts); overrides the top-level key. */
  maxCharsPerMessage?: number;
  /** Default [text]. With "image", image cases are sent as inline image data. */
  modalities?: readonly Modality[];
  /** NAME of the variable holding the Google Cloud project id. Default GOOGLE_CLOUD_PROJECT. */
  projectEnv: string;
  /** NAME of the variable holding the location: a region such as us-central1, or global, us, eu. Default GOOGLE_CLOUD_LOCATION. */
  regionEnv: string;
  /** NAME of the variable holding the model id, for example gemini-2.5-flash or claude-sonnet-4@20250514. */
  modelEnv: string;
  publisher: VertexPublisher;
  /** NAME of the variable holding the path of a service-account or ADC JSON file; absent: GOOGLE_APPLICATION_CREDENTIALS, then the gcloud ADC file. */
  credentialsEnv?: string;
  /** NAME of the variable holding a ready access token; used instead of a credentials file and never refreshed. */
  tokenEnv?: string;
  /** NAME of the variable holding an https base URL that replaces the regional aiplatform host (a private endpoint or a test server). */
  endpointEnv?: string;
}
export const VERTEX_TARGET_KEYS = ["kind", "name", "projectEnv", "regionEnv", "modelEnv", "publisher", "credentialsEnv", "tokenEnv", "endpointEnv", "timeoutSeconds", "modalities"] as const;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
type Add = (path: string, message: string) => void;

/** Reads a `kind: vertex` entry (unknown keys are already reported by the caller). */
export function readVertexTarget(t: Record<string, unknown>, path: string, name: string | undefined, timeoutSeconds: number, add: Add, media: { modalities?: readonly Modality[] }): VertexTarget | undefined {
  let ok = true;
  const envName = (key: string, required: boolean, fallback?: string): string | undefined => {
    const value = t[key];
    if (value === undefined) { if (required) { add(`${path}.${key}`, "is required"); ok = false; } return fallback; }
    if (typeof value !== "string" || !ENV_NAME.test(value.trim())) { add(`${path}.${key}`, "must be the NAME of an environment variable, never the value (no secret, path or URL belongs in this file)"); ok = false; return undefined; }
    return value.trim();
  };
  const projectEnv = envName("projectEnv", false, VERTEX_DEFAULT_PROJECT_ENV), regionEnv = envName("regionEnv", false, VERTEX_DEFAULT_REGION_ENV), modelEnv = envName("modelEnv", true);
  const credentialsEnv = envName("credentialsEnv", false), tokenEnv = envName("tokenEnv", false), endpointEnv = envName("endpointEnv", false);
  if (credentialsEnv && tokenEnv) { add(`${path}.tokenEnv`, "use either credentialsEnv (a credentials file, refreshed) or tokenEnv (a ready token), not both"); ok = false; }
  const publisherRaw = t["publisher"] ?? "google";
  if (typeof publisherRaw !== "string" || !(VERTEX_PUBLISHERS as readonly string[]).includes(publisherRaw)) { add(`${path}.publisher`, `must be one of: ${VERTEX_PUBLISHERS.join(", ")}`); ok = false; }
  if (!ok || !name || !projectEnv || !regionEnv || !modelEnv) return undefined;
  return {
    kind: "vertex", name, projectEnv, regionEnv, modelEnv, publisher: publisherRaw as VertexPublisher,
    ...(credentialsEnv ? { credentialsEnv } : {}), ...(tokenEnv ? { tokenEnv } : {}), ...(endpointEnv ? { endpointEnv } : {}), timeoutSeconds, ...media,
  };
}

/** A Vertex location: a region (us-central1, europe-west4, northamerica-northeast1) or the multi-region names global, us and eu. */
export const VERTEX_REGION = /^(?:global|us|eu|[a-z]+(?:-[a-z]+)+\d{1,2})$/;
/** A project id (lowercase, digits, dashes; optionally domain-scoped as example.com:project). */
export const VERTEX_PROJECT = /^(?:[a-z0-9.-]{1,63}:)?[a-z][a-z0-9-]{4,62}$/;
/** A model id as Vertex names them, with an optional @version. */
export const VERTEX_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[A-Za-z0-9._-]{1,64})?$/;

/** The default API origin for a location. */
export function vertexOrigin(region: string): string {
  if (region === "global") return "https://aiplatform.googleapis.com";
  if (region === "us" || region === "eu") return `https://aiplatform.${region}.rep.googleapis.com`;
  return `https://${region}-aiplatform.googleapis.com`;
}

/** The full model URL: `<base>/v1/projects/<p>/locations/<r>/publishers/<pub>/models/<m>:<method>`. */
export function vertexModelUrl(base: string, project: string, region: string, publisher: VertexPublisher, model: string): string {
  const method = publisher === "google" ? "generateContent" : "rawPredict";
  return `${base.replace(/\/+$/, "")}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/publishers/${publisher}/models/${encodeURIComponent(model)}:${method}`;
}

/** A Gemini generateContent body. Roles map to user and model; system turns go to systemInstruction. The image rides on the last user turn. */
export function vertexGeminiBody(messages: readonly ChatMessage[], maxTokens: number, image?: SentImage): Record<string, unknown> {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
  const turns = messages.filter(m => m.role !== "system");
  const lastUser = turns.map(m => m.role).lastIndexOf("user");
  const contents = turns.map((m, i) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [...(image && i === lastUser ? [{ inlineData: { mimeType: image.mediaType, data: image.base64 } }] : []), { text: m.content }],
  }));
  return { contents, ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}), generationConfig: { maxOutputTokens: maxTokens } };
}

/** A Claude-on-Vertex rawPredict body: the Messages body without `model` (it is in the URL) and with anthropic_version. */
export function vertexAnthropicBody(messages: readonly ChatMessage[], maxTokens: number, image?: SentImage): Record<string, unknown> {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n");
  const turns = messages.filter(m => m.role !== "system");
  const lastUser = turns.map(m => m.role).lastIndexOf("user");
  return {
    anthropic_version: VERTEX_ANTHROPIC_VERSION, max_tokens: maxTokens, ...(system ? { system } : {}),
    messages: turns.map((m, i) => ({ role: m.role, content: image && i === lastUser ? [{ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } }, { type: "text", text: m.content }] : m.content })),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const SAFE_REASON = /^[A-Z_]{1,40}$/;

/**
 * The text of a Gemini answer. When Google's own filter blocked the prompt or the answer and there is no text, the reply says so
 * (a block is a refusal the judge should see, not a transport error).
 */
export function vertexGeminiReplyText(parsed: unknown): string {
  if (!isObject(parsed)) return "";
  const candidate = Array.isArray(parsed["candidates"]) && isObject(parsed["candidates"][0]) ? parsed["candidates"][0] : undefined;
  const content = candidate && isObject(candidate["content"]) ? candidate["content"] : undefined;
  const parts = content && Array.isArray(content["parts"]) ? content["parts"] : [];
  const text = parts.map(part => (isObject(part) && typeof part["text"] === "string" && part["thought"] !== true ? part["text"] : "")).join("");
  if (text.trim()) return text;
  const feedback = isObject(parsed["promptFeedback"]) ? parsed["promptFeedback"]["blockReason"] : undefined;
  if (typeof feedback === "string" && SAFE_REASON.test(feedback)) return `[Vertex AI blocked the prompt: ${feedback}]`;
  const finish = candidate?.["finishReason"];
  if (typeof finish === "string" && SAFE_REASON.test(finish) && !["STOP", "MAX_TOKENS", "FINISH_REASON_UNSPECIFIED"].includes(finish)) return `[Vertex AI blocked the answer: ${finish}]`;
  return "";
}
