import { accessSync, constants, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";

/** The command that updates an npm install of the `0security` wrapper package. */
export const NPM_UPDATE_COMMAND = "npm install -g 0security@latest";
export const NPM_UPDATE_HINT = `This 0 was installed with npm. Update it with \`${NPM_UPDATE_COMMAND}\` (or run \`npx 0security@latest\`).`;

interface Origin { argv1?: string; execPath?: string; env?: NodeJS.ProcessEnv }

/**
 * The folder of an install made by install.sh. Its `0security` wrapper runs the npm package on Node.js and sets
 * ZERO_INSTALL_METHOD=script (or =action inside the GitHub Action) and ZERO_INSTALL_DIR; such an install updates by
 * running install.sh again into that folder.
 */
export function scriptInstallDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env["ZERO_INSTALL_DIR"];
  return (env["ZERO_INSTALL_METHOD"] === "script" || env["ZERO_INSTALL_METHOD"] === "action") && dir ? dir : undefined;
}

/**
 * True for an install made by scripts/airgap/install-bundle.sh. Its wrapper sets ZERO_INSTALL_METHOD=bundle: it has
 * no network, so it never updates itself or runs install.sh; a newer bundle is built on a connected machine.
 */
export function isBundleInstall(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["ZERO_INSTALL_METHOD"] === "bundle";
}

/** What to do instead of a self-update on an offline bundle install. */
export const BUNDLE_UPDATE_HINT = "This 0 was installed from an offline bundle. To update it, build a newer bundle on a connected machine (scripts/airgap/build-bundle.sh), carry it in and run its install-bundle.sh.";

/** A standalone binary (releases up to v0.49.0) is installed as `0security`, with `0` as an alias (or, in older installs, the only name). */
const BINARY_NAME = /^(0security|0)(\.exe)?$/;

/** The real file behind the running binary, so an update replaces it and not a symlink that points to it. */
function realBinaryPath(execPath: string): string {
  try { return realpathSync(execPath); } catch { return execPath; }
}

/** True for an install that lives under node_modules (npm, pnpm, yarn or npx), but not one made by install.sh. Needs no network. */
export function isNpmStyleInstall(origin: Origin = { argv1: process.argv[1], execPath: process.execPath }): boolean {
  const env = origin.env ?? process.env;
  if (scriptInstallDir(env) || isBundleInstall(env)) return false;
  return [origin.argv1, origin.execPath].some(p => typeof p === "string" && /[\\/]node_modules[\\/]/.test(p));
}

/**
 * Where an update should land: the folder install.sh installed into, or the folder of the running standalone binary,
 * so the `0` on the user's PATH is the one that changes. Undefined (installer default, ~/.0/bin) for source, npm, node,
 * bun or a read-only folder.
 */
export function defaultInstallDir(
  origin: Origin = { argv1: process.argv[1], execPath: process.execPath },
  writable: (dir: string) => boolean = dir => { try { accessSync(dir, constants.W_OK); return true; } catch { return false; } },
): string | undefined {
  if (isBundleInstall(origin.env ?? process.env)) return undefined;
  const scripted = scriptInstallDir(origin.env ?? process.env);
  if (scripted) return writable(scripted) ? scripted : undefined;
  if (!origin.execPath || isNpmStyleInstall(origin)) return undefined;
  const exec = realBinaryPath(origin.execPath);
  if (!BINARY_NAME.test(basename(exec))) return undefined;
  const dir = dirname(exec);
  return writable(dir) ? dir : undefined;
}

export type InstallKind = "binary" | "bundle" | "docker" | "npm" | "source";

export interface InstallInfo {
  /** "binary" is an install the install script manages: its Node.js wrapper, or a standalone binary from v0.49.0 or older. */
  kind: InstallKind;
  /** An install-script install whose folder this process may replace: the only kind the console can update by itself. */
  managed: boolean;
  /** Folder of the install (managed binary installs only). */
  dir?: string;
  /** What to tell the user when the console cannot update this install itself. */
  instruction?: string;
}

interface InstallProbe extends Origin {
  /** Test seams; the defaults look at the real process and filesystem. */
  inContainer?: () => boolean;
  platform?: NodeJS.Platform;
  writable?: (dir: string) => boolean;
}

export const DOCKER_UPDATE_COMMAND = "docker pull ghcr.io/0sec-labs/0security:latest";
export const SOURCE_UPDATE_COMMAND = "git pull";
export const BINARY_UPDATE_COMMAND = "0security config doctor upgrade";

function runningInContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env["ZERO_IN_DOCKER"] === "1") return true;
  try { accessSync("/.dockerenv", constants.F_OK); return true; } catch { /* not Docker */ }
  try { accessSync("/run/.containerenv", constants.F_OK); return true; } catch { return false; }
}

/**
 * What kind of install is this process? Only an install-script install (or an older standalone `0security` or `0`
 * binary) in a writable folder is managed: Docker images are replaced, never patched; npm installs update through npm;
 * source checkouts update with git; an offline bundle install is replaced by a newer bundle. The bundle wrapper's marker
 * wins over the container check, because a bundle can be installed inside a container.
 */
export function detectInstallKind(probe: InstallProbe = {}): InstallInfo {
  const origin: Origin = { argv1: probe.argv1 ?? process.argv[1], execPath: probe.execPath ?? process.execPath, env: probe.env ?? process.env };
  if (isBundleInstall(origin.env)) return { kind: "bundle", managed: false, instruction: BUNDLE_UPDATE_HINT };
  if ((probe.inContainer ?? runningInContainer)()) return { kind: "docker", managed: false, instruction: DOCKER_UPDATE_COMMAND };
  const scripted = scriptInstallDir(origin.env);
  if (scripted) {
    if ((probe.platform ?? process.platform) === "win32") return { kind: "npm", managed: false, instruction: NPM_UPDATE_COMMAND };
    const dir = defaultInstallDir(origin, probe.writable);
    return dir ? { kind: "binary", managed: true, dir } : { kind: "binary", managed: false, instruction: BINARY_UPDATE_COMMAND };
  }
  if (isNpmStyleInstall(origin)) return { kind: "npm", managed: false, instruction: NPM_UPDATE_COMMAND };
  if (!origin.execPath || !BINARY_NAME.test(basename(realBinaryPath(origin.execPath)))) return { kind: "source", managed: false, instruction: SOURCE_UPDATE_COMMAND };
  // A standalone Windows binary (v0.49.0 or older): releases no longer ship one, so it moves to npm.
  if ((probe.platform ?? process.platform) === "win32") return { kind: "binary", managed: false, instruction: `Install Node.js 24 and run \`npm install -g https://github.com/0sec-labs/0security/releases/latest/download/0security.tgz\`; releases after v0.49.0 ship no Windows binary.` };
  const dir = defaultInstallDir(origin, probe.writable);
  if (!dir) return { kind: "binary", managed: false, instruction: BINARY_UPDATE_COMMAND };
  return { kind: "binary", managed: true, dir };
}
