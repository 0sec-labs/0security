/**
 * A fetch that connects to the address the endpoint check validated, not to whatever the name resolves to a moment
 * later. The name is resolved once per request, every answer is checked, and the socket is opened to that literal
 * address; Host and the TLS server name stay those of the URL. Redirects are refused.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { resolveRemoteEndpoint, type Resolver } from "./endpoint.js";

export interface PinnedTarget {
  readonly url: URL;
  readonly address: string;
  readonly family: 4 | 6;
  readonly headers: Record<string, string>;
  readonly method: string;
  readonly body: Uint8Array | string | undefined;
  readonly signal: AbortSignal | undefined;
}
export type PinnedSend = (target: PinnedTarget) => Promise<IncomingMessage>;

const nodeSend: PinnedSend = target => new Promise((resolve, reject) => {
  const { url } = target;
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const out = send({
    protocol: url.protocol, hostname: target.address, family: target.family, port: url.port || undefined,
    path: url.pathname + url.search, method: target.method, agent: false,
    servername: url.protocol === "https:" ? url.hostname.replace(/^\[|\]$/g, "") : undefined,
    headers: { ...target.headers, host: url.host },
    ...(target.signal ? { signal: target.signal } : {}),
  }, resolve);
  out.once("error", reject);
  out.once("upgrade", (_r, socket) => { socket.destroy(); reject(new Error("HTTP protocol upgrades are not supported")); });
  out.end(target.body);
});

export function pinnedFetch(resolve: Resolver, send: PinnedSend = nodeSend): typeof fetch {
  return async (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const checked = await resolveRemoteEndpoint(raw, resolve);
    if (!checked.address) return fetch(input, init); // literal loopback http (local server): nothing to rebind
    if (init?.redirect !== undefined && init.redirect !== "error") throw new Error("MCP HTTP redirects are refused");
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new Error("unsupported MCP HTTP request body");
    const headers: Record<string, string> = {};
    new Headers(input instanceof Request ? input.headers : undefined).forEach((v, k) => { headers[k] = v; });
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    delete headers.host;
    const res = await send({
      url: checked.url, address: checked.address.address, family: checked.address.family, headers,
      method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
      body: body ?? undefined, signal: init?.signal ?? undefined,
    });
    const status = res.statusCode ?? 502;
    if (status >= 300 && status < 400) { res.destroy(); throw new Error("MCP HTTP redirect refused"); }
    const responseHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) for (const x of Array.isArray(v) ? v : [v]) responseHeaders.append(k, x);
    const nullBody = status === 204 || status === 205 || status === 304;
    return new Response(nullBody ? null : (Readable.toWeb(res) as unknown as ReadableStream), { status, statusText: res.statusMessage ?? "", headers: responseHeaders });
  };
}
