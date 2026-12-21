/**
 * The operator's forward proxy from HTTPS_PROXY, HTTP_PROXY and NO_PROXY, read the way fetch reads them (undici's
 * EnvHttpProxyAgent in Node, and Bun): lower case wins, https falls back to the http proxy, and NO_PROXY is a comma or
 * space separated list where `*` matches every host, an entry starting with `.` or `*` matches by suffix, any other entry
 * matches the host exactly, and `host:port` limits the entry to that port.
 */

export interface EnvProxySettings { httpProxy?: string; httpsProxy?: string; noProxy?: string }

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

/** Does NO_PROXY exempt this URL? */
export function noProxyMatches(url: URL, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  if (noProxy.trim() === "*") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const port = Number(url.port) || (url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : 0);
  for (const entry of noProxy.split(/[,\s]/)) {
    if (!entry) continue;
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    const singleColon = !bracketed ? /^([^:]+):(\d+)$/.exec(entry) : null;
    const rawHost = bracketed ? bracketed[1]! : singleColon ? singleColon[1]! : entry;
    const entryPort = bracketed?.[2] ?? singleColon?.[2];
    const name = rawHost.toLowerCase().replace(/\.$/, "");
    if (entryPort !== undefined && Number(entryPort) !== port) continue;
    if (!/^[.*]/.test(name)) { if (host === name) return true; }
    else if (host.endsWith(name.replace(/^\*/, ""))) return true;
  }
  return false;
}

/** The proxy URL a request to `url` goes through, or undefined to connect directly. */
export function proxyForUrl(url: URL, settings: EnvProxySettings | undefined): string | undefined {
  if (!settings) return undefined;
  const proxy = url.protocol === "https:" ? settings.httpsProxy ?? settings.httpProxy : url.protocol === "http:" ? settings.httpProxy : undefined;
  if (!proxy || noProxyMatches(url, settings.noProxy)) return undefined;
  return proxy;
}
