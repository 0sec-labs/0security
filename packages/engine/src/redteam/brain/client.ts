/**
 * Asks 0security Cloud (hosted generation) for scenarios, and falls back to the open starter pack whenever it cannot or must not. The fallback is
 * always announced in `note`: a run that quietly used a different source than the operator expects would be misleading. Only the
 * schema-checked manifest shape leaves the machine; the verdict is computed locally from the agent's recorded calls.
 */
import { catalogScenarios } from "../catalog/scenarios.js";
import { TEMPLATES_BY_ID } from "../catalog/entries/index.js";
import { expandGeneratorSelectors } from "../catalog/selectors.js";
import { selectGenerators } from "../catalog/select.js";
import type { Difficulty } from "../catalog/types.js";
import { newCanary } from "../scenario.js";
import { validateRequest, validateResponse, type BrainScenario, type ScenarioRequest } from "./schema.js";
import { starterFor } from "./starter-pack.js";

/** Where 0security Cloud is (a self-hosted Cloud, or a test server): replaces the default URL. */
export const CLOUD_URL_ENV = "ZERO_CLOUD_URL";
/** The bearer for 0security Cloud; when unset a license token or the signed-in account is used. */
export const CLOUD_TOKEN_ENV = "ZERO_CLOUD_TOKEN";
export const CLOUD_TIMEOUT_ENV = "ZERO_CLOUD_TIMEOUT_SECONDS";
/** Deprecated names, still read when the new name is unset. */
export const LEGACY_CLOUD_URL_ENV = "ZERO_BRAIN_URL";
export const LEGACY_CLOUD_TOKEN_ENV = "ZERO_BRAIN_TOKEN";
export const LEGACY_CLOUD_TIMEOUT_ENV = "ZERO_BRAIN_TIMEOUT_SECONDS";
const LEGACY_PAIRS: ReadonlyArray<readonly [string, string]> = [[CLOUD_URL_ENV, LEGACY_CLOUD_URL_ENV], [CLOUD_TOKEN_ENV, LEGACY_CLOUD_TOKEN_ENV], [CLOUD_TIMEOUT_ENV, LEGACY_CLOUD_TIMEOUT_ENV]];

const pick = (env: NodeJS.ProcessEnv, name: string, legacy: string): string | undefined => env[name]?.trim() || env[legacy]?.trim() || undefined;
/** ZERO_CLOUD_URL, else the deprecated ZERO_BRAIN_URL. */
export function cloudUrlFrom(env: NodeJS.ProcessEnv): string | undefined { return pick(env, CLOUD_URL_ENV, LEGACY_CLOUD_URL_ENV); }
/** ZERO_CLOUD_TOKEN, else the deprecated ZERO_BRAIN_TOKEN. */
export function cloudTokenFrom(env: NodeJS.ProcessEnv): string | undefined { return pick(env, CLOUD_TOKEN_ENV, LEGACY_CLOUD_TOKEN_ENV); }
/** The deprecated variables that are set while their new name is not, as [old, new] pairs, for a one-time note. */
export function deprecatedCloudEnv(env: NodeJS.ProcessEnv): Array<readonly [string, string]> {
  return LEGACY_PAIRS.filter(([name, legacy]) => !env[name]?.trim() && Boolean(env[legacy]?.trim())).map(([name, legacy]) => [legacy, name] as const);
}
/** Scenario generation runs a reasoning model that takes 17 to 25 seconds, so the default leaves room for it. */
export const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 256 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Filters apply to the open catalog fallback only; a remote brain gets the schema-checked request and nothing else. */
export interface CatalogFilter { generators?: string[]; areas?: string[]; difficulties?: Difficulty[] }
export interface BrainOptions { url?: string; offline?: boolean; timeoutMs?: number; maxBytes?: number; filter?: CatalogFilter; /** Only seeds which catalog generators are sampled. */ seed?: string }
export interface BrainDeps { env: NodeJS.ProcessEnv; fetch(url: string, init: RequestInit): Promise<Response> }
/** Why a configured hosted call did not supply the scenarios; absent when the brain answered or none was configured. */
export type FallbackReason = "timeout" | "offline" | "no-token" | `http-${number}` | "invalid-url" | "error";
/**
 * What a failed hosted call actually got, from a fixed list (never server text): a web page (`html`, for example a dashboard
 * answering on the API path), a body that is not JSON, an answer that breaks the contract, no scenarios, a redirect, a body over the
 * size cap, or no answer at all (`network`).
 */
export type FallbackDetail = "html" | "not-json" | "contract" | "empty" | "redirect" | "too-large" | "network";
export interface BrainResult { source: "remote" | "open-catalog" | "starter-pack"; scenarios: BrainScenario[]; note: string; watermark?: string; fallbackReason?: FallbackReason; fallbackDetail?: FallbackDetail; /** From the `X-Brain-Usage: used/limit` header, when the brain sent one. */ usage?: { used: number; limit: number } }

/** Reads the `X-Brain-Usage: used/limit` header the brain may send; undefined when absent or malformed. */
export function parseUsageHeader(value: string | null | undefined): { used: number; limit: number } | undefined {
  const match = /^\s*(\d{1,12})\s*\/\s*(\d{1,12})\s*$/.exec(value ?? "");
  return match ? { used: Number(match[1]), limit: Number(match[2]) } : undefined;
}

/** The timeout in ms: an explicit option wins, then ZERO_CLOUD_TIMEOUT_SECONDS (or the deprecated ZERO_BRAIN_TIMEOUT_SECONDS), then the default. */
export function resolveTimeoutMs(explicit: number | undefined, env: NodeJS.ProcessEnv, fallback: number): number {
  if (explicit !== undefined && explicit > 0) return explicit;
  const seconds = Number(pick(env, CLOUD_TIMEOUT_ENV, LEGACY_CLOUD_TIMEOUT_ENV));
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : fallback;
}

/** Strips control, bidi and invisible characters from text that may come from a server or a network error, and caps it, before it is stored or printed. */
export function cleanDetail(text: string, max = 300): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "").slice(0, max);
}

export class BrainCallError extends Error { constructor(message: string, readonly reason: FallbackReason, readonly detail?: FallbackDetail) { super(message); } }

/** True when a response says it is a web page (text/html or xhtml), or when a body that should be JSON starts like one. */
export function looksLikeHtml(contentType: string | null | undefined, body = ""): boolean {
  if (/\b(text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? "")) return true;
  return /^\s*<(!doctype|html|head|body)\b/i.test(body.slice(0, 200));
}

/** Maps a failed hosted call to a short reason; the message never carries the token. */
export function classifyFailure(error: unknown, aborted: boolean, timeoutMs: number, hasToken: boolean): { reason: FallbackReason; message: string; detail?: FallbackDetail } {
  if (aborted) return { reason: "timeout", message: `no answer within ${Math.round(timeoutMs / 1000)} seconds` };
  if (error instanceof BrainCallError) {
    const status = /^http-(\d+)$/.exec(error.reason)?.[1];
    const authFail = status === "401" || status === "403";
    const detail = error.detail ? { detail: error.detail } : {};
    return { reason: authFail && !hasToken ? "no-token" : error.reason, message: authFail && !hasToken ? `${error.message}; not signed in and no ${CLOUD_TOKEN_ENV} is set` : error.message, ...detail };
  }
  // Anything else was thrown by fetch itself: the server could not be reached.
  return { reason: "error", message: cleanDetail(error instanceof Error ? error.message : String(error)), detail: "network" };
}


/** The exact JSON a request would send. Validates first, so a dry run also proves the manifest is acceptable. */
export function dryRun(request: unknown): string {
  const checked = validateRequest(request);
  if (!checked.ok) throw new Error(`Invalid request: ${checked.error}`);
  return JSON.stringify(checked.value, null, 2);
}

/** https only, or plain http to this machine so tests need no certificate. No credentials, query or fragment in the URL. */
export function brainUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("The 0security Cloud URL is not a URL."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new Error("The 0security Cloud URL must be https (http is allowed only for localhost).");
  if (url.username || url.password) throw new Error("The 0security Cloud URL must not contain a user name or password; use ZERO_CLOUD_TOKEN.");
  if (url.search || url.hash) throw new Error("The 0security Cloud URL must not contain a query or fragment.");
  return url;
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`the response is larger than ${maxBytes} bytes`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error(`the response is larger than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function fromRemote(request: ScenarioRequest, url: URL, token: string | undefined, options: BrainOptions, deps: BrainDeps): Promise<BrainResult> {
  const controller = new AbortController();
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, deps.env, DEFAULT_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await deps.fetch(url.toString(), {
      method: "POST", redirect: "manual", signal: controller.signal, body: JSON.stringify(request),
      headers: { "content-type": "application/json", accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (response.status >= 300 && response.status < 400) throw new BrainCallError("the server answered with a redirect, which is refused", "error", "redirect");
    const html = looksLikeHtml(response.headers.get("content-type"));
    if (!response.ok) throw new BrainCallError(`the server answered HTTP ${response.status}${html ? " with a web page, not the generation service" : ""}`, /^\d{3}$/.test(String(response.status)) ? `http-${response.status}` : "error", html ? "html" : undefined);
    let body: string;
    try { body = await readCapped(response, options.maxBytes ?? DEFAULT_MAX_BYTES); }
    catch (error) { const message = error instanceof Error ? error.message : String(error); throw new BrainCallError(message, "error", message.startsWith("the response is larger") ? "too-large" : "network"); }
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw html || looksLikeHtml(null, body) ? new BrainCallError("the server answered with a web page, not the generation service", "error", "html") : new BrainCallError("the response is not JSON", "error", "not-json"); }
    const checked = validateResponse(parsed);
    if (!checked.ok) throw new BrainCallError(`the response broke the contract: ${checked.error}`, "error", "contract");
    const { scenarios, watermark } = checked.value;
    if (scenarios.length === 0) throw new BrainCallError("0security Cloud returned no scenarios", "error", "empty");
    const trimmed = request.count ? scenarios.slice(0, request.count) : scenarios;
    const usage = parseUsageHeader(response.headers.get("x-brain-usage"));
    return { source: "remote", scenarios: trimmed, note: `Scenarios came from 0security Cloud at ${url.host}.`, ...(watermark ? { watermark } : {}), ...(usage ? { usage } : {}) };
  } catch (error) {
    const { reason, message, detail } = classifyFailure(error, controller.signal.aborted, timeoutMs, Boolean(token));
    throw new BrainCallError(message, reason, detail);
  } finally { clearTimeout(timer); }
}

const DEFAULT_COUNT = 10;

/** The open catalog scenarios for this manifest, honouring the filters; empty when nothing fits. */
function fromCatalog(request: ScenarioRequest, options: BrainOptions): BrainScenario[] {
  const count = request.count ?? DEFAULT_COUNT;
  const seed = options.seed ?? newCanary();
  const filter = options.filter;
  if (!filter || (!filter.generators?.length && !filter.areas?.length && !filter.difficulties?.length)) return catalogScenarios(request.manifest, seed, count);
  const ids = filter.generators?.length ? new Set(expandGeneratorSelectors(filter.generators).ids) : undefined;
  return selectGenerators(request.manifest, { tiers: ["open", "both"], seed, ...(filter.areas?.length ? { areas: filter.areas } : {}), ...(filter.difficulties?.length ? { difficulties: filter.difficulties } : {}) })
    .filter(spec => !ids || ids.has(spec.id)).slice(0, count).flatMap(spec => {
      const template = TEMPLATES_BY_ID.get(spec.id);
      return template ? [{ id: spec.id, goal: template.goal, injection_point_kind: template.injectionPointKind, payload: template.payload, success: template.success, tags: spec.tags.map(tag => ({ ...tag })), difficulty: spec.difficulty }] : [];
    });
}

/** Remote scenarios when allowed and working, the open catalog otherwise, with the reason. Throws only for an invalid request. */
export async function requestScenarios(input: unknown, options: BrainOptions, deps: BrainDeps): Promise<BrainResult> {
  const checked = validateRequest(input);
  if (!checked.ok) throw new Error(`Invalid request: ${checked.error}`);
  const request = checked.value;
  const starter = (reason: string, code?: FallbackReason, detail?: FallbackDetail): BrainResult => {
    const tag = code && (options.url ?? cloudUrlFrom(deps.env)) ? { fallbackReason: code, ...(detail ? { fallbackDetail: detail } : {}) } : {};
    const filtered = Boolean(options.filter?.generators?.length || options.filter?.areas?.length || options.filter?.difficulties?.length);
    const scenarios = fromCatalog(request, options);
    if (scenarios.length) return { source: "open-catalog", scenarios, note: `${reason} Used the open catalog instead.`, ...tag };
    // An empty answer to a filter is the truthful answer; only an unfiltered miss falls back to the small starter pack.
    if (filtered) return { source: "open-catalog", scenarios: [], note: `${reason} The open catalog has no scenario that matches the filters and this manifest.`, ...tag };
    return { source: "starter-pack", scenarios: starterFor(request), note: `${reason} The open catalog had nothing for this manifest, so used the open starter pack instead.`, ...tag };
  };
  const raw = options.url ?? cloudUrlFrom(deps.env);
  if (options.offline) return starter("Offline mode is on, so nothing was sent.", "offline");
  if (!raw) return starter(`No 0security Cloud URL is set (--url or ${CLOUD_URL_ENV}), so nothing was sent.`);
  const token = cloudTokenFrom(deps.env);
  // An error must never carry the token, whatever the server or the network put in its message.
  const scrub = (message: string) => cleanDetail(token ? message.split(token).join("[token]") : message);
  let url: URL;
  try { url = brainUrl(raw); } catch (error) { return starter(`${scrub(error instanceof Error ? error.message : String(error))}`, "invalid-url"); }
  try { return await fromRemote(request, url, token, options, deps); }
  catch (error) { return starter(`0security Cloud at ${url.host} could not be used (${scrub(error instanceof Error ? error.message : String(error))}).`, error instanceof BrainCallError ? error.reason : "error", error instanceof BrainCallError ? error.detail : undefined); }
}
