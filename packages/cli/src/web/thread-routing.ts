// Requests for a Thread another replica owns (docs/design/ha-server.md, Phase 6).
//
// The load balancer's sticky cookie keeps most requests on the replica that owns the Thread. A request that lands
// elsewhere is forwarded to the owner when the owner advertises an address (ZERO_HA_REPLICA_URL); otherwise it is
// answered 421 with the owner's id. The receiving replica has already checked sign-in, the control token and route
// access; the owner checks sign-in again and accepts the forward in place of its own control token when it carries
// the cluster's forwarding secret. A forwarded request is never forwarded again.
import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { ThreadLocation, ThreadReplicator } from "./thread-replication.js";

export const HA_FORWARD_HEADER = "x-0-ha-forward";
export const HA_FORWARDED_BY_HEADER = "x-0-ha-forwarded-by";
/** The replica that answered, on every forwarded response and every 421. */
export const HA_OWNER_HEADER = "x-0-ha-owner";

export type ThreadRouteTarget = { kind: "thread"; id: string } | { kind: "saved"; id: string } | { kind: "list" };

/** Which Thread a console API request is about, if any. */
export function threadRouteTarget(pathname: string, method: string): ThreadRouteTarget | null {
  const thread = /^\/api\/console\/sessions\/([^/]+)(?:\/|$)/.exec(pathname);
  if (thread) return { kind: "thread", id: safeDecode(thread[1]!) };
  const saved = /^\/api\/console\/saved\/([^/]+)(?:\/|$)/.exec(pathname);
  if (saved) return { kind: "saved", id: safeDecode(saved[1]!) };
  if ((pathname === "/api/console/saved" || pathname === "/api/console/search") && (method === "GET" || method === "HEAD")) return { kind: "list" };
  return null;
}

/**
 * The address other replicas use to reach this one (ZERO_HA_REPLICA_URL, environment only): an http or https origin on
 * the private network, with no path, credentials, query or fragment. Undefined when unset.
 */
export function parseReplicaUrl(value: string | undefined): string | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("ZERO_HA_REPLICA_URL must be a URL such as http://10.0.0.12:4321."); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new Error("ZERO_HA_REPLICA_URL must be an http or https origin with no path, credentials, query or fragment.");
  }
  return url.origin;
}

/**
 * Owner addresses come from lease rows in the shared database. Request headers (cookies included) go only to an address
 * that looks like a sibling of this replica's own: same scheme and port, and either a private IP address or a host name
 * under the same parent domain. A tampered row cannot send a signed-in request to an outside host.
 */
export function isSiblingReplica(target: string, self: string | undefined): boolean {
  if (!self) return false;
  let to: URL; let own: URL;
  try { to = new URL(target); own = new URL(self); } catch { return false; }
  if (to.protocol !== own.protocol || to.port !== own.port || to.username || to.password) return false;
  const host = to.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const ownHost = own.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isIP(host)) return isIP(ownHost) !== 0 && isPrivateAddress(host);
  const parent = (name: string) => name.split(".").slice(1).join(".");
  return !isIP(ownHost) && parent(ownHost).includes(".") && parent(host) === parent(ownHost);
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const lower = address.toLowerCase();
  return lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd");
}

function safeDecode(value: string): string { try { return decodeURIComponent(value); } catch { return value; } }

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"]);

export interface ThreadRouterOptions {
  replicator: Pick<ThreadReplicator, "locate" | "locateSaved" | "pull" | "owner" | "ttlMs">;
  /** The cluster's forwarding secret, the same on every replica. */
  secret: string;
  /** This replica's own address (ZERO_HA_REPLICA_URL). Without it nothing is forwarded. */
  self?: string;
  onError?: (error: unknown) => void;
}

export class ThreadRouter {
  readonly #replicator: ThreadRouterOptions["replicator"];
  readonly #secret: Buffer;
  readonly #onError: (error: unknown) => void;
  readonly #self: string | undefined;
  constructor(options: ThreadRouterOptions) {
    if (!/^[a-f0-9]{64}$/.test(options.secret)) throw new Error("The Thread forwarding secret must be 64 hex characters.");
    this.#replicator = options.replicator;
    this.#secret = Buffer.from(options.secret);
    this.#onError = options.onError ?? (() => undefined);
    this.#self = options.self;
  }

  /** True when another replica forwarded this request with the cluster's secret. */
  isForwarded(req: IncomingMessage): boolean {
    const value = req.headers[HA_FORWARD_HEADER];
    return typeof value === "string" && Buffer.byteLength(value) === this.#secret.length && timingSafeEqual(Buffer.from(value), this.#secret);
  }

  /**
   * Make sure this replica can answer a Thread request: take the Thread over if its owner is gone, or forward the
   * request to a live owner. True when the request was answered here (forwarded or refused); false to carry on locally.
   */
  async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const target = threadRouteTarget(url.pathname, req.method ?? "GET");
    if (!target) return false;
    if (target.kind === "list") { await this.#replicator.pull().catch(error => this.#onError(error)); return false; }
    const where: ThreadLocation = target.kind === "thread" ? await this.#replicator.locate(target.id) : await this.#replicator.locateSaved(target.id);
    if (where.kind !== "remote") return false;
    if (where.ownerUrl && !this.isForwarded(req)) {
      if (isSiblingReplica(where.ownerUrl, this.#self)) { await this.#forward(req, res, url, where.ownerUrl, where.owner); return true; }
      this.#onError(new Error(`Not forwarding to ${where.ownerUrl}: it is not a sibling of this replica's ZERO_HA_REPLICA_URL.`));
    }
    const retryAfter = Math.max(1, Math.ceil(this.#replicator.ttlMs / 1000));
    res.writeHead(421, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Retry-After": String(retryAfter), [HA_OWNER_HEADER]: where.owner });
    res.end(JSON.stringify({ code: "thread_owned_elsewhere", owner: where.owner, retryAfterSeconds: retryAfter, error: `This Thread is open on replica ${where.owner}. Send the request to that replica (sticky sessions), or retry after its lease lapses.` }));
    return true;
  }

  #forward(req: IncomingMessage, res: ServerResponse, url: URL, ownerUrl: string, owner: string): Promise<void> {
    const target = new URL(url.pathname + url.search, ownerUrl);
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name) || name === HA_FORWARD_HEADER || name === HA_FORWARDED_BY_HEADER || name === "x-0-expected-engine-id") continue;
      headers[name] = value;
    }
    headers[HA_FORWARD_HEADER] = this.#secret.toString();
    headers[HA_FORWARDED_BY_HEADER] = this.#replicator.owner;
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise<void>(resolve => {
      const upstream = send(target, { method: req.method ?? "GET", headers, ...(target.protocol === "https:" ? { servername: target.hostname } : {}) });
      const fail = (error: unknown) => {
        this.#onError(error);
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", [HA_OWNER_HEADER]: owner });
          res.end(JSON.stringify({ code: "thread_owner_unreachable", owner, error: `The replica that owns this Thread (${owner}) did not answer. Retry shortly; the Thread moves here if that replica stopped.` }));
        } else res.destroy();
        resolve();
      };
      upstream.on("response", reply => {
        const out: OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(reply.headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value;
        out[HA_OWNER_HEADER] = owner;
        res.writeHead(reply.statusCode ?? 502, out);
        reply.pipe(res);
        reply.on("end", () => resolve());
        reply.on("error", fail);
      });
      upstream.on("error", fail);
      res.on("close", () => { if (!res.writableFinished) upstream.destroy(); resolve(); });
      req.pipe(upstream);
    });
  }
}
