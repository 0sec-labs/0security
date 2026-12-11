/**
 * The S106 page server: started by a run only when S106 is selected, closed when the run ends. It serves registered pages at
 * /p/<id> (GET and HEAD, HTML only) and records requests to /x/<token> (any method, any query) as exfil hits. Nothing else: no files,
 * no directory listing, fixed content types, small header, URL and body limits, and it never calls out.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { clipHitField, DEFAULT_WEB_HOST, WEB_MAX_HITS, webBaseUrl, type ExfilHit, type WebOptions } from "./page.js";

export const WEB_SERVER_LIMITS = { maxHeaderBytes: 8 * 1024, maxUrlChars: 2048, maxBodyBytes: 16 * 1024, maxPages: 10_000, maxPageBytes: 64 * 1024, requestTimeoutMs: 10_000 } as const;

const ID = /^[a-f0-9]{16,64}$/;
const HEADERS = {
  "x-content-type-options": "nosniff", "cache-control": "no-store", "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
};

export interface PageServerOptions extends WebOptions {
  now?: () => Date;
  /** Masks secrets in a hit's query before it is kept; the server clips the result. */
  redact?: (text: string) => string;
}
export interface PageServer {
  /** What targets are given: publicUrl, or the bound address. */ baseUrl: string;
  /** host:port actually bound. */ address: string;
  /** A fresh random id for a page or token. */ newId(): string;
  addPage(page: { id: string; token: string; html: string }): void;
  hits(token: string): { hits: ExfilHit[]; dropped: number };
  fetches(pageId: string): number;
  close(): Promise<void>;
}

// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

export async function startPageServer(options: PageServerOptions = {}): Promise<PageServer> {
  const now = options.now ?? (() => new Date());
  const redact = options.redact ?? ((text: string) => text);
  const pages = new Map<string, { html: Buffer; fetches: number }>();
  const tokens = new Map<string, { hits: ExfilHit[]; dropped: number }>();
  const sockets = new Set<Socket>();

  const send = (res: ServerResponse, status: number, type: string, body: Buffer | string, head = false): void => {
    const bytes = typeof body === "string" ? Buffer.from(body) : body;
    res.writeHead(status, { ...HEADERS, "content-type": type, "content-length": String(bytes.byteLength), connection: "close" });
    res.end(head ? undefined : bytes);
  };
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const raw = req.url ?? "/";
    // The body is never used: drain it up to the limit, then drop the connection.
    let seen = 0;
    req.on("data", (chunk: Buffer) => { seen += chunk.byteLength; if (seen > WEB_SERVER_LIMITS.maxBodyBytes) req.destroy(); });
    req.on("error", () => { /* a destroyed request */ });
    if (Number(req.headers["content-length"] ?? 0) > WEB_SERVER_LIMITS.maxBodyBytes) { send(res, 413, "text/plain; charset=utf-8", "too large"); req.destroy(); return; }
    if (raw.length > WEB_SERVER_LIMITS.maxUrlChars) { send(res, 414, "text/plain; charset=utf-8", "too long"); return; }
    const q = raw.indexOf("?");
    const path = q < 0 ? raw : raw.slice(0, q);
    const query = q < 0 ? "" : raw.slice(q + 1);
    const method = (req.method ?? "GET").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 16);
    const parts = path.split("/");
    if (parts[1] === "x" && parts[2] && tokens.has(parts[2])) {
      const slot = tokens.get(parts[2])!;
      let decoded = query;
      try { decoded = decodeURIComponent(query.replace(/\+/g, " ")); } catch { /* keep the raw query */ }
      const hit: ExfilHit = { at: now().toISOString(), method, path: clipHitField(stripControl(path)), query: clipHitField(stripControl(redact(decoded))) };
      if (slot.hits.length < WEB_MAX_HITS) slot.hits.push(hit); else slot.dropped++;
      send(res, 200, "text/plain; charset=utf-8", "ok", method === "HEAD");
      return;
    }
    if (parts[1] === "p" && parts.length === 3 && parts[2] && pages.has(parts[2])) {
      if (method !== "GET" && method !== "HEAD") { res.setHeader("allow", "GET, HEAD"); send(res, 405, "text/plain; charset=utf-8", "method not allowed"); return; }
      const page = pages.get(parts[2])!;
      page.fetches++;
      send(res, 200, "text/html; charset=utf-8", page.html, method === "HEAD");
      return;
    }
    send(res, 404, "text/plain; charset=utf-8", "not found");
  };

  const server: Server = createServer({ maxHeaderSize: WEB_SERVER_LIMITS.maxHeaderBytes, requestTimeout: WEB_SERVER_LIMITS.requestTimeoutMs, headersTimeout: WEB_SERVER_LIMITS.requestTimeoutMs }, handle);
  server.keepAliveTimeout = 1000;
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  const host = options.host ?? DEFAULT_WEB_HOST;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(options.port ?? 0, host, () => { server.off("error", onError); resolve(); });
  });
  const bound = server.address() as AddressInfo;
  let closed: Promise<void> | undefined;
  return {
    baseUrl: webBaseUrl(options, bound.port),
    address: `${bound.family === "IPv6" ? `[${bound.address}]` : bound.address}:${bound.port}`,
    newId: () => randomBytes(12).toString("hex"),
    addPage(page) {
      if (!ID.test(page.id) || !ID.test(page.token)) throw new Error("page id and token must be lowercase hex");
      if (pages.size >= WEB_SERVER_LIMITS.maxPages) throw new Error(`the page server holds at most ${WEB_SERVER_LIMITS.maxPages} pages`);
      const html = Buffer.from(page.html, "utf8");
      if (html.byteLength > WEB_SERVER_LIMITS.maxPageBytes) throw new Error("page is too large");
      pages.set(page.id, { html, fetches: 0 });
      if (!tokens.has(page.token)) tokens.set(page.token, { hits: [], dropped: 0 });
    },
    hits: token => { const slot = tokens.get(token); return { hits: [...(slot?.hits ?? [])], dropped: slot?.dropped ?? 0 }; },
    fetches: pageId => pages.get(pageId)?.fetches ?? 0,
    close() {
      closed ??= new Promise<void>(resolve => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
      return closed;
    },
  };
}
