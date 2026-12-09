/**
 * Strict binary discovery for the opt-in experimental Roder runtime.
 *
 * 0security does NOT ship a `roder-0sec` binary and never searches `PATH` or
 * repo-local build outputs. External binary mode is enabled exclusively when
 * the operator points `ZERO_RODER_PATH` at an existing executable file.
 */
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

export const RODER_PATH_ENV = "ZERO_RODER_PATH";
export const RODER_WASM_PATH_ENV = "ZERO_RODER_WASM_PATH";

export class RoderBinaryError extends Error {
  override readonly name = "RoderBinaryError";
}

function binaryCandidates(explicitPath: string, platform: NodeJS.Platform): string[] {
  const resolved = resolve(explicitPath);
  if (platform === "win32" && !resolved.toLowerCase().endsWith(".exe")) {
    return [`${resolved}.exe`, resolved];
  }
  return [resolved];
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Return the resolved executable path ONLY when `ZERO_RODER_PATH` is explicitly
 * set and points to an existing executable file. Never searches `PATH` or
 * repository build directories.
 */
export function findRoderBinary(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const explicit = env[RODER_PATH_ENV]?.trim();
  if (!explicit) return undefined;
  for (const candidate of binaryCandidates(explicit, platform)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Validate `ZERO_RODER_PATH` and return the resolved executable path, or throw
 * an actionable error naming both `ZERO_RODER_PATH` and `ZERO_RODER_WASM_PATH`.
 */
export function resolveRoderBinary(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env[RODER_PATH_ENV]?.trim();
  if (!explicit) {
    throw new RoderBinaryError(
      `Experimental Roder runtime requires ${RODER_PATH_ENV} (path to an external roder-0sec executable) ` +
        `or ${RODER_WASM_PATH_ENV} (path to a wasm-bindgen Roder runtime module). ` +
        `0security does not ship a Roder binary or search PATH.`,
    );
  }
  const found = findRoderBinary(env, platform);
  if (found) return found;

  const target = resolve(explicit);
  if (!existsSync(target)) {
    throw new RoderBinaryError(
      `${RODER_PATH_ENV} does not exist: ${target}. ` +
        `Set ${RODER_PATH_ENV} to an executable roder-0sec binary or set ${RODER_WASM_PATH_ENV} to a Roder WASM module.`,
    );
  }
  let isFile = false;
  try {
    isFile = statSync(target).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new RoderBinaryError(
      `${RODER_PATH_ENV} is not a file: ${target}. ` +
        `Set ${RODER_PATH_ENV} to an executable roder-0sec binary or set ${RODER_WASM_PATH_ENV} to a Roder WASM module.`,
    );
  }
  throw new RoderBinaryError(
    `${RODER_PATH_ENV} is not executable: ${target}. ` +
      `Mark it executable (chmod +x) or set ${RODER_WASM_PATH_ENV} to a Roder WASM module.`,
  );
}
