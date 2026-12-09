/**
 * `redteam serve` and `redteam setup` open the Red team pages of the web console. They start no server of their own: a running
 * console is reused (the same discovery as `0security web`), otherwise the console starts here, in the foreground, with this
 * folder as its project folder. A config or output path is handed to the page relative to the console's project folder; the
 * console refuses paths outside it.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Command } from "commander";
import { UsageError } from "./output.js";

export interface ServeOptions { config?: string; dir?: string; open?: boolean }
export interface SetupOptions { output: string; open?: boolean }

const DEFAULT_CONFIG = "redteam.yaml";

/** The config whose `.redteam/runs` the page shows: `--config`, or the config next to a `--dir` that names a `.redteam/runs` folder. */
export function configFor(options: Pick<ServeOptions, "config" | "dir">): string {
  if (options.dir && options.config) throw new UsageError("Use --config or --dir, not both.");
  if (!options.dir) return resolve(options.config ?? DEFAULT_CONFIG);
  const dir = resolve(options.dir);
  if (basename(dir) !== "runs" || basename(dirname(dir)) !== ".redteam") throw new UsageError("--dir must name a .redteam/runs folder; the console reads runs next to a config. Use --config <file> for anything else.");
  return join(dirname(dirname(dir)), DEFAULT_CONFIG);
}

/** Real path of a file whose folders may not exist yet: the nearest existing folder is resolved. */
function realish(path: string): string {
  let existing = dirname(path); const rest = [basename(path)];
  while (!existsSync(existing) && dirname(existing) !== existing) { rest.unshift(basename(existing)); existing = dirname(existing); }
  return join(realpathSync(existing), ...rest);
}

/** The project folder of the console that will answer: a running local console's, else this folder (where it starts). */
async function consoleFolder(): Promise<string> {
  try {
    const { discoverLocalEngine } = await import("../local-engine.js");
    const running = discoverLocalEngine();
    if (running) return running.workspace;
  } catch { /* no readable descriptor: the console starts here */ }
  return realpathSync(process.cwd());
}

/** The console page for a file: `page`, plus `?<param>=<path relative to the project folder>` unless it is the default file. */
export function pageFor(page: string, param: "config" | "output", file: string, folder: string, warn: (line: string) => void): string {
  const rel = relative(folder, realish(file));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    warn(`The console's project folder is ${folder}, and ${file} is outside it, so the page uses ${join(folder, DEFAULT_CONFIG)}. Stop that console and run this command from the folder you want.\n`);
    return page;
  }
  if (rel === DEFAULT_CONFIG) return page;
  return `${page}?${param}=${encodeURIComponent(rel.split(sep).join("/"))}`;
}

/** Opens (or prints) a console page, starting the console when none is running. Returns when the console it started stops. */
export async function openConsolePage(page: string, open: boolean | undefined): Promise<void> {
  const [{ registerDashboardCommand }, { savedConnectionEnvPatch }] = await Promise.all([import("./dashboard.js"), import("../connection-env.js")]);
  Object.assign(process.env, savedConnectionEnvPatch(process.env));
  const program = new Command();
  registerDashboardCommand(program);
  await program.parseAsync(["web", "--open-path", page, ...(open === false ? ["--no-open"] : [])], { from: "user" });
}

export async function runServe(options: ServeOptions): Promise<void> {
  const config = configFor(options);
  await openConsolePage(pageFor("/redteam", "config", config, await consoleFolder(), line => process.stderr.write(line)), options.open);
}

export async function runSetup(options: SetupOptions): Promise<void> {
  await openConsolePage(pageFor("/redteam/setup", "output", resolve(options.output), await consoleFolder(), line => process.stderr.write(line)), options.open);
}
