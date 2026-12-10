/** Registers `0 redteam mcp`: the red-team tools as an MCP server over stdio. The server is loaded only when the command runs. */
import type { Command } from "commander";

export function registerRedteamMcpCommand(redteam: Command): void {
  redteam.command("mcp")
    .description("Serve the red-team tools to a coding agent over MCP (stdio): list generators and strategies, validate and plan a config, run it, read, compare and report saved runs")
    .option("--root <dir>", "The working folder; every config and run the tools touch must be inside it (default: the current directory)")
    .action(async (options: { root?: string }) => {
      const { RedteamMcpServer, serveRedteamMcp } = await import("./redteam-mcp-server.js");
      // stdout carries the protocol only: anything a module logs goes to stderr.
      console.log = console.info = console.error;
      const server = new RedteamMcpServer({ root: options.root ?? process.cwd() });
      process.once("exit", () => server.stop("SIGKILL"));
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { server.stop("SIGTERM"); process.exit(signal === "SIGINT" ? 130 : 143); });
      process.stderr.write(`0security redteam mcp: serving on stdio in ${server.root}\n`);
      await serveRedteamMcp(server, process.stdin, line => { process.stdout.write(`${line}\n`); });
    });
}
