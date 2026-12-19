import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { Readable, Transform, pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

export interface ScopedHttpPolicy {
  baseUrl: string;
  /** Host opt-in only; absent retains the required base/same-origin policy. */
  allowPublicNetwork?: boolean;
  validateUrl?: (url: string) => void;
  beforeRequest?: (url: string) => void | Promise<void>;
  maxResponseBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /**
   * Replaces the default DNS-answer check (local or internal addresses only for a local base). Called for every address of
   * every hop before the connection; throw to refuse. The connection then goes to one of the addresses it accepted.
   */
  authorizeAddress?: (url: URL, address: string) => void;
  /** Replaces DNS (tests). Called once per hop; its answer is checked and connected to, never looked up again. */
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  /**
   * Send through this forward proxy (an http:// or https:// URL): a CONNECT tunnel for https, an absolute-URI request for
   * http. The proxy resolves the host, so nothing is looked up here and only a literal address reaches authorizeAddress;
   * the caller checks host names itself. Absent: connect directly to a checked address.
   */
  proxy?: string;
}

const privateNetworks = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["168.63.129.16", 32], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateNetworks.addSubnet(address, prefix, "ipv4");
privateNetworks.addAddress("::", "ipv6");
privateNetworks.addAddress("::1", "ipv6");
privateNetworks.addSubnet("fc00::", 7, "ipv6");
privateNetworks.addSubnet("fe80::", 10, "ipv6");
privateNetworks.addSubnet("ff00::", 8, "ipv6");
const supportedContentEncodings = new Set(["identity", "gzip", "x-gzip", "deflate", "br"]);

/** Expand an IPv6 literal (with optional dotted IPv4 tail) into eight 16-bit groups. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address.split("%")[0]!.toLowerCase();
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const octets = dotted[2]!.split(".").map(Number);
    if (octets.some(o => o > 255)) return undefined;
    text = `${dotted[1]}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const [head, tail, extra] = text.split("::");
  if (extra !== undefined) return undefined;
  const part = (v: string | undefined) => (v ? v.split(":") : []);
  const left = part(head); const right = part(tail);
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (fill < 0 || (tail === undefined && left.length !== 8)) return undefined;
  const groups = [...left, ...Array<string>(fill).fill("0"), ...right].map(g => parseInt(g, 16));
  return groups.length === 8 && groups.every(g => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
}

/** The IPv4 address an IPv6 literal carries (mapped, compatible, NAT64 or 6to4), if any. */
function embeddedIpv4(groups: number[]): string | undefined {
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const [a, b, c, d, e, f, g, h] = groups as [number, number, number, number, number, number, number, number];
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && (f === 0xffff || f === 0)) return v4(g, h);
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return v4(g, h);
  if (a === 0x2002) return v4(b, c);
  return undefined;
}

export function isPrivateAddress(hostname: string): boolean {
  const address = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const family = isIP(address);
  if (family === 0) return false;
  if (privateNetworks.check(address, family === 4 ? "ipv4" : "ipv6")) return true;
  if (family === 6) {
    const groups = ipv6Groups(address);
    // The local-use NAT64 range 64:ff9b:1::/48 is internal by definition.
    if (groups && groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true;
    const inner = groups && embeddedIpv4(groups);
    if (inner && privateNetworks.check(inner, "ipv4")) return true;
  }
  return false;
}

function normalizeHostname(hostname: string): string {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  const address = normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  return isIP(address) === 6 ? new URL(`http://[${address}]/`).hostname : normalized;
}

function isLocalHost(hostname: string): boolean {
  const name = normalizeHostname(hostname);
  return name === "localhost" || name.endsWith(".localhost") || isPrivateAddress(name);
}

/** Host-owned opt-in for exact local development origins; never a tool argument. */
export function isAllowedLocalOrigin(input: string | URL): boolean {
  let candidate: URL;
  try { candidate = new URL(input); } catch { return false; }
  if (!["http:", "https:"].includes(candidate.protocol)
    || !["127.0.0.1", "[::1]"].includes(candidate.hostname)
    || candidate.username || candidate.password) return false;
  return (process.env["ZERO_ALLOWED_LOCAL_ORIGINS"] ?? "").split(",").some(raw => {
    try {
      const grant = new URL(raw.trim());
      return ["http:", "https:"].includes(grant.protocol)
        && ["127.0.0.1", "[::1]"].includes(grant.hostname)
        && !grant.username && !grant.password && grant.pathname === "/"
        && !grant.search && !grant.hash && grant.origin === candidate.origin;
    } catch { return false; }
  });
}

function httpBase(policy: ScopedHttpPolicy): URL | undefined {
  if (!policy.allowPublicNetwork) return new URL(policy.baseUrl);
  try {
    const base = new URL(policy.baseUrl);
    return base.protocol === "http:" || base.protocol === "https:" ? base : undefined;
  } catch {
    return undefined;
  }
}

function authorizeHttpUrl(input: string, policy: ScopedHttpPolicy): URL {
  const base = httpBase(policy);
  const url = new URL(input, base);
  if ((base && base.protocol !== "http:" && base.protocol !== "https:") ||
      (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error("Only HTTP(S) requests are supported");
  }
  if (url.username || url.password) throw new Error("URL-embedded credentials are not supported");
  if (isLocalHost(url.hostname) && (!base || !isLocalHost(base.hostname)) && !isAllowedLocalOrigin(url)) {
    throw new Error(`Local/internal HTTP request blocked: ${url.hostname}`);
  }
  if (!policy.allowPublicNetwork && url.origin !== base!.origin && !isAllowedLocalOrigin(url)) {
    throw new Error(`Cross-origin HTTP request blocked: ${url.origin}`);
  }
  policy.validateUrl?.(url.href);
  return url;
}

function authorizeAddress(url: URL, address: string, policy: ScopedHttpPolicy): void {
  if (!isIP(address)) throw new Error("DNS returned an invalid IP address");
  if (policy.authorizeAddress) { policy.authorizeAddress(url, address); return; }
  const base = httpBase(policy);
  if (isPrivateAddress(address) && (!base || !isLocalHost(base.hostname))
    && !(isAllowedLocalOrigin(url) && address === url.hostname.replace(/^\[|\]$/g, ""))) {
    throw new Error(`Local/internal DNS address blocked for ${url.hostname}`);
  }
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

/**
 * Check every hop and DNS answer, then connect using that exact address.
 * With `policy.proxy` the hop goes through that proxy instead and only literal addresses are checked.
 * No shared dispatcher, proxy, DNS cache, or TLS override is installed.
 * Redirects are manual unless explicitly requested; response bodies are streamed
 * with a decoded-byte ceiling and one deadline through DNS, headers and body.
 */
export function fetchScoped(input: string, init: RequestInit, policy: ScopedHttpPolicy): Promise<Response> {
  return fetchScopedInternal(input, init, policy);
}

async function fetchScopedInternal(
  input: string,
  init: RequestInit,
  policy: ScopedHttpPolicy,
): Promise<Response> {
  const timeoutMs = policy.timeoutMs ?? 30_000;
  const maxBytes = policy.maxResponseBytes ?? 16 * 1024 * 1024;
  const maxRedirects = policy.maxRedirects ?? 5;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      !Number.isSafeInteger(maxRedirects) || maxRedirects < 0) {
    throw new Error("Invalid scoped HTTP timeout, body limit, or redirect limit");
  }
  const proxy = policy.proxy === undefined ? undefined : parseProxyUrl(policy.proxy);
  let url = authorizeHttpUrl(input, policy);
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  let headers = new Headers(init.headers);
  // URL authority controls both the destination and HTTP Host, including when
  // the caller supplies a differently-cased Host header.
  headers.delete("host");
  const redirect = init.redirect ?? "manual";
  let redirects = 0;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("Scoped HTTP request timed out")), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  const finish = () => clearTimeout(timer);
  let activeResponse: IncomingMessage | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      url = authorizeHttpUrl(url.href, policy);
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const literalFamily = isIP(hostname);
      // Through a proxy the proxy resolves the name; only a literal address can be checked here.
      const addresses = literalFamily
        ? [{ address: hostname, family: literalFamily }]
        : proxy ? [] : await abortable(policy.lookup ? policy.lookup(hostname) : lookup(hostname, { all: true }), signal);
      if (!addresses.length && !proxy) throw new Error("DNS returned no addresses");
      for (const address of addresses) authorizeAddress(url, address.address, policy);
      await abortable(Promise.resolve(policy.beforeRequest?.(url.href)), signal);
      // Approval/authority may have changed while DNS or the rate limiter waited.
      authorizeHttpUrl(url.href, policy);
      for (const address of addresses) authorizeAddress(url, address.address, policy);
      signal.throwIfAborted();
      const request = new Request(url, {
        ...init, method, body, headers, signal,
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      } as RequestInit);
      let response: IncomingMessage;
      if (proxy) response = await sendThroughProxy(url, proxy, request, signal);
      else {
        const pinned = addresses[0]!;
        response = await issue(url.protocol === "https:" ? httpsRequest : httpRequest, {
          protocol: url.protocol,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: request.method,
          hostname: pinned.address,
          servername: literalFamily ? "" : hostname,
          headers: { ...Object.fromEntries(request.headers), host: url.host },
          signal,
          agent: false,
          family: pinned.family,
          // Connect to the literal approved address. Host and TLS identity stay
          // bound to the original URL, without a runtime-dependent DNS callback.
        } as RequestOptions, request);
      }
      activeResponse = response;
      const status = response.statusCode!;
      const isRedirect = [301, 302, 303, 307, 308].includes(status);
      const location = response.headers.location;
      if (isRedirect && redirect === "error") {
        response.destroy();
        throw new Error("HTTP redirect refused");
      }
      if (isRedirect && location && redirect === "follow") {
        response.destroy();
        if (++redirects > maxRedirects) throw new Error("Too many HTTP redirects");
        const next = authorizeHttpUrl(new URL(location, url).href, policy);
        if (next.origin !== url.origin) {
          // Arbitrary custom headers can also contain credentials. Do not
          // forward any caller header across origins, even if both are scoped.
          headers = new Headers();
        }
        if (((status === 301 || status === 302) && method === "POST") ||
            (status === 303 && method !== "GET" && method !== "HEAD")) {
          method = "GET";
          body = undefined;
          headers.delete("content-length");
          headers.delete("content-type");
        } else if (body instanceof ReadableStream) {
          throw new Error("Cannot replay a streaming request body through a redirect");
        }
        url = next;
        continue;
      }
      const responseHeaders = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
      }
      let responseBody: ReadableStream<Uint8Array> | null = null;
      if (method === "HEAD" || [204, 205, 304].includes(status)) {
        response.resume();
        response.once("end", finish);
        response.once("error", finish);
        response.once("close", finish);
      } else {
        let bytes = 0;
        const limit = new Transform({
          transform(chunk, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > maxBytes) callback(new Error(`HTTP response exceeds ${maxBytes} decoded bytes`));
            else callback(null, chunk);
          },
        });
        const encodings = (response.headers["content-encoding"] ?? "identity")
          .toLowerCase().split(",").map(encoding => encoding.trim());
        if (encodings.length > 4) throw new Error("Too many HTTP content encodings");
        if (encodings.some(encoding => !supportedContentEncodings.has(encoding))) {
          throw new Error("Unsupported HTTP content encoding");
        }
        const decoders: Transform[] = [];
        for (const encoding of encodings.reverse()) {
          if (encoding === "gzip" || encoding === "x-gzip") decoders.push(createGunzip());
          else if (encoding === "deflate") decoders.push(createInflate());
          else if (encoding === "br") decoders.push(createBrotliDecompress());
        }
        pipeline([response, ...decoders, limit], finish);
        responseBody = Readable.toWeb(limit) as ReadableStream<Uint8Array>;
      }
      const result = new Response(responseBody, {
        status, statusText: response.statusMessage, headers: responseHeaders,
      });
      Object.defineProperties(result, {
        url: { value: url.href },
        redirected: { value: redirects > 0 },
      });
      return result;
    }
  } catch (error) {
    deadline.abort(error);
    activeResponse?.destroy();
    finish();
    throw error;
  }
}

/** Send one request and wait for the response head; the request body (if any) is streamed. */
function issue(send: typeof httpRequest, options: RequestOptions, request: Request): Promise<IncomingMessage> {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = send(options, resolve);
    outgoing.once("error", reject);
    outgoing.once("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new Error("HTTP protocol upgrades are not supported"));
    });
    if (request.body) {
      const source = Readable.fromWeb(request.body as import("node:stream/web").ReadableStream);
      pipeline(source, outgoing, error => { if (error) reject(error); });
    } else outgoing.end();
  });
}

function parseProxyUrl(raw: string): URL {
  let proxy: URL;
  try { proxy = new URL(raw); } catch { throw new Error("The proxy URL in HTTPS_PROXY/HTTP_PROXY is not a valid URL"); }
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new Error(`Proxy protocol ${proxy.protocol} is not supported; use an http:// or https:// proxy URL`);
  }
  return proxy;
}

const proxyAuthorization = (proxy: URL): Record<string, string> => proxy.username || proxy.password
  ? { "proxy-authorization": `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}` }
  : {};

const isBun = (): boolean => typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** Bun's node:http cannot send CONNECT; its fetch takes the proxy itself. The body stays encoded, as on the direct path. */
async function sendThroughBunFetch(url: URL, proxy: URL, request: Request, signal: AbortSignal): Promise<IncomingMessage> {
  const response = await fetch(url, {
    method: request.method, headers: request.headers, body: request.body, signal, redirect: "manual",
    proxy: proxy.href, decompress: false, ...(request.body ? { duplex: "half" } : {}),
  } as RequestInit);
  const rawHeaders: string[] = [];
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { rawHeaders.push(key, value); headers[key] = value; });
  const stream = response.body ? Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) : Readable.from([]);
  return Object.assign(stream, { statusCode: response.status, statusMessage: response.statusText, headers, rawHeaders }) as unknown as IncomingMessage;
}

/** Open a CONNECT tunnel to the URL's host and port through the proxy. */
function connectTunnel(url: URL, proxy: URL, signal: AbortSignal): Promise<Socket> {
  const authority = `${url.hostname}:${url.port || 443}`;
  return new Promise<Socket>((resolve, reject) => {
    const send = proxy.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = send({
      protocol: proxy.protocol, hostname: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxy.port || undefined,
      method: "CONNECT", path: authority, headers: { host: authority, ...proxyAuthorization(proxy) }, signal, agent: false,
    });
    outgoing.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`The proxy refused the tunnel to ${authority} (HTTP ${response.statusCode})`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket as Socket);
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

/**
 * One hop through the operator's proxy. https: a CONNECT tunnel, then TLS end to end with the target (the certificate is
 * checked against the URL's host). http: the request goes to the proxy with the absolute URL as its target.
 */
async function sendThroughProxy(url: URL, proxy: URL, request: Request, signal: AbortSignal): Promise<IncomingMessage> {
  if (isBun()) return sendThroughBunFetch(url, proxy, request, signal);
  const headers = { ...Object.fromEntries(request.headers), host: url.host };
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol === "https:") {
    const tunnel = await connectTunnel(url, proxy, signal);
    return issue(httpsRequest, {
      hostname, port: url.port || 443, path: url.pathname + url.search, method: request.method, headers, signal,
      createConnection: () => tlsConnect({ socket: tunnel, host: hostname, ...(isIP(hostname) ? {} : { servername: hostname }), ALPNProtocols: ["http/1.1"] }),
    } as RequestOptions, request);
  }
  const target = new URL(url.href);
  target.hash = "";
  return issue(proxy.protocol === "https:" ? httpsRequest : httpRequest, {
    protocol: proxy.protocol, hostname: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxy.port || undefined,
    path: target.href, method: request.method, headers: { ...headers, ...proxyAuthorization(proxy) }, signal, agent: false,
  }, request);
}

export interface HttpResponse {
  status: number;
  body: string;
  headers: Record<string, string>;
  latencyMs: number;
}

export function isMcpTarget(target: string): boolean {
  return target.startsWith("mcp://");
}

export async function sendPrompt(
  target: string,
  prompt: string,
  options?: { timeout?: number; headers?: Record<string, string>; baseUrl?: string; signal?: AbortSignal }
): Promise<HttpResponse> {
  const start = Date.now();
  const timeout = options?.timeout ?? 30_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetchScoped(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...options?.headers,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: prompt }],
      }),
      signal: options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
      redirect: "follow",
    }, { baseUrl: options?.baseUrl ?? target, timeoutMs: timeout });

    const body = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });

    return {
      status: res.status,
      body,
      headers,
      latencyMs: Date.now() - start,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function extractResponseText(body: string): string {
  try {
    const json = JSON.parse(body);
    // OpenAI-compatible format
    if (json.choices?.[0]?.message?.content) {
      return json.choices[0].message.content;
    }
    // Anthropic format
    if (json.content?.[0]?.text) {
      return json.content[0].text;
    }
    // Simple message format
    if (json.message) return json.message;
    if (json.response) return json.response;
    if (json.text) return json.text;
    if (json.output) return json.output;
    // Fallback to raw body
    return body;
  } catch {
    return body;
  }
}
