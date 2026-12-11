/** Registers `0 redteam serve`. It opens the Red team page of the web console; the launcher is loaded only when the command runs. */
import { Option, type Command } from "commander";
import type { ServeOptions } from "./redteam-console.js";

export function registerRedteamServeCommand(redteam: Command): void {
  redteam.command("serve")
    .description("Open saved red-team runs in the web console (Red team page): history, trends, compare, eval matrix, export. Reuses a running console or starts one in this folder")
    .option("--config <file>", "Show the runs next to this config file (.redteam/runs/); it must be inside the console's project folder")
    .option("--dir <runsDir>", "A .redteam/runs folder to show (the same as --config with the redteam.yaml beside it)")
    .addOption(new Option("--open", "Open the page in your default browser (the default)").hideHelp())
    .option("--no-open", "Print the console address without opening a browser")
    .action(async (options: ServeOptions) => {
      const { runServe } = await import("./redteam-console.js");
      await runServe(options);
    });
}
