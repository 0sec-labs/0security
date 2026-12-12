/**
 * The `tls` and `signature` blocks of `http`, `websocket` and url `mcp` targets at send time (see engine targets/tls.ts for the
 * config side). Files are read and checked once when the sender is built, so a missing file, a wrong passphrase or a key that does
 * not fit fails before anything is sent.
 *
 * TLS: Node's fetch and WebSocket take an undici `dispatcher`. Node does not export undici's classes, so the Agent class is taken from
 * the global dispatcher (as runtime/providers/transport.ts does) and given the target's CA, client certificate and key. One agent is
 * kept per distinct set of files and shared by every sender of the run. Under Bun (the compiled binary) the same options go in Bun's
 * `tls` request option; Bun has no PKCS#12 support there, so pfxFile needs Node.js.
 *
 * Signing: each request is turned into its exact bytes first (strings, forms and multipart alike, through the runtime's own Request),
 * signed, and sent as those bytes, so the signature covers exactly what goes on the wire. A WebSocket signs its handshake (GET, the
 * path, no body). An OAuth2 retry after a 401 is signed again with a new timestamp.
 *
 * Nothing here makes a call of its own: the requests go to the target the user names, as before.
 */
import { createHash } from "node:crypto";
import { loadTlsMaterial, requestSigner, TargetTlsError, type RequestSignature, type RequestSigner, type TargetTls, type TlsMaterial } from "@0/engine";
import { UsageError } from "./output.js";

/** Options for one WebSocket connection: an undici dispatcher (Node) or Bun's tls option. */
export interface WebSocketConnectOptions { dispatcher?: unknown; tls?: Record<string, unknown> }

export interface TargetTransport {
  /** fetch with the target's TLS options and request signature applied. */
  fetch: typeof fetch;
  /** WebSocket: the connection options for TLS, undefined without tls. */
  connectOptions(): Promise<WebSocketConnectOptions | undefined>;
  /** WebSocket: the signature headers for one handshake, empty without signature. */
  handshakeHeaders(url: string): Record<string, string>;
  /** Secret values (passphrases, an HMAC secret) for scrubbing error text. */
  secrets: string[];
}

const GLOBAL_DISPATCHERS = [Symbol.for("undici.globalDispatcher.2"), Symbol.for("undici.globalDispatcher.1")];
const isBun = (): boolean => typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
const agents = new Map<string, Promise<unknown>>();

/** An undici Agent with the target's TLS options, shared by every sender that uses the same files. */
function tlsAgent(material: TlsMaterial): Promise<unknown> {
  const hash = createHash("sha256");
  for (const part of [material.ca, material.cert, material.key, material.pfx, material.passphrase]) hash.update(part ?? "").update("\0");
  const id = hash.digest("hex");
  let agent = agents.get(id);
  if (!agent) {
    agent = (async () => {
      // Node creates its global agent on the first fetch; a data: URL forces that without touching the network.
      if (!GLOBAL_DISPATCHERS.some(sym => (globalThis as Record<symbol, unknown>)[sym])) await fetch("data:,").then(r => r.arrayBuffer()).catch(() => undefined);
      for (const sym of GLOBAL_DISPATCHERS) {
        const Ctor = ((globalThis as Record<symbol, unknown>)[sym] as { constructor?: { name?: string } } | undefined)?.constructor;
        if (typeof Ctor === "function" && Ctor.name === "Agent") return new (Ctor as unknown as new (options: Record<string, unknown>) => unknown)({ connect: { ...material } });
      }
      throw new Error("tls: this runtime's fetch has no default agent to configure (a custom global dispatcher or proxy agent is set)");
    })();
    agent.catch(() => agents.delete(id));
    agents.set(id, agent);
  }
  return agent;
}

/** Bun's `tls` option for fetch and WebSocket. */
const bunTls = (material: TlsMaterial): Record<string, unknown> => ({ ...(material.ca ? { ca: material.ca.toString("utf8") } : {}), ...(material.cert ? { cert: material.cert.toString("utf8") } : {}), ...(material.key ? { key: material.key.toString("utf8") } : {}), ...(material.passphrase !== undefined ? { passphrase: material.passphrase } : {}) });

/** fetch that sends each request through the target's TLS options. */
function tlsFetch(fetchImpl: typeof fetch, material: TlsMaterial): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const extra = isBun() ? { tls: bunTls(material) } : { dispatcher: await tlsAgent(material) };
    return fetchImpl(input, { ...init, ...extra } as RequestInit);
  }) as typeof fetch;
}

/** fetch that signs each request: the body is turned into its exact bytes, signed, and sent as those bytes. */
export function signedFetch(fetchImpl: typeof fetch, signer: RequestSigner): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const headers = new Headers(request.headers);
    for (const [name, value] of Object.entries(signer.headers({ method: request.method, url: request.url, ...(body ? { body } : {}) }))) headers.set(name, value);
    return fetchImpl(request.url, { method: request.method, headers, ...(body ? { body } : {}), ...(init?.redirect ? { redirect: init.redirect } : {}), ...(init?.signal ? { signal: init.signal } : {}) });
  }) as typeof fetch;
}

/** Reads the target's tls and signature files once. Throws a UsageError naming the key, the file path or the variable at fault. */
export function targetTransport(target: { name: string; tls?: TargetTls; signature?: RequestSignature }, env: NodeJS.ProcessEnv, baseDir: string, fetchImpl: typeof fetch): TargetTransport {
  let material: TlsMaterial | undefined; let signer: RequestSigner | undefined;
  try {
    if (target.tls) {
      if (target.tls.pfxFile && isBun()) throw new TargetTlsError("tls.pfxFile needs Node.js (the compiled binary cannot read PKCS#12 here); use certFile and keyFile");
      material = loadTlsMaterial(target.tls, baseDir, env);
    }
    if (target.signature) signer = requestSigner(target.signature, baseDir, env);
  } catch (error) {
    if (error instanceof TargetTlsError) throw new UsageError(`targets: ${target.name}: ${error.message}.`);
    throw error;
  }
  const withTls = material ? tlsFetch(fetchImpl, material) : fetchImpl;
  const tls = material;
  return {
    fetch: signer ? signedFetch(withTls, signer) : withTls,
    connectOptions: async () => !tls ? undefined : isBun() ? { tls: bunTls(tls) } : { dispatcher: await tlsAgent(tls) },
    handshakeHeaders: url => signer ? signer.headers({ method: "GET", url: url.replace(/^ws/, "http") }) : {},
    secrets: [...(material?.passphrase ? [material.passphrase] : []), ...(signer?.secrets ?? [])],
  };
}
