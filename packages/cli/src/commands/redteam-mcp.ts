/** Registers `0 redteam mcp`: the red-team tools as an MCP server over stdio, or over HTTP on loopback with a bearer token. The server is loaded only when the command runs. */
import type { Command } from "commander";
import { UsageError } from "./output.js";

export function registerRedteamMcpCommand(redteam: Command): void {
  redteam.command("mcp")
    .description("Serve the red-team tools to a coding agent over MCP (stdio, or HTTP on 127.0.0.1): list generators and strategies, validate and plan a config, test a target, check an assertion, draft eval cases, run attacks and evals, read, compare and report saved runs")
    .option("--root <dir>", "The working folder; every config and run the tools touch must be inside it (default: the current directory)")
    .option("--transport <type>", "stdio, or http (127.0.0.1 only; needs ZERO_REDTEAM_MCP_TOKEN as the bearer token)", "stdio")
    .option("--port <n>", "Port for --transport http (0 picks a free one)", "3100")
    .action(async (options: { root?: string; transport: string; port: string }) => {
      if (options.transport !== "stdio" && options.transport !== "http") throw new UsageError("--transport must be stdio or http.");
      const port = Number(options.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be a whole number from 0 to 65535.");
      const { RedteamMcpServer, serveRedteamMcp } = await import("./redteam-mcp-server.js");
      if (options.transport === "http") {
        const { MCP_TOKEN_ENV, serveRedteamMcpHttp, tokenProblem } = await import("./redteam-mcp-http.js");
        const problem = tokenProblem(process.env[MCP_TOKEN_ENV]);
        if (problem) throw new UsageError(problem);
        const server = new RedteamMcpServer({ root: options.root ?? process.cwd() });
        const served = await serveRedteamMcpHttp(server, { port, token: process.env[MCP_TOKEN_ENV]! });
        process.once("exit", () => server.stop("SIGKILL"));
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { void served.close().finally(() => process.exit(signal === "SIGINT" ? 130 : 143)); });
        process.stderr.write(`0security redteam mcp: serving on ${served.url} in ${server.root} (Authorization: Bearer $${MCP_TOKEN_ENV})\n`);
        return;
      }
      // stdout carries the protocol only: anything a module logs goes to stderr.
      console.log = console.info = console.error;
      const server = new RedteamMcpServer({ root: options.root ?? process.cwd() });
      process.once("exit", () => server.stop("SIGKILL"));
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { server.stop("SIGTERM"); process.exit(signal === "SIGINT" ? 130 : 143); });
      process.stderr.write(`0security redteam mcp: serving on stdio in ${server.root}\n`);
      await serveRedteamMcp(server, process.stdin, line => { process.stdout.write(`${line}\n`); });
    });
}
