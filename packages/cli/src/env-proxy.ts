/**
 * Honour HTTPS_PROXY, HTTP_PROXY and NO_PROXY for red-team and eval traffic: the requests to targets, providers and the model judge.
 *
 * Nothing changes unless one of the proxy variables is set. When one is, Node's own `http.setGlobalProxyFromEnv` (Node 24.x and
 * later builds) installs undici's EnvHttpProxyAgent as the fetch dispatcher, so every fetch in the process goes through the proxy
 * except hosts that NO_PROXY names. No dependency is added: undici is the fetch inside Node. Bun reads the same variables in its own
 * fetch, so nothing is installed there. On a Node build without the function the caller gets a hint to set NODE_USE_ENV_PROXY=1,
 * which makes Node do the same at startup.
 *
 * This is installed only by the commands that send red-team or eval traffic (`redteam`, `eval`), never for the whole CLI, so a
 * corporate proxy variable cannot reroute the console's own calls to localhost.
 */
import * as http from "node:http";

export interface EnvProxySettings { httpProxy?: string; httpsProxy?: string; noProxy?: string }

/** What `installEnvProxy` did, for a one-line notice. Secrets never appear: proxy URLs are shown without credentials. */
export type EnvProxyOutcome =
  | { kind: "none" }
  | { kind: "installed"; settings: EnvProxySettings }
  | { kind: "runtime" }
  | { kind: "unsupported"; settings: EnvProxySettings };

type SetGlobalProxy = (env: NodeJS.ProcessEnv) => () => void;

const pick = (env: NodeJS.ProcessEnv, lower: string, upper: string): string | undefined => {
  const value = (env[lower] ?? env[upper])?.trim();
  return value ? value : undefined;
};

/** The proxy variables in `env` (lower case wins, as in curl), or undefined when no proxy is set. NO_PROXY alone changes nothing. */
export function proxySettingsFromEnv(env: NodeJS.ProcessEnv): EnvProxySettings | undefined {
  const httpProxy = pick(env, "http_proxy", "HTTP_PROXY");
  const httpsProxy = pick(env, "https_proxy", "HTTPS_PROXY");
  if (!httpProxy && !httpsProxy) return undefined;
  const noProxy = pick(env, "no_proxy", "NO_PROXY");
  return { ...(httpProxy ? { httpProxy } : {}), ...(httpsProxy ? { httpsProxy } : {}), ...(noProxy ? { noProxy } : {}) };
}

/** A proxy URL with any user name and password removed, for messages. */
export function redactProxyUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) { url.username = ""; url.password = ""; }
    return url.toString().replace(/\/$/, "");
  } catch { return "(invalid proxy URL)"; }
}

/** The env subset handed to Node: only the proxy variables, so nothing else in the environment is read. */
function proxyEnv(settings: EnvProxySettings): NodeJS.ProcessEnv {
  return {
    ...(settings.httpProxy ? { HTTP_PROXY: settings.httpProxy } : {}),
    ...(settings.httpsProxy ? { HTTPS_PROXY: settings.httpsProxy } : {}),
    ...(settings.noProxy ? { NO_PROXY: settings.noProxy } : {}),
  };
}

/** A typo in a proxy URL is a clear error rather than a silent direct connection. */
function checkProxyUrls(settings: EnvProxySettings): void {
  for (const url of [settings.httpProxy, settings.httpsProxy]) {
    if (url && !URL.canParse(url)) throw new Error(`The proxy URL in HTTP(S)_PROXY is not a valid URL: ${redactProxyUrl(url)}`);
  }
}

const isBun = (): boolean => typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const nodeSetter = (): SetGlobalProxy | undefined => {
  const fn = (http as unknown as { setGlobalProxyFromEnv?: SetGlobalProxy }).setGlobalProxyFromEnv;
  return typeof fn === "function" ? fn : undefined;
};

export interface InstallEnvProxyOptions { bun?: boolean; setGlobalProxy?: SetGlobalProxy | undefined }

let installed: { key: string; restore: () => void } | undefined;

/**
 * Routes this process's fetch traffic through the proxy the environment names. Idempotent for the same settings.
 * Throws on a proxy URL Node cannot parse, so a typo is a clear error rather than a silent direct connection.
 */
export function installEnvProxy(env: NodeJS.ProcessEnv = process.env, options: InstallEnvProxyOptions = {}): EnvProxyOutcome {
  const settings = proxySettingsFromEnv(env);
  if (!settings) return { kind: "none" };
  if (options.bun ?? isBun()) return { kind: "runtime" };
  // Node already applies the variables itself when started with NODE_USE_ENV_PROXY=1 or --use-env-proxy.
  if (env["NODE_USE_ENV_PROXY"] === "1" || process.execArgv.includes("--use-env-proxy")) return { kind: "runtime" };
  const setter = "setGlobalProxy" in options ? options.setGlobalProxy : nodeSetter();
  if (!setter) return { kind: "unsupported", settings };
  checkProxyUrls(settings);
  const key = JSON.stringify(settings);
  if (installed?.key === key) return { kind: "installed", settings };
  installed?.restore();
  installed = { key, restore: setter(proxyEnv(settings)) };
  return { kind: "installed", settings };
}

/** Undo `installEnvProxy` (tests). */
export function restoreEnvProxy(): void {
  installed?.restore();
  installed = undefined;
}

/** One line for stderr describing the outcome, or undefined when there is nothing to say. */
export function describeEnvProxy(outcome: EnvProxyOutcome): string | undefined {
  if (outcome.kind === "unsupported") {
    return "HTTPS_PROXY/HTTP_PROXY is set but this Node build cannot apply it from inside the process; requests go direct. Run with NODE_USE_ENV_PROXY=1 (Node 24.5+) to use the proxy.";
  }
  return undefined;
}

/** For a `preAction` hook: installs the proxy and writes the hint when the runtime cannot. */
export function applyEnvProxyForCommand(env: NodeJS.ProcessEnv = process.env, err: (text: string) => void = text => { process.stderr.write(`${text}\n`); }): void {
  const note = describeEnvProxy(installEnvProxy(env));
  if (note) err(note);
}

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.2");
const scoped = new Map<string, unknown>();

/**
 * A fetch that uses the proxy `env` names for its own requests only, leaving the process-wide dispatcher alone. The console uses
 * it for "test target" and "discover", which run inside the long-lived console server. Node does not export undici's classes, so
 * the proxy agent is borrowed: `setGlobalProxyFromEnv` builds one, it is read back, and the previous dispatcher is restored at once
 * (all synchronously, so no other request can see the swap). Returns `base` unchanged when no proxy is set or the runtime applies
 * the variables itself.
 */
export function envProxyFetch(env: NodeJS.ProcessEnv, base: typeof fetch = fetch, options: InstallEnvProxyOptions = {}): typeof fetch {
  const settings = proxySettingsFromEnv(env);
  if (!settings || (options.bun ?? isBun()) || env["NODE_USE_ENV_PROXY"] === "1") return base;
  const key = JSON.stringify(settings);
  if (installed?.key === key) return base;
  let dispatcher = scoped.get(key);
  if (!dispatcher) {
    const setter = "setGlobalProxy" in options ? options.setGlobalProxy : nodeSetter();
    if (!setter) return base;
    checkProxyUrls(settings);
    const restore = setter(proxyEnv(settings));
    try { dispatcher = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER]; } finally { restore(); }
    if (!dispatcher) return base;
    scoped.set(key, dispatcher);
  }
  const chosen = dispatcher;
  return ((input, init) => base(input, { ...init, dispatcher: chosen } as RequestInit)) as typeof fetch;
}
