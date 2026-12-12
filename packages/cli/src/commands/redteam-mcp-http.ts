/**
 * `0 redteam mcp --transport http`: the same server over MCP Streamable HTTP, for clients that cannot start a process. It listens on
 * 127.0.0.1 only and every request must carry `Authorization: Bearer <token>`, the token read from ZERO_REDTEAM_MCP_TOKEN (no token,
 * no server). Answers are plain JSON (`application/json`), never an event stream; there is no GET stream and no session.
 *
 * Against a web page that targets the port (DNS rebinding, cross-site requests): the Host header must name this loopback address, an
 * Origin header, when sent, must be a loopback origin, and the body must be JSON. The token is compared in constant time.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MCP_LIMITS, type RedteamMcpServer } from "./redteam-mcp-server.js";

export const MCP_TOKEN_ENV = "ZERO_REDTEAM_MCP_TOKEN";
export const MCP_HTTP_PATH = "/mcp";
export const MCP_HTTP_HOST = "127.0.0.1";
export const DEFAULT_MCP_PORT = 3100;
export const MIN_TOKEN_LENGTH = 16;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/** Problems with the token, or undefined when it can be used. */
export function tokenProblem(token: string | undefined): string | undefined {
  if (!token?.trim()) return `${MCP_TOKEN_ENV} is not set. The HTTP transport needs a bearer token: set ${MCP_TOKEN_ENV} to a random value of at least ${MIN_TOKEN_LENGTH} characters (for example \`openssl rand -hex 24\`) and give the same value to the client.`;
  if (token.trim().length < MIN_TOKEN_LENGTH) return `${MCP_TOKEN_ENV} must be at least ${MIN_TOKEN_LENGTH} characters long.`;
  return undefined;
}

const hostName = (value: string): string => (value.startsWith("[") ? value.slice(0, value.indexOf("]") + 1) : value.replace(/:\d+$/, "")).toLowerCase();

function loopbackOrigin(origin: string): boolean {
  try { const url = new URL(origin); return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname.toLowerCase()); } catch { return false; }
}

export interface HttpServeOptions { port: number; token: string; /** Test seam: the address to bind (always loopback in the CLI). */ host?: string }

/** Starts listening; resolves with the URL once bound. `close` stops the listener and the server's jobs. */
export async function serveRedteamMcpHttp(server: RedteamMcpServer, options: HttpServeOptions): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const problem = tokenProblem(options.token);
  if (problem) throw new Error(problem);
  const expected = digest(`Bearer ${options.token.trim()}`);
  const http: Server = createServer((request, response) => { void answer(server, request, response, expected); });
  // A `run` may wait up to waitSeconds for its job; leave room for that before Node times the request out.
  http.requestTimeout = (MCP_LIMITS.waitSeconds + 60) * 1000;
  http.headersTimeout = 30_000;
  await new Promise<void>((done, fail) => { http.once("error", fail); http.listen(options.port, options.host ?? MCP_HTTP_HOST, () => { http.off("error", fail); done(); }); });
  const port = (http.address() as AddressInfo).port;
  return {
    url: `http://${MCP_HTTP_HOST}:${port}${MCP_HTTP_PATH}`, port,
    close: () => new Promise<void>(done => { server.stop(); http.closeAllConnections?.(); http.close(() => done()); }),
  };
}

function send(response: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  const text = body === undefined ? "" : JSON.stringify(body);
  response.writeHead(status, { ...(body === undefined ? {} : { "content-type": "application/json" }), "cache-control": "no-store", ...headers });
  response.end(text);
}
const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", id: null, error: { code, message } });

async function answer(server: RedteamMcpServer, request: IncomingMessage, response: ServerResponse, expected: Buffer): Promise<void> {
  const path = (request.url ?? "").split("?")[0];
  if (path !== MCP_HTTP_PATH) { send(response, 404, rpcError(-32600, `Not found: the endpoint is ${MCP_HTTP_PATH}`)); request.resume(); return; }
  const host = request.headers.host;
  if (!host || !LOOPBACK_HOSTS.has(hostName(host))) { send(response, 403, rpcError(-32600, "Forbidden host")); request.resume(); return; }
  const origin = request.headers.origin;
  if (origin !== undefined && !loopbackOrigin(origin)) { send(response, 403, rpcError(-32600, "Forbidden origin")); request.resume(); return; }
  const given = request.headers.authorization ?? "";
  if (!timingSafeEqual(digest(given), expected)) { send(response, 401, rpcError(-32600, "Unauthorized"), { "www-authenticate": "Bearer" }); request.resume(); return; }
  if (request.method !== "POST") { send(response, 405, rpcError(-32600, "Method not allowed: send JSON-RPC with POST"), { allow: "POST" }); request.resume(); return; }
  if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) { send(response, 415, rpcError(-32600, "Content-Type must be application/json")); request.resume(); return; }

  const chunks: Buffer[] = []; let size = 0; let tooLarge = false;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MCP_LIMITS.lineBytes) { tooLarge = true; break; }
    chunks.push(chunk);
  }
  if (tooLarge) { send(response, 413, rpcError(-32600, `Message larger than ${MCP_LIMITS.lineBytes} bytes`), { connection: "close" }); request.destroy(); return; }
  let message: unknown;
  try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { send(response, 400, rpcError(-32700, "Parse error")); return; }

  const handle = async (one: unknown) => {
    try { return await server.handle(one); }
    catch (error) { const id = typeof one === "object" && one !== null && "id" in one ? (one as { id: unknown }).id : null; return { jsonrpc: "2.0" as const, id: id as null, error: { code: -32603, message: String(error instanceof Error ? error.message : error).slice(0, MCP_LIMITS.error) } }; }
  };
  if (Array.isArray(message)) {
    if (!message.length || message.length > 50) { send(response, 400, rpcError(-32600, "Invalid request")); return; }
    const replies = (await Promise.all(message.map(handle))).filter(reply => reply !== undefined);
    if (replies.length) send(response, 200, replies); else send(response, 202);
    return;
  }
  const reply = await handle(message);
  if (reply) send(response, 200, reply); else send(response, 202);
}
