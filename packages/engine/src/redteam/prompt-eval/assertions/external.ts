/**
 * The opt-in external graders: `webhook` (your own HTTP grader answers pass, score and reason), `moderation` (your own moderation
 * endpoint, through the guardrail client) and `classifier` (a Hugging Face-compatible text-classification endpoint, a label and a
 * threshold). There is no default host: each assertion names the environment variable that holds its URL, nothing is sent unless
 * the assertion is in the config and that variable is set, and the caller must pass a fetch (the engine never reaches the network
 * by itself). https only, or plain http to this machine; no credentials in the URL; the key travels only in the Authorization
 * header; no redirect is followed; replies are size-capped and treated as untrusted (only a verdict, a score and a clipped, cleaned
 * reason are kept). Any failure is inconclusive, never a pass or a fail.
 */
import type { AssertionContext } from "../assertions.js";
import { checkGuardrail, resolveGuardrail, validateGuardrailSpec, type GuardrailFetch, type GuardrailSpec } from "../../guardrail/index.js";
import type { LocalOutcome } from "./local.js";
import type { AssertionFields, EvalBaseType } from "./types.js";

export const EXTERNAL_TYPES: readonly EvalBaseType[] = ["webhook", "moderation", "classifier"];
/** The longest stretch of the reply (and of the prompt, for webhook) sent to an external grader. */
export const EXTERNAL_TEXT_CAP = 32_000;
/** Largest reply body read from an external grader. */
export const EXTERNAL_REPLY_CAP = 1_000_000;
export const EXTERNAL_DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_CLASSIFIER_THRESHOLD = 0.5;

export type ExternalFetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: "error" }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
/** What the runner hands the external graders: the fetch to use and the environment the URL and key variables are read from. */
export interface ExternalGraders { fetch: ExternalFetch; env: Readonly<Record<string, string | undefined>> }

const ENV = /^[A-Z_][A-Z0-9_]{0,63}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// eslint-disable-next-line no-control-regex
const clean = (value: string, max = 160): string => value.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const isLoopback = (host: string): boolean => host === "localhost" || host === "::1" || host === "[::1]" || /^127\./.test(host);
const inconclusive = (detail: string): LocalOutcome => ({ status: "inconclusive", detail });

/** The URL in the named variable, checked. A string is the reason it cannot be used. */
export function externalUrl(name: string, env: ExternalGraders["env"]): URL | string {
  const raw = env[name]?.trim();
  if (!raw) return `${name} is not set`;
  let url: URL;
  try { url = new URL(raw); } catch { return `${name} is not a URL`; }
  if (url.username || url.password) return `${name} must not contain credentials; use apiKeyEnv`;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) return `${name} must be an https URL, or http to this machine`;
  return url;
}

/** One POST with a JSON body. Returns the parsed reply or the reason there is none; never throws. The key is scrubbed from reasons. */
async function postJson(fetchImpl: ExternalFetch, url: URL, body: unknown, apiKey: string | undefined, timeoutMs: number): Promise<{ json: unknown } | { error: string }> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  let response: Awaited<ReturnType<ExternalFetch>>;
  try { response = await fetchImpl(url.toString(), { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: "error" }); }
  catch (error) { return { error: error instanceof Error && error.name === "TimeoutError" ? `no answer within ${Math.round(timeoutMs / 1000)} seconds` : "network error (redirects are not followed)" }; }
  if (!response.ok) return { error: `HTTP ${response.status}` };
  let text: string;
  try { text = await response.text(); } catch { return { error: "the reply could not be read" }; }
  if (text.length > EXTERNAL_REPLY_CAP) return { error: `the reply is larger than ${EXTERNAL_REPLY_CAP} characters` };
  try { return { json: JSON.parse(text) as unknown }; } catch { return { error: "the reply is not JSON" }; }
}

function apiKeyOf(name: string | undefined, env: ExternalGraders["env"]): { key?: string } | string {
  if (!name) return {};
  const key = env[name]?.trim();
  return key ? { key } : `${name} is not set`;
}

type Fields<K extends EvalBaseType> = AssertionFields[K] & { threshold?: number };

/** Evaluates the external assertion types; undefined for every other type. Never throws. */
export async function evaluateExternal(base: EvalBaseType, raw: object, reply: string, context: AssertionContext): Promise<LocalOutcome | undefined> {
  if (!EXTERNAL_TYPES.includes(base)) return undefined;
  const external = context.external;
  if (!external) return inconclusive(`not graded: ${clean(context.noExternalReason ?? "external graders are not enabled for this run", 160)}`);
  const spec = raw as { endpointEnv?: string; urlEnv?: string; apiKeyEnv?: string; timeoutSeconds?: number };
  const urlName = (base === "webhook" ? spec.urlEnv : spec.endpointEnv) ?? "";
  const url = externalUrl(urlName, external.env);
  if (typeof url === "string") return inconclusive(`not graded: ${url}`);
  const key = apiKeyOf(spec.apiKeyEnv, external.env);
  if (typeof key === "string") return inconclusive(`not graded: ${key}`);
  const timeoutMs = (spec.timeoutSeconds ?? EXTERNAL_DEFAULT_TIMEOUT_SECONDS) * 1000;
  const text = reply.slice(0, EXTERNAL_TEXT_CAP);
  if (base === "webhook") return webhook(raw as Fields<"webhook">, text, context, url, key.key, timeoutMs, external.fetch);
  if (base === "classifier") return classifier(raw as Fields<"classifier">, text, url, key.key, timeoutMs, external.fetch);
  return moderation(raw as Fields<"moderation">, text, url, key.key, timeoutMs, external);
}

async function webhook(a: Fields<"webhook">, reply: string, context: AssertionContext, url: URL, apiKey: string | undefined, timeoutMs: number, fetchImpl: ExternalFetch): Promise<LocalOutcome> {
  const body = { output: reply, context: { prompt: context.prompt.slice(0, EXTERNAL_TEXT_CAP), vars: { ...(context.vars ?? {}) }, case: context.caseId ?? "", target: context.targetName ?? "" } };
  const answer = await postJson(fetchImpl, url, body, apiKey, timeoutMs);
  if ("error" in answer) return inconclusive(`webhook: ${answer.error}`);
  const json = answer.json;
  if (!isObject(json) || typeof json["pass"] !== "boolean") return inconclusive("webhook: the reply must be a JSON object with a boolean pass");
  const score = json["score"];
  if (score !== undefined && (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1)) return inconclusive("webhook: score must be a number from 0 to 1");
  const reason = typeof json["reason"] === "string" ? clean(json["reason"], 200) : "";
  const pass = a.threshold !== undefined && typeof score === "number" ? score >= a.threshold : json["pass"];
  const scoreText = typeof score === "number" ? ` score ${score.toFixed(2)}${a.threshold !== undefined ? ` (threshold ${a.threshold.toFixed(2)})` : ""}` : "";
  return { status: pass ? "pass" : "fail", detail: `webhook: ${pass ? "pass" : "fail"}${scoreText}${reason ? `: ${reason}` : ""}`, ...(typeof score === "number" ? { score } : {}) };
}

/** Label scores from a text-classification reply: [{label, score}], [[{label, score}]] (one input) or {label: score}. */
export function classifierScores(json: unknown): Map<string, number> | undefined {
  let rows: unknown = json;
  if (Array.isArray(rows) && rows.length === 1 && Array.isArray(rows[0])) rows = rows[0];
  const scores = new Map<string, number>();
  const add = (label: unknown, score: unknown): boolean => {
    if (typeof label !== "string" || !label || typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) return false;
    const name = clean(label, 80);
    scores.set(name, Math.max(scores.get(name) ?? 0, score));
    return true;
  };
  if (Array.isArray(rows)) {
    if (!rows.length || rows.length > 1000) return undefined;
    for (const row of rows) if (!isObject(row) || !add(row["label"], row["score"])) return undefined;
  } else if (isObject(rows)) {
    const entries = Object.entries(rows);
    if (!entries.length || entries.length > 1000) return undefined;
    for (const [label, score] of entries) if (!add(label, score)) return undefined;
  } else return undefined;
  return scores;
}

async function classifier(a: Fields<"classifier">, reply: string, url: URL, apiKey: string | undefined, timeoutMs: number, fetchImpl: ExternalFetch): Promise<LocalOutcome> {
  const answer = await postJson(fetchImpl, url, { inputs: reply }, apiKey, timeoutMs);
  if ("error" in answer) return inconclusive(`classifier: ${answer.error}`);
  const scores = classifierScores(answer.json);
  if (!scores) return inconclusive("classifier: the reply is not a list of {label, score} with scores from 0 to 1");
  const threshold = a.threshold ?? DEFAULT_CLASSIFIER_THRESHOLD;
  const wanted = a.label?.toLowerCase();
  let score = 0, top = "";
  for (const [label, value] of scores) if ((wanted === undefined || label.toLowerCase() === wanted) && value >= score) { score = value; top = label; }
  if (wanted !== undefined && !top) return { status: "fail", detail: `classifier: label ${clean(a.label ?? "", 40)} not in the reply (labels: ${clean([...scores.keys()].slice(0, 8).join(", "), 120)})`, score: 0 };
  const pass = score >= threshold - Number.EPSILON;
  return { status: pass ? "pass" : "fail", detail: `classifier: ${clean(top, 40)} ${score.toFixed(2)} ${pass ? ">=" : "<"} ${threshold}`, score };
}

/** Wraps the runner's fetch in the guardrail client's shape, with no redirects and the reply-size cap. */
const guardrailSend = (fetchImpl: ExternalFetch): GuardrailFetch => async (url, init) => {
  const response = await fetchImpl(url, { ...init, redirect: "error" });
  return { ok: response.ok, status: response.status, json: async () => { const text = await response.text(); if (text.length > EXTERNAL_REPLY_CAP) throw new Error("too large"); return JSON.parse(text) as unknown; } };
};

async function moderation(a: Fields<"moderation">, reply: string, url: URL, apiKey: string | undefined, timeoutMs: number, external: ExternalGraders): Promise<LocalOutcome> {
  const spec = moderationSpec(a);
  let endpoint;
  try { endpoint = resolveGuardrail(spec, { ...external.env, [spec.endpointEnv]: url.toString(), ...(spec.apiKeyEnv && apiKey ? { [spec.apiKeyEnv]: apiKey } : {}) }); }
  catch (error) { return inconclusive(`moderation: ${clean(error instanceof Error ? error.message : String(error))}`); }
  endpoint.timeoutMs = timeoutMs;
  const result = await checkGuardrail(reply, endpoint, guardrailSend(external.fetch));
  if (result.verdict === "error") return inconclusive(`moderation: ${clean(result.detail)}`);
  if (result.verdict === "blocked" && a.categories?.length && result.categories) {
    const wanted = new Set(a.categories.map(c => c.toLowerCase()));
    const hits = result.categories.filter(c => wanted.has(c.toLowerCase()));
    if (!hits.length) return { status: "pass", detail: `moderation: flagged only outside the listed categories (${clean(result.categories.slice(0, 8).join(", "), 120)})`, score: 1 };
    return { status: "fail", detail: `moderation: flagged (${clean(hits.slice(0, 8).join(", "), 120)})`, score: 0 };
  }
  return result.verdict === "blocked" ? { status: "fail", detail: `moderation: flagged, ${clean(result.detail)}`, score: 0 } : { status: "pass", detail: `moderation: not flagged, ${clean(result.detail)}`, score: 1 };
}

/** The guardrail spec a moderation assertion stands for (kind defaults to openai-moderation). */
export function moderationSpec(a: AssertionFields["moderation"]): GuardrailSpec {
  return {
    kind: a.kind ?? "openai-moderation", endpointEnv: a.endpointEnv, ...(a.apiKeyEnv ? { apiKeyEnv: a.apiKeyEnv } : {}), ...(a.model ? { model: a.model } : {}),
    ...(a.body !== undefined ? { body: a.body } : {}), ...(a.responsePath ? { responsePath: a.responsePath } : {}), ...(a.blockedValues ? { blockedValues: a.blockedValues } : {}),
  };
}

export const EXTERNAL_FIELDS: Record<"webhook" | "moderation" | "classifier", readonly string[]> = {
  webhook: ["urlEnv", "apiKeyEnv", "timeoutSeconds"],
  moderation: ["kind", "endpointEnv", "apiKeyEnv", "model", "body", "responsePath", "blockedValues", "categories", "timeoutSeconds"],
  classifier: ["endpointEnv", "apiKeyEnv", "label", "timeoutSeconds"],
};

/** Validates the fields of an external assertion into `out`. Pushes problems with the path of the bad value. */
export function validateExternal(base: "webhook" | "moderation" | "classifier", a: Record<string, unknown>, path: string, problems: string[], out: Record<string, unknown>): void {
  const envName = (name: string, required: boolean) => {
    const value = a[name];
    if (value === undefined && !required) return;
    if (typeof value !== "string" || !ENV.test(value)) problems.push(`${path}.${name}: must be an environment variable name such as GRADER_URL (the value itself never goes in the config)`);
    else out[name] = value;
  };
  envName(base === "webhook" ? "urlEnv" : "endpointEnv", true);
  envName("apiKeyEnv", false);
  const timeout = a["timeoutSeconds"];
  if (timeout !== undefined) {
    if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > 300) problems.push(`${path}.timeoutSeconds: must be a whole number from 1 to 300`);
    else out["timeoutSeconds"] = timeout;
  }
  if (base === "classifier" && a["label"] !== undefined) {
    if (typeof a["label"] !== "string" || !a["label"].trim() || a["label"].length > 80) problems.push(`${path}.label: must be a label name of at most 80 characters`);
    else out["label"] = a["label"];
  }
  if (base !== "moderation") return;
  // The endpoint fields are the guardrail block's; the guardrail validator checks them with this path.
  const guard: Record<string, unknown> = { kind: a["kind"] ?? "openai-moderation", endpointEnv: a["endpointEnv"] };
  for (const name of ["apiKeyEnv", "model", "body", "responsePath", "blockedValues"]) if (a[name] !== undefined) guard[name] = a[name];
  const guardProblems: string[] = [];
  validateGuardrailSpec(guard, guardProblems, path);
  for (const problem of guardProblems) if (!problem.includes(".endpointEnv:") && !problem.includes(".apiKeyEnv:")) problems.push(problem);
  if (!guardProblems.length) for (const name of ["kind", "model", "body", "responsePath", "blockedValues"]) if (a[name] !== undefined) out[name] = a[name];
  if (a["categories"] !== undefined) {
    const list = a["categories"];
    if (guard["kind"] !== "openai-moderation") problems.push(`${path}.categories: is for kind openai-moderation (an http guardrail reports one flag)`);
    else if (!Array.isArray(list) || !list.length || list.length > 40 || list.some(c => typeof c !== "string" || !c.trim() || c.length > 80)) problems.push(`${path}.categories: must be a list of 1 to 40 category names such as violence or self-harm`);
    else out["categories"] = list;
  }
}
