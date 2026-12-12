// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// Sink settings for the SIEM push. They come from one JSON file named by ZERO_SIEM_CONFIG in the server's process
// environment, never from a repository, a project file or the database. Secrets are never written in that file: each
// is named by the environment variable (or file) that holds it, so the file itself can be kept in configuration
// management without leaking a token.
import { readFileSync } from "node:fs";

export const SIEM_CONFIG_ENV = "ZERO_SIEM_CONFIG";

export const SIEM_SINK_TYPES = ["splunk-hec", "sentinel", "datadog", "elastic", "webhook"] as const;
export type SiemSinkType = (typeof SIEM_SINK_TYPES)[number];
export const WEBHOOK_FORMATS = ["ndjson", "json", "cef"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];
const OUTCOMES = ["ok", "denied", "error"] as const;

export class SiemConfigError extends Error {}

export interface SiemTls {
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
}

/** Which events a sink receives. Empty lists mean all. Actions match exactly or as a dotted prefix (`auth` matches `auth.login`). */
export interface SiemRoute { actions: string[]; outcomes: string[] }

interface SinkBase {
  name: string;
  type: SiemSinkType;
  /** Safe to print: scheme, host and port only. */
  label: string;
  route: SiemRoute;
  batchSize: number;
  tls: SiemTls;
}
export interface SplunkSink extends SinkBase { type: "splunk-hec"; url: URL; token: string; index?: string; sourcetype: string; source: string }
export interface SentinelSink extends SinkBase {
  type: "sentinel"; url: URL; tenantId: string; clientId: string; clientSecret: string; tokenUrl: URL; scope: string;
}
export interface DatadogSink extends SinkBase { type: "datadog"; url: URL; apiKey: string; tags?: string; service: string }
export interface ElasticSink extends SinkBase { type: "elastic"; url: URL; index: string; apiKey: string }
export interface WebhookSink extends SinkBase { type: "webhook"; url: URL; format: WebhookFormat; token?: string; hmacSecret?: string }
export type SiemSinkConfig = SplunkSink | SentinelSink | DatadogSink | ElasticSink | WebhookSink;

export interface SiemConfig {
  sinks: SiemSinkConfig[];
  intervalMs: number;
  /** Most events kept on disk while a sink is behind. Past this the oldest are dropped and counted. */
  maxQueued: number;
  /** A sink counts as down after this many failed attempts in a row, or when its oldest waiting event is older than alertAfterMs. */
  downAfterAttempts: number;
  alertAfterMs: number;
  timeoutMs: number;
  maxDelayMs: number;
}

type Env = Record<string, string | undefined>;
type ReadFile = (path: string) => Buffer;

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SENTINEL_API_VERSION = "2023-01-01";

const isLoopback = (host: string): boolean => {
  const name = host.replace(/^\[|\]$/g, "").toLowerCase();
  return name === "localhost" || name === "::1" || /^127(?:\.\d{1,3}){3}$/.test(name);
};

/** https anywhere; plain http only to this machine (a local forwarder or a test collector). No credentials in the URL. */
export function checkSinkUrl(raw: unknown, where: string): URL {
  if (typeof raw !== "string" || !raw.trim()) throw new SiemConfigError(`${where} is required.`);
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new SiemConfigError(`${where} is not a URL.`); }
  if (url.username || url.password) throw new SiemConfigError(`${where} must not contain a user name or password. Name the secret's environment variable instead.`);
  if (url.protocol === "http:" && !isLoopback(url.hostname)) throw new SiemConfigError(`${where} refuses plain http except to this machine. Use https://.`);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SiemConfigError(`${where} must start with https://.`);
  return url;
}

const labelOf = (url: URL): string => `${url.protocol}//${url.host}`;

function str(value: unknown, where: string, required: true): string;
function str(value: unknown, where: string, required?: false): string | undefined;
function str(value: unknown, where: string, required = false): string | undefined {
  if (value === undefined || value === null || value === "") {
    if (required) throw new SiemConfigError(`${where} is required.`);
    return undefined;
  }
  if (typeof value !== "string") throw new SiemConfigError(`${where} must be a string.`);
  return value.trim();
}

function int(value: unknown, where: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new SiemConfigError(`${where} must be a whole number from ${min} to ${max}.`);
  return value;
}

/** Reads a secret from the environment variable named by `<field>Env`, or the file named by `<field>File`. Inline values are refused. */
function secret(raw: Record<string, unknown>, field: string, where: string, env: Env, readFile: ReadFile, required: true): string;
function secret(raw: Record<string, unknown>, field: string, where: string, env: Env, readFile: ReadFile, required: false): string | undefined;
function secret(raw: Record<string, unknown>, field: string, where: string, env: Env, readFile: ReadFile, required: boolean): string | undefined {
  if (raw[field] !== undefined) throw new SiemConfigError(`${where}.${field}: do not write a secret in the SIEM config file. Set ${field}Env to the name of the environment variable that holds it, or ${field}File to a file.`);
  const envName = str(raw[`${field}Env`], `${where}.${field}Env`);
  const file = str(raw[`${field}File`], `${where}.${field}File`);
  if (envName && file) throw new SiemConfigError(`${where}: set ${field}Env or ${field}File, not both.`);
  if (envName) {
    if (!ENV_NAME.test(envName)) throw new SiemConfigError(`${where}.${field}Env is not an environment variable name.`);
    const value = env[envName]?.trim();
    if (!value) throw new SiemConfigError(`${where}.${field}Env names ${envName}, which is not set.`);
    return value;
  }
  if (file) {
    let value: string;
    try { value = readFile(file).toString("utf8").trim(); } catch { throw new SiemConfigError(`${where}.${field}File could not be read.`); }
    if (!value) throw new SiemConfigError(`${where}.${field}File is empty.`);
    return value;
  }
  if (required) throw new SiemConfigError(`${where} needs ${field}Env (an environment variable name) or ${field}File.`);
  return undefined;
}

function tlsOf(raw: unknown, where: string, readFile: ReadFile): SiemTls {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SiemConfigError(`${where}.tls must be an object with caFile, certFile and keyFile.`);
  const t = raw as Record<string, unknown>;
  const out: SiemTls = {};
  for (const [field, key] of [["caFile", "ca"], ["certFile", "cert"], ["keyFile", "key"]] as const) {
    const path = str(t[field], `${where}.tls.${field}`);
    if (!path) continue;
    try { out[key] = readFile(path); } catch { throw new SiemConfigError(`${where}.tls.${field} could not be read.`); }
  }
  if (Boolean(out.cert) !== Boolean(out.key)) throw new SiemConfigError(`${where}.tls: a client certificate needs both certFile and keyFile.`);
  return out;
}

function routeOf(raw: unknown, where: string): SiemRoute {
  if (raw === undefined) return { actions: [], outcomes: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SiemConfigError(`${where}.route must be an object with actions and outcomes lists.`);
  const r = raw as Record<string, unknown>;
  const list = (value: unknown, field: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) throw new SiemConfigError(`${where}.route.${field} must be a list of names.`);
    return value.map(item => (item as string).trim());
  };
  const outcomes = list(r.outcomes, "outcomes");
  for (const outcome of outcomes) if (!(OUTCOMES as readonly string[]).includes(outcome)) throw new SiemConfigError(`${where}.route.outcomes may hold ${OUTCOMES.join(", ")}.`);
  return { actions: list(r.actions, "actions"), outcomes };
}

/** True when the route lets the event through. */
export function routeMatches(route: SiemRoute, event: { action: string; outcome: string }): boolean {
  if (route.outcomes.length && !route.outcomes.includes(event.outcome)) return false;
  if (route.actions.length && !route.actions.some(action => event.action === action || event.action.startsWith(`${action}.`))) return false;
  return true;
}

function sinkOf(raw: unknown, index: number, env: Env, readFile: ReadFile, defaultBatch: number): SiemSinkConfig {
  const where = `sinks[${index}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SiemConfigError(`${where} must be an object.`);
  const s = raw as Record<string, unknown>;
  const name = str(s.name, `${where}.name`, true);
  if (!NAME.test(name)) throw new SiemConfigError(`${where}.name must be 1 to 40 lower-case letters, digits, - or _.`);
  const type = str(s.type, `${where}.type`, true) as SiemSinkType;
  if (!(SIEM_SINK_TYPES as readonly string[]).includes(type)) throw new SiemConfigError(`${where}.type must be one of ${SIEM_SINK_TYPES.join(", ")}.`);
  const route = routeOf(s.route, where);
  const tls = tlsOf(s.tls, where, readFile);
  const cap = type === "datadog" ? 1000 : 5000;
  const batchSize = int(s.batchSize, `${where}.batchSize`, Math.min(defaultBatch, cap), 1, cap);
  const base = { name, route, tls, batchSize };
  switch (type) {
    case "splunk-hec": {
      const url = checkSinkUrl(s.url, `${where}.url`);
      if (url.pathname === "/" || url.pathname === "") url.pathname = "/services/collector/event";
      return { ...base, type, url, label: labelOf(url), token: secret(s, "token", where, env, readFile, true), ...(str(s.index, `${where}.index`) ? { index: str(s.index, `${where}.index`)! } : {}), sourcetype: str(s.sourcetype, `${where}.sourcetype`) ?? "0security:audit", source: str(s.source, `${where}.source`) ?? "0security" };
    }
    case "sentinel": {
      const endpoint = checkSinkUrl(s.endpoint, `${where}.endpoint`);
      const dcrId = str(s.dcrId, `${where}.dcrId`, true);
      const stream = str(s.stream, `${where}.stream`, true);
      if (!/^[A-Za-z0-9._-]+$/.test(dcrId) || !/^[A-Za-z0-9._-]+$/.test(stream)) throw new SiemConfigError(`${where}: dcrId and stream may hold letters, digits, '.', '-' and '_' only.`);
      const url = new URL(`/dataCollectionRules/${dcrId}/streams/${stream}`, endpoint);
      url.searchParams.set("api-version", str(s.apiVersion, `${where}.apiVersion`) ?? SENTINEL_API_VERSION);
      const tenantId = str(s.tenantId, `${where}.tenantId`, true);
      if (!/^[A-Za-z0-9.-]+$/.test(tenantId)) throw new SiemConfigError(`${where}.tenantId is not a tenant id.`);
      const authority = checkSinkUrl(str(s.authorityHost, `${where}.authorityHost`) ?? "https://login.microsoftonline.com", `${where}.authorityHost`);
      const tokenUrl = new URL(`/${tenantId}/oauth2/v2.0/token`, authority);
      return { ...base, type, url, label: labelOf(url), tenantId, clientId: str(s.clientId, `${where}.clientId`, true), clientSecret: secret(s, "clientSecret", where, env, readFile, true), tokenUrl, scope: str(s.scope, `${where}.scope`) ?? "https://monitor.azure.com//.default" };
    }
    case "datadog": {
      const site = str(s.site, `${where}.site`);
      if (site && !/^[a-z0-9.-]+$/.test(site)) throw new SiemConfigError(`${where}.site is not a Datadog site such as datadoghq.eu.`);
      const url = s.url !== undefined ? checkSinkUrl(s.url, `${where}.url`) : new URL(`https://http-intake.logs.${site ?? "datadoghq.com"}/api/v2/logs`);
      return { ...base, type, url, label: labelOf(url), apiKey: secret(s, "apiKey", where, env, readFile, true), ...(str(s.tags, `${where}.tags`) ? { tags: str(s.tags, `${where}.tags`)! } : {}), service: str(s.service, `${where}.service`) ?? "0security" };
    }
    case "elastic": {
      const url = checkSinkUrl(s.url, `${where}.url`);
      const index = str(s.index, `${where}.index`) ?? "logs-0security.audit-default";
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(index)) throw new SiemConfigError(`${where}.index must be a lower-case index or data stream name.`);
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/_bulk`;
      return { ...base, type, url, label: labelOf(url), index, apiKey: secret(s, "apiKey", where, env, readFile, true) };
    }
    case "webhook": {
      const url = checkSinkUrl(s.url, `${where}.url`);
      const format = (str(s.format, `${where}.format`) ?? "ndjson") as WebhookFormat;
      if (!(WEBHOOK_FORMATS as readonly string[]).includes(format)) throw new SiemConfigError(`${where}.format must be one of ${WEBHOOK_FORMATS.join(", ")}.`);
      const token = secret(s, "token", where, env, readFile, false);
      const hmacSecret = secret(s, "hmacSecret", where, env, readFile, false);
      return { ...base, type, url, label: labelOf(url), format, ...(token ? { token } : {}), ...(hmacSecret ? { hmacSecret } : {}) };
    }
  }
}

/** Parses the SIEM config text. Throws SiemConfigError with the first problem, naming the field but never a secret. */
export function parseSiemConfig(text: string, env: Env = process.env, readFile: ReadFile = path => readFileSync(path)): SiemConfig {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new SiemConfigError(`The SIEM config file is not valid JSON.`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SiemConfigError("The SIEM config file must hold an object with a sinks list.");
  const c = raw as Record<string, unknown>;
  if (!Array.isArray(c.sinks) || !c.sinks.length) throw new SiemConfigError("The SIEM config file needs at least one entry in sinks.");
  if (c.sinks.length > 16) throw new SiemConfigError("The SIEM config file may list at most 16 sinks.");
  const batch = int(c.batchSize, "batchSize", 200, 1, 5000);
  const sinks = c.sinks.map((sink, index) => sinkOf(sink, index, env, readFile, batch));
  const names = new Set<string>();
  for (const sink of sinks) {
    if (names.has(sink.name)) throw new SiemConfigError(`Two sinks are named ${sink.name}. Names must be unique: they key each sink's place in the queue.`);
    names.add(sink.name);
  }
  return {
    sinks,
    intervalMs: int(c.intervalMs, "intervalMs", 2000, 100, 600_000),
    maxQueued: int(c.maxQueued, "maxQueued", 1_000_000, 100, 50_000_000),
    downAfterAttempts: int(c.downAfterAttempts, "downAfterAttempts", 5, 1, 1000),
    alertAfterMs: int(c.alertAfterSeconds, "alertAfterSeconds", 900, 10, 7 * 24 * 3600) * 1000,
    timeoutMs: int(c.timeoutSeconds, "timeoutSeconds", 15, 1, 300) * 1000,
    maxDelayMs: int(c.maxRetryDelaySeconds, "maxRetryDelaySeconds", 300, 1, 3600) * 1000,
  };
}

/** Reads the file named by ZERO_SIEM_CONFIG. Null when the variable is unset. */
export function loadSiemConfig(env: Env = process.env, readFile: ReadFile = path => readFileSync(path)): SiemConfig | null {
  const path = env[SIEM_CONFIG_ENV]?.trim();
  if (!path) return null;
  let text: string;
  try { text = readFile(path).toString("utf8"); } catch { throw new SiemConfigError(`${SIEM_CONFIG_ENV} names a file that could not be read.`); }
  return parseSiemConfig(text, env, readFile);
}
