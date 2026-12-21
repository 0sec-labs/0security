/**
 * `0 config doctor upgrade` — installs the latest release via the canonical
 * install.sh script (the npm package of the release and foxguard, checked
 * against the release's checksums). Delegates to the shared
 * {@link performAutoUpdate} helper so that both manual `upgrade` and automatic
 * policy use the same single installer path.
 *
 * Windows support: install.sh does not target Windows, so we print the npm
 * command instead.
 */

import type { Command } from "commander";
import chalk from "chalk";
import { performAutoUpdate } from "../utils/update-check.js";
import { BUNDLE_UPDATE_HINT, isBundleInstall, isNpmStyleInstall, NPM_UPDATE_COMMAND, NPM_UPDATE_HINT } from "../utils/install-origin.js";

interface UpgradeOptions {
  version?: string;
  installDir?: string;
}

export function registerUpgradeCommand(program: Command): void {
  program
    .command("upgrade")
    .description("Install the latest release with install.sh (the npm package and foxguard, checksum-verified)")
    .option("--version <tag>", "Pin a specific release tag (e.g. v0.10.0)")
    .option("--install-dir <path>", "Override the install directory (default: the folder of this install, else ~/.0/bin)")
    .action(async (opts: UpgradeOptions) => {
      if (process.platform === "win32") {
        console.log("");
        console.log(`  ${chalk.bold("0security config doctor upgrade")} doesn't support Windows yet.`);
        console.log("");
        console.log(`  Update with npm (Node.js 24 or newer):`);
        console.log(`    ${chalk.cyan(NPM_UPDATE_COMMAND)}`);
        console.log("");
        process.exit(1);
      }
      if (isBundleInstall()) {
        console.log("");
        console.log(chalk.yellow(`  ${BUNDLE_UPDATE_HINT}`));
        console.log("");
        process.exit(1);
      }
      if (isNpmStyleInstall()) {
        console.log("");
        console.log(chalk.yellow(`  ${NPM_UPDATE_HINT}`));
      }
      console.log("");
      console.log(`  ${chalk.bold("0security config doctor upgrade")} — running the install script\u2026`);
      if (opts.version) console.log(`    ${chalk.dim(`tag=${opts.version}`)}`);
      if (opts.installDir) console.log(`    ${chalk.dim(`install_dir=${opts.installDir}`)}`);
      const result = await performAutoUpdate({ version: opts.version, installDir: opts.installDir });
      if (result.signal) { process.kill(process.pid, result.signal); return; }
      if (result.success) {
        console.log("");
        console.log(`  ${chalk.green("\u2713")} ${chalk.bold("upgraded.")} run ${chalk.cyan("0security --version")} to confirm.`);
        console.log("");
        process.exit(0);
      }
      console.error(chalk.red(`upgrade failed: ${result.error ?? "unknown error"}`));
      process.exit(result.exitCode ?? 1);
    });
}