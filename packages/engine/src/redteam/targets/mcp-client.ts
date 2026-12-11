/**
 * Connects to the MCP server an `mcp` target names, through the same SDK client the extension host uses (no client capabilities: a
 * server cannot ask for sampling, elicitation or roots). Stdio servers start through the platform shell (shellCommand: /bin/sh, or
 * cmd.exe / ZERO_SHELL on Windows) with the SDK's safe defaults plus the environment given; HTTP servers are reached with redirects refused. URL and header checks happen in the caller, which reads them from the environment.
 */
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { connectSdk } from "../../plugins/extensions/mcp/adapters/sdk-session.js";
import type { McpToolInfo } from "../../plugins/extensions/mcp/core/tool-hash.js";
import { shellCommand } from "../shell-command.js";
import { ShellStdioTransport } from "./shell-stdio-transport.js";

export type McpTargetLaunch =
  | { kind: "stdio"; command: string; cwd: string; env: Record<string, string> }
  | { kind: "http"; url: string; headers: Record<string, string>; fetch?: typeof fetch };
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
    const shell = shellCommand(launch.command);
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
  const transport = new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: { ...launch.headers } }, fetch: guarded });
  const session = await connectSdk(transport, options);
  return { tools: () => session.tools(), call: (tool, args, signal) => session.call(tool, args, signal ? { signal } : undefined), close: async () => { await session.close(); } };
}
