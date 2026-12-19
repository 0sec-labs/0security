/**
 * Opt-in prompt registry sources: an eval prompt may name `source: langfuse://...`, `helicone://...` or `portkey://...` instead of a
 * `template`. Nothing here runs unless the operator set `evals.promptSources.allowRemote: true` and named the source themselves.
 *
 *   evals:
 *     promptSources:
 *       allowRemote: true                        # opt-in egress; off by default
 *       langfuse: { baseUrlEnv: LANGFUSE_HOST }  # optional: env NAMES, never values
 *     prompts:
 *       - id: support
 *         source: langfuse://support-bot@production   # or langfuse://support-bot:3 for version 3
 *       - id: triage
 *         source: portkey://pp-triage-123
 *         vars: [question]                        # placeholder names the registry should leave as {{question}}
 *         sha256: "<64 hex>"                      # optional pin of the resolved template
 *
 * The rules: one request per prompt, with the key from the named environment variable sent only to that registry's origin; no redirects
 * are followed (so a key never leaves that origin); a 1 MB and 15 second cap; https except for a loopback or private self-hosted host;
 * the case values are NEVER sent: Helicone and Portkey render server-side, so they are asked to fill each declared variable with its own
 * `{{name}}` placeholder and the real values are filled in locally, like a written template. The resolved template is cached on disk
 * with its sha256; a pinned template that is already cached, or a Langfuse prompt asked for by version number, needs no request.
 * The version and hash that were used are returned so the run can record them.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { isPrivateAddress } from "./dataset-remote.js";
import type { EvalPrompt, EvalsConfig } from "./schema.js";

export class PromptSourceError extends Error {}
export type PromptSourceKind = "langfuse" | "helicone" | "portkey";
export const PROMPT_SOURCE_KINDS: readonly PromptSourceKind[] = ["langfuse", "helicone", "portkey"];
export const PROMPT_SOURCE_LIMITS = { timeoutMs: 15_000, bytes: 1_000_000, template: 8000 } as const;

/** A parsed `source:` value. Langfuse takes a version number or a label; Helicone a major and optional minor version; Portkey an id. */
export interface PromptSourceRef { kind: PromptSourceKind; name: string; version?: number; minor?: number; label?: string }
/** What a prompt's `source:` turned into, recorded in the run. */
export interface PromptSourceRecord { prompt: string; source: string; version?: string; sha256: string; from: "network" | "cache" }

/** Names of the environment variables each registry reads. The defaults match the names each vendor documents. */
export interface PromptSourceEnv { baseUrlEnv: string; apiKeyEnv: string; publicKeyEnv?: string }
export interface PromptSourcesConfig { allowRemote: boolean; env: Record<PromptSourceKind, PromptSourceEnv> }
export const DEFAULT_PROMPT_SOURCE_ENV: Readonly<Record<PromptSourceKind, PromptSourceEnv>> = {
  langfuse: { baseUrlEnv: "LANGFUSE_HOST", apiKeyEnv: "LANGFUSE_SECRET_KEY", publicKeyEnv: "LANGFUSE_PUBLIC_KEY" },
  helicone: { baseUrlEnv: "HELICONE_BASE_URL", apiKeyEnv: "HELICONE_API_KEY" },
  portkey: { baseUrlEnv: "PORTKEY_BASE_URL", apiKeyEnv: "PORTKEY_API_KEY" },
};
/** The vendor's hosted API, used when the base URL variable is unset. Only ever contacted for a source the operator named. */
export const DEFAULT_PROMPT_SOURCE_BASE: Readonly<Record<PromptSourceKind, string>> = {
  langfuse: "https://cloud.langfuse.com",
  helicone: "https://api.helicone.ai",
  portkey: "https://api.portkey.ai",
};

const fail = (message: string): never => { throw new PromptSourceError(message); };
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.\/-]{0,199}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const isPromptSource = (value: string): boolean => /^(?:langfuse|helicone|portkey):\/\//i.test(value);

/** Parses `langfuse://<name>[:<version>|@<label>]`, `helicone://<id>[:<major>[.<minor>]]` or `portkey://<id>`. Returns the problem as a string. */
export function parsePromptSource(raw: string): PromptSourceRef | string {
  const m = /^(langfuse|helicone|portkey):\/\/(.+)$/.exec(raw);
  if (!m) return "must start with langfuse://, helicone:// or portkey://";
  const kind = m[1] as PromptSourceKind; const rest = m[2]!;
  if (kind === "langfuse") {
    const l = /^(.+?)(?::(\d{1,9})|@([A-Za-z0-9_.-]{1,64}))?$/.exec(rest);
    if (!l || !NAME.test(l[1]!) || l[1]!.split("/").some(part => part === ".." || part === ".")) return "must look like langfuse://<prompt name>, langfuse://<name>:<version> or langfuse://<name>@<label>";
    return { kind, name: l[1]!, ...(l[2] ? { version: Number(l[2]) } : {}), ...(l[3] ? { label: l[3] } : {}) };
  }
  if (kind === "helicone") {
    const h = /^([A-Za-z0-9_-]{1,128})(?::(\d{1,6})(?:\.(\d{1,6}))?)?$/.exec(rest);
    if (!h) return "must look like helicone://<prompt id>, helicone://<id>:<major> or helicone://<id>:<major>.<minor>";
    return { kind, name: h[1]!, ...(h[2] ? { version: Number(h[2]) } : {}), ...(h[3] ? { minor: Number(h[3]) } : {}) };
  }
  if (!/^[A-Za-z0-9_-]{1,128}(?:@[A-Za-z0-9_.-]{1,64})?$/.test(rest)) return "must look like portkey://<prompt id> or portkey://<prompt id>@<version>";
  return { kind, name: rest };
}

/** Validates `evals.promptSources`. Pushes problems and returns the settings, or undefined when it has problems. */
export function validatePromptSourcesConfig(raw: unknown, problems: string[]): PromptSourcesConfig | undefined {
  const before = problems.length;
  if (!isObject(raw)) { problems.push("evals.promptSources: must be a mapping"); return undefined; }
  const allowed = ["allowRemote", ...PROMPT_SOURCE_KINDS];
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) problems.push(`evals.promptSources.${key.slice(0, 40)}: unknown key (allowed here: ${allowed.join(", ")})`);
  if (raw["allowRemote"] !== undefined && typeof raw["allowRemote"] !== "boolean") problems.push("evals.promptSources.allowRemote: must be true or false");
  const env = { langfuse: { ...DEFAULT_PROMPT_SOURCE_ENV.langfuse }, helicone: { ...DEFAULT_PROMPT_SOURCE_ENV.helicone }, portkey: { ...DEFAULT_PROMPT_SOURCE_ENV.portkey } };
  for (const kind of PROMPT_SOURCE_KINDS) {
    const block = raw[kind];
    if (block === undefined) continue;
    const path = `evals.promptSources.${kind}`;
    if (!isObject(block)) { problems.push(`${path}: must be a mapping`); continue; }
    const fields = kind === "langfuse" ? ["baseUrlEnv", "apiKeyEnv", "publicKeyEnv"] as const : ["baseUrlEnv", "apiKeyEnv"] as const;
    for (const key of Object.keys(block)) if (!(fields as readonly string[]).includes(key)) problems.push(`${path}.${key.slice(0, 40)}: unknown key (allowed here: ${fields.join(", ")})`);
    for (const key of fields) if (block[key] !== undefined) {
      if (typeof block[key] !== "string" || !ENV_NAME.test(block[key])) problems.push(`${path}.${key}: must be the NAME of an environment variable (upper case letters, digits and '_'), not its value`);
      else env[kind][key] = block[key];
    }
  }
  return problems.length > before ? undefined : { allowRemote: raw["allowRemote"] === true, env };
}

/** The registry's base URL: https, or http only for a loopback or private self-hosted host. No credentials, query or fragment. */
export function promptSourceBase(kind: PromptSourceKind, value: string | undefined): URL {
  const raw = value?.trim() || DEFAULT_PROMPT_SOURCE_BASE[kind];
  let url: URL;
  try { url = new URL(raw); } catch { return fail(`${kind}: the base URL is not valid`); }
  if (url.username || url.password) return fail(`${kind}: the base URL must not contain credentials`);
  if (url.search || url.hash) return fail(`${kind}: the base URL must not have a query or fragment`);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const local = host === "localhost" || (isIP(host) ? isPrivateAddress(host) : !host.includes("."));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return fail(`${kind}: the base URL must use https:// (http:// is accepted only for a loopback or private self-hosted host)`);
  return url;
}

export interface PromptResponse { status: number; headers: { get(name: string): string | null }; body: ReadableStream<Uint8Array> | null }
export type PromptFetch = (url: string, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; redirect: "manual"; signal: AbortSignal }) => Promise<PromptResponse>;
export interface PromptResolveOptions { env: Readonly<Record<string, string | undefined>>; cacheDir: string; fetch?: PromptFetch }

async function readJson(response: PromptResponse, kind: PromptSourceKind): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > PROMPT_SOURCE_LIMITS.bytes) { await response.body?.cancel().catch(() => undefined); return fail(`${kind}: the answer is larger than ${PROMPT_SOURCE_LIMITS.bytes} bytes`); }
  const chunks: Buffer[] = []; let total = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > PROMPT_SOURCE_LIMITS.bytes) { await reader.cancel().catch(() => undefined); return fail(`${kind}: the answer is larger than ${PROMPT_SOURCE_LIMITS.bytes} bytes`); }
      chunks.push(Buffer.from(value));
    }
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return fail(`${kind}: the answer is not JSON`); }
}

/** One chat message's text: a string, or the text parts of a content list. Images and other parts are refused. */
function messageText(content: unknown, kind: PromptSourceKind): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(part => isObject(part) && part["type"] === "text" && typeof part["text"] === "string" ? part["text"] : fail(`${kind}: the prompt has a non-text message part; prompt evals send text only`)).join("");
  return fail(`${kind}: a message has no text content`);
}

/** A chat prompt becomes one text, because an eval sends one user message: one message is used as is, several become `role: text` blocks. */
export function messagesToTemplate(messages: unknown, kind: PromptSourceKind): string {
  if (!Array.isArray(messages) || !messages.length) return fail(`${kind}: the prompt has no messages`);
  const parts = messages.map(message => {
    if (!isObject(message)) return fail(`${kind}: a message is not an object`);
    if (message["type"] === "placeholder") return fail(`${kind}: message placeholders are not supported; use {{variables}} inside a message`);
    return { role: typeof message["role"] === "string" ? message["role"] : "user", text: messageText(message["content"], kind) };
  });
  return parts.length === 1 ? parts[0]!.text : parts.map(part => `${part.role}: ${part.text}`).join("\n\n");
}

/** Placeholder values sent to a registry that renders server-side: each declared variable maps to its own `{{name}}`, never a case value. */
const placeholders = (vars: readonly string[] | undefined): Record<string, string> => Object.fromEntries((vars ?? []).map(name => [name, `{{${name}}}`]));

interface Request { url: string; method: "GET" | "POST"; headers: Record<string, string>; body?: string }
function buildRequest(ref: PromptSourceRef, base: URL, env: PromptResolveOptions["env"], names: PromptSourceEnv, vars: readonly string[] | undefined): Request {
  const key = env[names.apiKeyEnv]?.trim();
  if (!key) return fail(`${ref.kind}: set ${names.apiKeyEnv}${ref.kind === "langfuse" ? ` and ${names.publicKeyEnv}` : ""} to fetch ${ref.kind}:// prompts`);
  const root = base.toString().replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "0security-prompt-source" };
  if (ref.kind === "langfuse") {
    const publicKey = env[names.publicKeyEnv ?? ""]?.trim();
    if (!publicKey) return fail(`langfuse: set ${names.publicKeyEnv} and ${names.apiKeyEnv} to fetch langfuse:// prompts`);
    const query = ref.version !== undefined ? `?version=${ref.version}` : ref.label ? `?label=${encodeURIComponent(ref.label)}` : "";
    return { url: `${root}/api/public/v2/prompts/${encodeURIComponent(ref.name)}${query}`, method: "GET", headers: { ...headers, authorization: `Basic ${Buffer.from(`${publicKey}:${key}`).toString("base64")}` } };
  }
  headers["content-type"] = "application/json";
  if (ref.kind === "helicone") {
    const filter = ref.version === undefined ? {} : {
      left: { prompts_versions: { major_version: { equals: ref.version } } }, operator: "and",
      right: ref.minor === undefined ? "all" : { prompts_versions: { minor_version: { equals: ref.minor } } },
    };
    return { url: `${root}/v1/prompt/${encodeURIComponent(ref.name)}/compile`, method: "POST", headers: { ...headers, authorization: `Bearer ${key}` }, body: JSON.stringify({ filter, inputs: placeholders(vars) }) };
  }
  return { url: `${root}/v1/prompts/${encodeURIComponent(ref.name)}/render`, method: "POST", headers: { ...headers, "x-portkey-api-key": key }, body: JSON.stringify({ variables: placeholders(vars) }) };
}

/** Reads the template and the version (when the registry says) out of the answer. */
export function templateFrom(kind: PromptSourceKind, data: unknown): { template: string; version?: string } {
  if (!isObject(data)) return fail(`${kind}: unexpected answer`);
  if (kind === "langfuse") {
    const prompt = data["prompt"];
    const template = typeof prompt === "string" ? prompt : messagesToTemplate(prompt, kind);
    const labels = Array.isArray(data["labels"]) ? data["labels"].filter((l): l is string => typeof l === "string").slice(0, 5) : [];
    return { template, ...(typeof data["version"] === "number" ? { version: `${data["version"]}${labels.length ? ` (${labels.join(", ")})` : ""}` } : {}) };
  }
  if (kind === "helicone") {
    if (typeof data["error"] === "string" && data["error"]) return fail(`helicone: ${data["error"].slice(0, 160)}`);
    const compiled = isObject(data["data"]) ? data["data"]["prompt_compiled"] : undefined;
    if (typeof compiled === "string") return { template: compiled };
    if (isObject(compiled) && Array.isArray(compiled["messages"])) return { template: messagesToTemplate(compiled["messages"], kind) };
    return fail("helicone: the answer has no compiled prompt");
  }
  if (data["success"] !== true || !isObject(data["data"])) return fail("portkey: the render request did not succeed");
  const rendered = data["data"];
  if (Array.isArray(rendered["messages"])) return { template: messagesToTemplate(rendered["messages"], kind) };
  if (typeof rendered["prompt"] === "string") return { template: rendered["prompt"] };
  return fail("portkey: the answer has no messages or prompt");
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
interface CacheEntry { source: string; template: string; version?: string; sha256: string; fetchedAt: string }
function readCache(dir: string, key: string): CacheEntry | undefined {
  try {
    const entry = JSON.parse(readFileSync(join(dir, `${key}.json`), "utf8")) as CacheEntry;
    return typeof entry.template === "string" && sha(entry.template) === entry.sha256 ? entry : undefined;
  } catch { return undefined; }
}
function writeCache(dir: string, key: string, entry: CacheEntry): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${key}.json.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, join(dir, `${key}.json`));
  } catch { /* an unwritable cache only costs a refetch */ }
}

/** Fetches (or reads from the cache) one prompt's template. Throws a PromptSourceError for every refusal. */
export async function fetchPromptSource(prompt: EvalPrompt, config: PromptSourcesConfig | undefined, options: PromptResolveOptions): Promise<{ template: string; record: PromptSourceRecord }> {
  const source = prompt.source?.uri ?? fail(`prompt ${prompt.id} has no source`);
  if (config?.allowRemote !== true) return fail(`prompt ${prompt.id}: ${source.slice(0, 80)} is a prompt registry source; set evals.promptSources.allowRemote: true to allow fetching it (keys are read from environment variables)`);
  const ref = parsePromptSource(source);
  if (typeof ref === "string") return fail(`prompt ${prompt.id}: source ${ref}`);
  const names = config.env[ref.kind];
  const base = promptSourceBase(ref.kind, options.env[names.baseUrlEnv]);
  const pin = prompt.source?.sha256;
  // The cache key covers the base URL and the declared variables, since both change what the registry returns.
  const key = sha(JSON.stringify([source, base.toString(), prompt.source?.vars ?? []])).slice(0, 32);
  const cached = readCache(options.cacheDir, key);
  const immutable = ref.kind === "langfuse" && ref.version !== undefined;
  if (cached && (pin ? cached.sha256 === pin : immutable)) return { template: cached.template, record: { prompt: prompt.id, source, ...(cached.version ? { version: cached.version } : {}), sha256: cached.sha256, from: "cache" } };

  const request = buildRequest(ref, base, options.env, names, prompt.source?.vars);
  const doFetch: PromptFetch = options.fetch ?? ((url, init) => fetch(url, init) as Promise<PromptResponse>);
  let response: PromptResponse;
  try { response = await doFetch(request.url, { method: request.method, headers: request.headers, ...(request.body ? { body: request.body } : {}), redirect: "manual", signal: AbortSignal.timeout(PROMPT_SOURCE_LIMITS.timeoutMs) }); }
  catch (error) { return fail(`prompt ${prompt.id}: could not reach ${ref.kind} (${error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error"})`); }
  if (response.status >= 300 && response.status < 400) { await response.body?.cancel().catch(() => undefined); return fail(`prompt ${prompt.id}: ${ref.kind} answered with a redirect, which is not followed (check the base URL)`); }
  if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return fail(`prompt ${prompt.id}: ${ref.kind} answered HTTP ${response.status}${response.status === 401 || response.status === 403 ? " (check the API key)" : response.status === 404 ? " (no such prompt, version or label)" : ""}`); }
  const { template, version } = templateFrom(ref.kind, await readJson(response, ref.kind));
  const versionText = version ?? (ref.version !== undefined ? `${ref.version}${ref.minor !== undefined ? `.${ref.minor}` : ""}` : ref.label);
  const digest = sha(template);
  if (pin && digest !== pin) return fail(`prompt ${prompt.id}: sha256 mismatch for ${source.slice(0, 80)}: expected ${pin}, got ${digest}; the prompt changed or the pin is wrong`);
  writeCache(options.cacheDir, key, { source, template, ...(versionText ? { version: versionText } : {}), sha256: digest, fetchedAt: new Date().toISOString() });
  return { template, record: { prompt: prompt.id, source, ...(versionText ? { version: versionText } : {}), sha256: digest, from: "network" } };
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
const PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Checks a fetched template with the same rules as a written one, plus: every case without a dataset defines its variables. */
function templateProblem(template: string, evals: EvalsConfig): string | undefined {
  if (!template.trim()) return "the registry returned an empty prompt";
  if (template.length > PROMPT_SOURCE_LIMITS.template) return `the prompt is longer than ${PROMPT_SOURCE_LIMITS.template} characters`;
  if (CONTROL.test(template)) return "the prompt contains a control character";
  const names = [...new Set([...template.matchAll(PLACEHOLDER)].map(match => match[1] ?? ""))];
  const bad = names.find(name => !VAR_NAME.test(name));
  if (bad !== undefined) return `placeholder {{${bad.slice(0, 40)}}} must be a name of letters, digits and '_'`;
  for (const c of evals.cases) if (!c.dataset) {
    const missing = names.find(name => !Object.hasOwn(c.vars, name) && !Object.hasOwn(c.derivedVars ?? {}, name));
    if (missing) return `uses {{${missing}}}, which case ${c.id} does not define`;
  }
  return undefined;
}

/**
 * Resolves every prompt that names a `source:` (once each). Does nothing, and contacts nothing, when no prompt names one. Returns the
 * config with the templates filled in and `resolved` set, notes for the run's warnings and the records to store with the results.
 */
export async function resolvePromptSources(evals: EvalsConfig, options: PromptResolveOptions): Promise<{ evals: EvalsConfig; notes: string[]; records: PromptSourceRecord[] }> {
  if (!evals.prompts.some(p => p.source)) return { evals, notes: [], records: [] };
  const prompts: EvalPrompt[] = []; const notes: string[] = []; const records: PromptSourceRecord[] = [];
  for (const prompt of evals.prompts) {
    if (!prompt.source || prompt.resolved) { prompts.push(prompt); continue; }
    const { template, record } = await fetchPromptSource(prompt, evals.promptSources, options);
    const problem = templateProblem(template, evals);
    if (problem) fail(`prompt ${prompt.id} (${prompt.source.uri.slice(0, 80)}): ${problem}`);
    prompts.push({ ...prompt, template, resolved: record });
    records.push(record);
    notes.push(`prompt ${prompt.id}: ${record.source}${record.version ? ` version ${record.version}` : ""}, sha256 ${record.sha256.slice(0, 12)}, ${record.from === "cache" ? "from the cache, no request made" : "fetched"}; ${prompt.source.sha256 ? "pin verified" : "not pinned (set sha256 on the prompt)"}`);
  }
  return { evals: { ...evals, prompts }, notes, records };
}
