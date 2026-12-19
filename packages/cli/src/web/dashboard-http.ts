// HTTP helpers shared by the web console server: request guards, JSON/text/file responses.
import { type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { brotliCompress, brotliCompressSync, constants as zlibConstants, gzip, gzipSync } from "node:zlib";
import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import { URL } from "node:url";
import { isIP } from "node:net";
import { z } from "zod";
import { htmlSecurityHeaders } from "./dashboard-csp.js";
import { isCrossSiteSignInReturn, isSamlAcsPost } from "./team-sso-routes.js";

export class WebRequestError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

const WEB_HOST_ALIASES: Record<string, true> = { localhost: true, "127.0.0.1": true, "[::1]": true };

// Socket errors and the PostgreSQL connection failures (SQLSTATE class 08, server shutdown 57P01-57P03, too many
// connections 53300) that mean a database this server needs cannot be reached right now.
const UNAVAILABLE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "57P01", "57P02", "57P03", "53300"]);
const UNAVAILABLE_MESSAGE = /Connection terminated|timeout exceeded when trying to connect|connection error|Connection refused|not currently accepting connections|the database system is (starting up|shutting down)/i;

/**
 * Whether a request failed because a service the server depends on (in practice the shared database) is unreachable.
 * Such a failure is answered 503 with a fixed message: the driver's text can name hosts and databases.
 */
export function isServiceUnavailable(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && (UNAVAILABLE_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code))) return true;
  if (error instanceof Error && !("statusCode" in error) && UNAVAILABLE_MESSAGE.test(error.message)) return true;
  if (error instanceof AggregateError && error.errors.some(inner => isServiceUnavailable(inner, depth + 1))) return true;
  return isServiceUnavailable((error as { cause?: unknown }).cause, depth + 1);
}

export const SERVICE_UNAVAILABLE_MESSAGE = "A service this server depends on (such as its shared database) is unavailable. Try again shortly.";

export function errorStatusCode(error: unknown): number {
  if (error instanceof z.ZodError || error instanceof URIError) return 400;
  if (error && typeof error === "object" && "statusCode" in error &&
      typeof error.statusCode === "number" && Number.isInteger(error.statusCode) &&
      error.statusCode >= 400 && error.statusCode < 600) return error.statusCode;
  return 500;
}

/** Do not issue a local execution capability through a rebinding hostname. */
export function authorizeWebRequest(req: IncomingMessage, origin: string): void {
  const serverUrl = new URL(origin);
  const authority = req.headers.host;
  if (!authority || !/^[A-Za-z0-9.[\]:-]+$/.test(authority)) throw new WebRequestError("Invalid web application host.", 403);
  const requestOrigin = new URL(`http://${authority}`);
  if ((requestOrigin.hostname !== serverUrl.hostname && !WEB_HOST_ALIASES[requestOrigin.hostname]) ||
      requestOrigin.port !== serverUrl.port) throw new WebRequestError("Use the bound loopback host and port.", 403);
  // The SAML identity provider's browser posts the sign-in response from the provider's origin. The response is
  // signed and tied to a one-use request; nothing else about that POST is trusted.
  if (req.headers.origin !== undefined && req.headers.origin !== requestOrigin.origin && !isSamlAcsPost(req.method, req.url)) {
    throw new WebRequestError("Cross-origin web application requests are not allowed.", 403);
  }
  // An OIDC provider returns through a top-level cross-site GET. Its one-use
  // state and browser cookie are checked by TeamAuth before issuing a session.
  if (req.url?.startsWith("/api/") && req.headers["sec-fetch-site"] === "cross-site" && !isCrossSiteSignInReturn(req.method, req.url)) {
    throw new WebRequestError("Cross-site control requests are not allowed.", 403);
  }
  if (!req.url?.startsWith("/") || req.url.startsWith("//")) throw new WebRequestError("Invalid request target.", 400);
}

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export interface JsonOptions {
  /**
   * Idempotent, deterministic GET payloads only: adds a content ETag, answers a
   * matching If-None-Match with 304, and replaces `no-store` with
   * `private, no-cache` so a browser may keep a copy it must revalidate.
   * Leave unset for transcripts and anything that should never touch a disk cache.
   */
  conditional?: boolean;
}

/** Bodies below this are not worth a compression round trip. */
const COMPRESS_MIN_BYTES = 1024;

function acceptedEncoding(header: string | string[] | undefined): "br" | "gzip" | undefined {
  if (typeof header !== "string") return undefined;
  const q = new Map<string, number>();
  for (const part of header.split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (!name) continue;
    const weight = params.map(p => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find(Boolean);
    q.set(name, weight === undefined ? 1 : Number(weight));
  }
  const allowed = (name: string) => (q.get(name) ?? q.get("*") ?? 0) > 0;
  if (allowed("br")) return "br";
  if (allowed("gzip")) return "gzip";
  return undefined;
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (typeof header !== "string") return false;
  const strip = (value: string) => value.trim().replace(/^W\//, "");
  return header.split(",").some(candidate => candidate.trim() === "*" || strip(candidate) === strip(etag));
}

export function json(res: ServerResponse, status: number, body: unknown, options: JsonOptions = {}): void {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const req = res.req as IncomingMessage | undefined;
  const method = req?.method;
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Accept-Encoding",
  };
  if (options.conditional && (method === "GET" || method === "HEAD") && status === 200) {
    const etag = `W/"${createHash("sha1").update(payload).digest("base64url")}"`;
    headers["ETag"] = etag;
    headers["Cache-Control"] = "private, no-cache";
    if (etagMatches(req?.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  const encoding = method === "HEAD" || payload.length < COMPRESS_MIN_BYTES ? undefined : acceptedEncoding(req?.headers["accept-encoding"]);
  if (!encoding) {
    if (res.headersSent) return;
    res.writeHead(status, { ...headers, "Content-Length": payload.length });
    res.end(method === "HEAD" ? undefined : payload);
    return;
  }
  // Async compression runs on the libuv pool so a multi-MB body never blocks the event loop.
  const done = (error: Error | null, compressed?: Buffer) => {
    if (res.destroyed || res.writableEnded || res.headersSent) return;
    if (error || !compressed) { res.writeHead(status, { ...headers, "Content-Length": payload.length }); res.end(payload); return; }
    res.writeHead(status, { ...headers, "Content-Encoding": encoding, "Content-Length": compressed.length });
    res.end(compressed);
  };
  if (encoding === "br") brotliCompress(payload, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: payload.length } }, done);
  else gzip(payload, { level: 6 }, done);
}

export function text(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const COMPRESSIBLE = new Set([".css", ".js", ".json", ".map", ".svg", ".txt", ".html"]);
/** Vite emits content-hashed names such as `chunk-FOHPRMQF.js` or `index-a1b2c3d4.css` under assets/. */
const HASHED_ASSET = /[-.][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;
interface StaticEntry { mtimeMs: number; size: number; etag: string; raw: Buffer; gzip?: Buffer; br?: Buffer }
const staticCache = new Map<string, StaticEntry>();
const STATIC_CACHE_MAX = 256;

function isHashedAsset(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return /\/assets\//.test(normalized) && HASHED_ASSET.test(normalized.slice(normalized.lastIndexOf("/") + 1));
}

function staticEntry(filePath: string): StaticEntry {
  const stat = statSync(filePath);
  const cached = staticCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const raw = readFileSync(filePath);
  const entry: StaticEntry = { mtimeMs: stat.mtimeMs, size: stat.size, raw, etag: createHash("sha1").update(raw).digest("base64url") };
  if (staticCache.size >= STATIC_CACHE_MAX) staticCache.clear();
  staticCache.set(filePath, entry);
  return entry;
}

export function sendFile(res: ServerResponse, filePath: string, controlToken?: string): void {
  const ext = extname(filePath);
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  const req = (res as { req?: IncomingMessage }).req;
  if (ext === ".html") {
    // Per-session token injection and per-page CSP hashes make HTML dynamic: never cached or validated.
    let content: string | Buffer = readFileSync(filePath);
    if (controlToken) content = content.toString().replace("</head>", `<meta name="0-control-token" content="${controlToken}"></head>`);
    res.writeHead(200, { ...htmlSecurityHeaders(content.toString()), "Content-Type": contentType, "Cache-Control": "no-store" });
    res.end(content);
    return;
  }
  const entry = staticEntry(filePath);
  const encoding = COMPRESSIBLE.has(ext) && entry.raw.length >= COMPRESS_MIN_BYTES ? acceptedEncoding(req?.headers["accept-encoding"]) : undefined;
  let body = entry.raw;
  if (encoding === "br") body = entry.br ??= brotliCompressSync(entry.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: entry.raw.length } });
  else if (encoding === "gzip") body = entry.gzip ??= gzipSync(entry.raw, { level: 9 });
  const etag = `"${entry.etag}${encoding ? `-${encoding}` : ""}"`;
  const headers: Record<string, string | number> = {
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "Content-Type": contentType,
    "Cache-Control": isHashedAsset(filePath) ? "public, max-age=31536000, immutable" : "public, max-age=300",
    ETag: etag,
    Vary: "Accept-Encoding",
  };
  if (req && etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  if (encoding) headers["Content-Encoding"] = encoding;
  headers["Content-Length"] = body.length;
  res.writeHead(200, headers);
  res.end(req?.method === "HEAD" ? undefined : body);
}

export function readJson(req: IncomingMessage, maxBytes = 1_000_000): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const chunks: Buffer[] = [];
  let bytes = 0;
  let settled = false;
  const onData = (chunk: Buffer | string) => {
    if (settled) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maxBytes) {
      settled = true;
      req.removeListener("data", onData);
      req.resume();
      reject(new WebRequestError("Request body too large.", 413));
      return;
    }
    chunks.push(data);
  };
  req.on("data", onData);
  req.on("end", () => {
    if (settled) return;
    settled = true;
    try {
      const data = Buffer.concat(chunks, bytes).toString("utf8");
      resolve(data ? JSON.parse(data) : {});
    } catch { reject(new WebRequestError("Request body is not valid JSON.", 400)); }
  });
  req.on("error", error => {
    if (!settled) { settled = true; reject(error); }
  });
  return promise;
}

/** Read a small application/x-www-form-urlencoded body (the SAML sign-in post). Repeated or oversized fields are refused. */
export async function readForm(req: IncomingMessage, maxBytes = 800_000, maxFields = 8): Promise<Record<string, string>> {
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? ""))) throw new WebRequestError("Expected a form post.", 415);
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += data.length;
    if (bytes > maxBytes) { req.resume(); throw new WebRequestError("Request body too large.", 413); }
    chunks.push(data);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  // Count fields before parsing, so a body of many tiny fields is refused without building a large map.
  if (raw.split("&", maxFields + 1).length > maxFields) throw new WebRequestError("Too many form fields.", 400);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of new URLSearchParams(raw)) {
    if (Object.hasOwn(out, key)) throw new WebRequestError("Repeated form field.", 400);
    if (key.length <= 64) out[key] = value; // only short, named fields are kept
  }
  return out;
}

/** Read a JSON request body that must be an object; null, arrays and scalars are client errors. */
export async function readJsonObject<T extends object>(req: IncomingMessage, maxBytes?: number): Promise<Partial<T>> {
  const body = await readJson(req, maxBytes);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new WebRequestError("Request body must be a JSON object.", 400);
  return body as Partial<T>;
}

export function requireControlToken(req: IncomingMessage, res: ServerResponse, controlToken: string, engineBearer?: string): boolean {
  const provided = req.headers["x-0-control-token"];
  const matches = (a: unknown, b: string) => typeof a === "string" && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const bearer = typeof req.headers.authorization === "string" && req.headers.authorization.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined;
  if (!matches(provided, controlToken) && !matches(bearer, controlToken) && !(engineBearer && matches(bearer, engineBearer))) {
    json(res, 403, { error: "Invalid or missing control token" });
    return false;
  }
  return true;
}


export function isLoopbackDashboardHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "::1") return true;
  return isIP(normalized) === 4 && normalized.startsWith("127.");
}
