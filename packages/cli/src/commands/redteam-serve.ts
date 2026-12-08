/** Registers `0 redteam serve`. The server, store and page are loaded only when the command runs. */
import type { Command } from "commander";
import type { ServeOptions } from "./redteam-serve-server.js";

export function registerRedteamServeCommand(redteam: Command): void {
  redteam.command("serve")
    .description("Browse saved red-team runs in a local-only page (127.0.0.1): history, trends, compare, eval matrix, export; read-only, no telemetry, no outbound calls")
    .option("--config <file>", "Find the runs next to this config file (.redteam/runs/)")
    .option("--dir <runsDir>", "The runs directory itself")
    .option("--port <n>", "Port on 127.0.0.1 (default: any free port)", (value: string) => Number(value))
    .option("--open", "Open the page in your default browser")
    .action(async (options: ServeOptions) => {
      const { runServe } = await import("./redteam-serve-server.js");
      process.exitCode = await runServe(options);
    });
}
