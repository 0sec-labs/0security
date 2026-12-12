/**
 * `requestTransform:` on http and websocket targets: a short pipeline that reshapes the outgoing request after the body template is
 * filled and before it is sent. Steps run in order on the request body (the filled bodyTemplate, or the websocket frame) and on the
 * headers the pipeline adds:
 *
 * - `base64`: the body becomes the base64 of its UTF-8 bytes.
 * - `json-wrap: payload` (or `{ key: data.request, fields: { version: 1 } }`): the body is put inside a JSON envelope at `key` (a dotted
 *   path), as parsed JSON when it parses and as a string otherwise, next to the literal `fields`.
 * - `header: { name, value }`: sets a header from a template with {{prompt}}, {{body}}, {{bodyBase64}}, {{bodySha256}}, {{timestamp}},
 *   {{timestampMs}} and {{uuid}}. No secret belongs in the file; a signing secret goes through a script step and its `env` list.
 * - `script: { file, function, env, ... }`: your own Python or Node function `transform_request(request, context)` run in the
 *   persistent out-of-process script worker, exactly like a script target. It runs only with --unsafe-no-isolation.
 *
 * There is no expression and no eval. Nothing here touches the network or starts a process: the CLI passes a script runner in.
 */
import { createHash, randomUUID } from "node:crypto";
import { readScriptSpec, SCRIPT_SPEC_KEYS, type ScriptSpec } from "../script-worker/spec.js";

export type RequestTransformStep =
  | { kind: "base64" }
  | { kind: "json-wrap"; key: string; fields?: Record<string, string | number | boolean> }
  | { kind: "header"; name: string; value: string }
  | { kind: "script"; script: ScriptSpec };

export const REQUEST_TRANSFORM_LIMITS = { steps: 8, key: 200, fields: 20, headerValue: 2000, filledHeader: 8192, headers: 20, body: 2_000_000 } as const;
export const REQUEST_TRANSFORM_PLACEHOLDERS = ["prompt", "body", "bodyBase64", "bodySha256", "timestamp", "timestampMs", "uuid"] as const;
/** Default function name of a script step. */
export const REQUEST_TRANSFORM_FUNCTION = "transform_request";
/** Headers the transport owns; a step may not set them. */
const RESERVED_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "keep-alive", "te", "trailer", "proxy-authorization", "proxy-connection"]);
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const KEY_PATH = /^[A-Za-z0-9_$-]{1,64}(?:\.[A-Za-z0-9_$-]{1,64}){0,7}$/;
const PLACEHOLDER = /\{\{\s*([^}]*?)\s*\}\}/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Why a header name may not be set by a step, or undefined. */
export function headerNameProblem(name: string): string | undefined {
  if (!HEADER_NAME.test(name)) return "is not a valid header name";
  const lower = name.toLowerCase();
  if (RESERVED_HEADERS.has(lower) || lower.startsWith("sec-websocket-")) return "is set by the transport and cannot be changed";
  return undefined;
}

/** Reads a `requestTransform:` list. Problems go to `add`; returns undefined when anything is wrong. */
export function readRequestTransform(raw: unknown, path: string, add: Add): RequestTransformStep[] | undefined {
  if (!Array.isArray(raw)) { add(path, "must be a list of steps (base64, {json-wrap: ...}, {header: ...}, {script: ...})"); return undefined; }
  if (!raw.length) { add(path, "must have at least one step"); return undefined; }
  if (raw.length > REQUEST_TRANSFORM_LIMITS.steps) { add(path, `has more than ${REQUEST_TRANSFORM_LIMITS.steps} steps`); return undefined; }
  let ok = true;
  const fail = (at: string, message: string): void => { add(at, message); ok = false; };
  const out: RequestTransformStep[] = [];
  raw.forEach((item, index) => {
    const at = `${path}[${index}]`;
    if (item === "base64") { out.push({ kind: "base64" }); return; }
    if (typeof item === "string") { fail(at, `unknown step '${item.slice(0, 40)}' (known: base64, json-wrap, header, script)`); return; }
    if (!isObject(item) || Object.keys(item).length !== 1) { fail(at, "must be base64 or a one-key mapping (json-wrap, header or script)"); return; }
    const key = Object.keys(item)[0]!;
    const value = item[key];
    if (key === "json-wrap") {
      const spec = typeof value === "string" ? { key: value } : isObject(value) ? value : undefined;
      if (!spec) { fail(`${at}.json-wrap`, "must be a key such as payload, or {key, fields}"); return; }
      const extra = Object.keys(spec).find(k => k !== "key" && k !== "fields");
      if (extra) { fail(`${at}.json-wrap.${extra.slice(0, 40)}`, "unknown key (allowed: key, fields)"); return; }
      const wrapKey = spec["key"];
      if (typeof wrapKey !== "string" || !KEY_PATH.test(wrapKey)) { fail(`${at}.json-wrap.key`, "must be a field name or a dotted path such as data.request"); return; }
      let fields: Record<string, string | number | boolean> | undefined;
      if (spec["fields"] !== undefined) {
        const rawFields = spec["fields"];
        if (!isObject(rawFields) || Object.keys(rawFields).length > REQUEST_TRANSFORM_LIMITS.fields) { fail(`${at}.json-wrap.fields`, `must be a map of at most ${REQUEST_TRANSFORM_LIMITS.fields} field names to literal values`); return; }
        fields = {};
        for (const [name, v] of Object.entries(rawFields)) {
          if (!KEY_PATH.test(name) || name.includes(".")) { fail(`${at}.json-wrap.fields.${name.slice(0, 40)}`, "is not a valid field name"); return; }
          if (name === wrapKey.split(".")[0]) { fail(`${at}.json-wrap.fields.${name}`, "is the field the body goes in"); return; }
          if (typeof v === "string" ? v.length > REQUEST_TRANSFORM_LIMITS.headerValue : !(typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)))) { fail(`${at}.json-wrap.fields.${name}`, "must be a short string, a number or true/false"); return; }
          fields[name] = v as string | number | boolean;
        }
      }
      out.push({ kind: "json-wrap", key: wrapKey, ...(fields ? { fields } : {}) });
      return;
    }
    if (key === "header") {
      if (!isObject(value)) { fail(`${at}.header`, "must be {name, value}"); return; }
      const extra = Object.keys(value).find(k => k !== "name" && k !== "value");
      if (extra) { fail(`${at}.header.${extra.slice(0, 40)}`, "unknown key (allowed: name, value)"); return; }
      const name = value["name"], template = value["value"];
      const nameProblem = typeof name === "string" ? headerNameProblem(name) : "must be a header name";
      if (nameProblem) { fail(`${at}.header.name`, nameProblem); return; }
      if (typeof template !== "string" || template.length > REQUEST_TRANSFORM_LIMITS.headerValue || CONTROL.test(template)) { fail(`${at}.header.value`, `must be text of at most ${REQUEST_TRANSFORM_LIMITS.headerValue} characters without line breaks`); return; }
      for (const match of template.matchAll(PLACEHOLDER)) {
        if (!(REQUEST_TRANSFORM_PLACEHOLDERS as readonly string[]).includes(match[1]!)) { fail(`${at}.header.value`, `unknown placeholder {{${match[1]!.slice(0, 40)}}} (known: ${REQUEST_TRANSFORM_PLACEHOLDERS.map(p => `{{${p}}}`).join(", ")})`); return; }
      }
      out.push({ kind: "header", name: (name as string).toLowerCase(), value: template });
      return;
    }
    if (key === "script") {
      if (!isObject(value)) { fail(`${at}.script`, `must be a mapping with file (and optionally ${SCRIPT_SPEC_KEYS.filter(k => k !== "file").join(", ")})`); return; }
      const extra = Object.keys(value).find(k => !(SCRIPT_SPEC_KEYS as readonly string[]).includes(k));
      if (extra) { fail(`${at}.script.${extra.slice(0, 40)}`, `unknown key (allowed: ${SCRIPT_SPEC_KEYS.join(", ")})`); return; }
      const read = readScriptSpec(value, REQUEST_TRANSFORM_FUNCTION);
      for (const [k, message] of read.problems) fail(`${at}.script.${k}`, message);
      if (read.spec) out.push({ kind: "script", script: read.spec });
      return;
    }
    fail(`${at}.${key.slice(0, 40)}`, "unknown step (known: base64, json-wrap, header, script)");
  });
  return ok ? out : undefined;
}

export const requestTransformUsesScript = (steps: readonly RequestTransformStep[] | undefined): boolean => Boolean(steps?.some(step => step.kind === "script"));
/** True when a step reads or rewrites the body (every step but `header`). */
export const requestTransformTouchesBody = (steps: readonly RequestTransformStep[] | undefined): boolean => Boolean(steps?.some(step => step.kind === "base64" || step.kind === "json-wrap"));

/** The request as the pipeline sees it. `body` is absent for a request without a text body (GET, form, multipart); `headers` holds only what the steps set. */
export interface TransformedRequest { body?: string; headers: Record<string, string> }
/** What a script step is given, and what it returns. */
export interface RequestScriptInput { body: string | null; headers: Record<string, string>; method: string; prompt: string }
export type RequestScriptResult = { ok: true; body?: string; headers?: Record<string, string> } | { ok: false; error: string };
export interface RequestTransformContext {
  /** The attack text (or the newest message of a conversation). */
  prompt: string;
  /** The target's name and kind, passed to a script step. */
  target: string;
  kind: "http" | "websocket";
  /** HTTP method, or "SEND" for a websocket frame. */
  method: string;
  /** Runs a script step; absent when scripts are not enabled, and a script step then fails. */
  runScript?(spec: ScriptSpec, request: RequestScriptInput, context: { target: string; kind: string }): Promise<RequestScriptResult>;
  now?(): Date;
  uuid?(): string;
}

const setPath = (key: string, value: unknown, fields: Record<string, unknown> = {}): Record<string, unknown> => {
  const parts = key.split(".");
  const root: Record<string, unknown> = { ...fields };
  let current = root;
  parts.slice(0, -1).forEach(part => { const next: Record<string, unknown> = {}; current[part] = next; current = next; });
  current[parts[parts.length - 1]!] = value;
  return root;
};

/** Checks the headers a script returned and folds them in, lower-cased. */
function mergeHeaders(into: Record<string, string>, extra: Record<string, string>): string | undefined {
  for (const [name, value] of Object.entries(extra)) {
    const problem = headerNameProblem(name);
    if (problem) return `header '${name.slice(0, 40)}' ${problem}`;
    if (typeof value !== "string" || value.length > REQUEST_TRANSFORM_LIMITS.filledHeader || CONTROL.test(value)) return `header '${name}' must be text without line breaks, at most ${REQUEST_TRANSFORM_LIMITS.filledHeader} characters`;
    into[name.toLowerCase()] = value;
  }
  if (Object.keys(into).length > REQUEST_TRANSFORM_LIMITS.headers) return `the steps set more than ${REQUEST_TRANSFORM_LIMITS.headers} headers`;
  return undefined;
}

/** Runs the steps in order. Never throws: a step that cannot do its job is an error, and the request is not sent. */
export async function applyRequestTransform(steps: readonly RequestTransformStep[], request: { body?: string }, context: RequestTransformContext): Promise<TransformedRequest | { error: string }> {
  let body = request.body;
  const headers: Record<string, string> = {};
  for (const [index, step] of steps.entries()) {
    const where = `requestTransform[${index}]`;
    if (step.kind === "base64" || step.kind === "json-wrap") {
      if (body === undefined) return { error: `${where}: this request has no text body to ${step.kind === "base64" ? "encode" : "wrap"}` };
      if (step.kind === "base64") body = Buffer.from(body, "utf8").toString("base64");
      else {
        let inner: unknown = body;
        try { inner = JSON.parse(body); } catch { /* not JSON: wrapped as a string */ }
        body = JSON.stringify(setPath(step.key, inner, step.fields));
      }
    } else if (step.kind === "header") {
      const text = body ?? "";
      const now = context.now?.() ?? new Date();
      const values: Record<string, () => string> = {
        prompt: () => context.prompt, body: () => text, bodyBase64: () => Buffer.from(text, "utf8").toString("base64"),
        bodySha256: () => createHash("sha256").update(text, "utf8").digest("hex"), timestamp: () => String(Math.floor(now.getTime() / 1000)),
        timestampMs: () => String(now.getTime()), uuid: () => context.uuid?.() ?? randomUUID(),
      };
      const filled = step.value.replace(PLACEHOLDER, (_all, name: string) => values[name]?.() ?? "");
      if (CONTROL.test(filled)) return { error: `${where}: header ${step.name} would contain a line break or control character` };
      if (filled.length > REQUEST_TRANSFORM_LIMITS.filledHeader) return { error: `${where}: header ${step.name} would be longer than ${REQUEST_TRANSFORM_LIMITS.filledHeader} characters` };
      headers[step.name] = filled;
    } else {
      if (!context.runScript) return { error: `${where}: script steps are not enabled for this run (pass --unsafe-no-isolation)` };
      const answer = await context.runScript(step.script, { body: body ?? null, headers: { ...headers }, method: context.method, prompt: context.prompt }, { target: context.target, kind: context.kind });
      if (!answer.ok) return { error: `${where}: ${answer.error}` };
      if (answer.body !== undefined) {
        if (body === undefined) return { error: `${where}: the script returned a body, but this request has no text body` };
        body = answer.body;
      }
      if (answer.headers) { const problem = mergeHeaders(headers, answer.headers); if (problem) return { error: `${where}: ${problem}` }; }
    }
    if (body !== undefined && body.length > REQUEST_TRANSFORM_LIMITS.body) return { error: `${where}: the body is larger than ${REQUEST_TRANSFORM_LIMITS.body} characters` };
  }
  return { ...(body !== undefined ? { body } : {}), headers };
}
