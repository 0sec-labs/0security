/**
 * Connects to the MCP server an `mcp` target names, through the same SDK client the extension host uses (no client capabilities: a
 * server cannot ask for sampling, elicitation or roots). Stdio servers start through the platform shell (shellCommand: /bin/sh, or
 * cmd.exe / ZERO_SHELL on Windows) with the SDK's safe defaults plus the environment given; HTTP servers are reached with redirects refused. URL and header checks happen in the caller, which reads them from the environment.
 * OAuth (see mcp-oauth.ts): a client-credentials token source puts a bearer token on every request; an authorization-code provider
 * lets the SDK run discovery and PKCE, then the connect waits for the user's code and connects again with the new tokens.
 */
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { connectSdk } from "../../plugins/extensions/mcp/adapters/sdk-session.js";
import type { McpToolInfo } from "../../plugins/extensions/mcp/core/tool-hash.js";
import { withBearer, type LoopbackOAuthProvider, type TokenSource } from "./mcp-oauth.js";
import { shellCommand } from "../shell-command.js";
import { ShellStdioTransport } from "./shell-stdio-transport.js";

export type McpTargetLaunch =
  /** `exec`: start this program instead of the platform shell running `command` (the OS sandbox wrapper, which runs the same command inside it). */
  | { kind: "stdio"; command: string; cwd: string; env: Record<string, string>; exec?: { file: string; args: string[] } }
  | { kind: "http"; url: string; headers: Record<string, string>; fetch?: typeof fetch; auth?: McpLaunchAuth };
/** OAuth state shared by every session of one server (tokens are cached across reconnects). */
export type McpLaunchAuth = { kind: "token"; tokens: TokenSource } | { kind: "code"; provider: LoopbackOAuthProvider };
export interface McpTargetSession {
  tools(): Promise<McpToolInfo[]>;
  /** The tool's text result; `isError` when the server marked it as an error. */
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean }>;
  close(): Promise<void>;
}

/** Opens one session. `timeoutMs` bounds the connect and every call. */
export async function connectMcpTarget(launch: McpTargetLaunch, timeoutMs: number): Promise<McpTargetSession> {
  const options = { connectTimeoutMs: Math.min(timeoutMs, 60_000), callTimeoutMs: timeoutMs };
  if (launch.kind === "stdio") {
    const shell = launch.exec ? { ...launch.exec, windowsVerbatimArguments: false } : shellCommand(launch.command);
    // Windows: cmd.exe needs the command verbatim, which the SDK transport (cross-spawn) cannot pass, and close() must end the tree.
    const transport = process.platform === "win32"
      ? new ShellStdioTransport(shell, { cwd: launch.cwd, env: { ...launch.env } })
      : new StdioClientTransport({ command: shell.file, args: shell.args, cwd: launch.cwd, env: { ...launch.env }, stderr: "ignore" });
    const session = await connectSdk(transport, options);
    return { tools: () => session.tools(), call: (tool, args, signal) => session.call(tool, args, signal ? { signal } : undefined), close: async () => { await session.close(); } };
  }
  const fetchImpl = launch.fetch ?? fetch;
  const guarded = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fetchImpl(input, { ...init, redirect: "manual" });
    if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") throw new Error("the MCP server answered with a redirect, which is refused");
    return response;
  }) as typeof fetch;
  const fetchWithToken = launch.auth?.kind === "token" ? withBearer(guarded, launch.auth.tokens) : guarded;
  const provider = launch.auth?.kind === "code" ? launch.auth.provider : undefined;
  const transport = () => new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: { ...launch.headers } }, fetch: fetchWithToken, ...(provider ? { authProvider: provider } : {}) });
  const wrap = (session: Awaited<ReturnType<typeof connectSdk>>): McpTargetSession =>
    ({ tools: () => session.tools(), call: (tool, args, signal) => session.call(tool, args, signal ? { signal } : undefined), close: async () => { await session.close(); } });
  if (!provider) return wrap(await connectSdk(transport(), options));
  return provider.serialize(async () => {
    if (!provider.tokens()) await provider.listen();
    try { return wrap(await connectSdk(transport(), options)); } catch (error) {
      if (!(error instanceof UnauthorizedError) || !provider.awaitingCode) throw error;
    }
    const next = transport();
    await next.finishAuth(await provider.waitForCode());
    return wrap(await connectSdk(next, options));
  });
}
