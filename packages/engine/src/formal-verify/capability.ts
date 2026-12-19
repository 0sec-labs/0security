/**
 * Runtime detection for formal solvers. Never throws; missing binaries are
 * reported as unavailable so the CLI can print a clear diagnostic.
 */
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { exec } from "../verifier/process.js";
import type { FormalBackendId } from "../shared/formal-verify.js";
import type { SolverProbe } from "./port.js";

const DEFAULT_TIMEOUT_MS = 8_000;

function which(bin: string): string | undefined {
  if (isAbsolute(bin)) {
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch {
      return undefined;
    }
  }
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* continue */
    }
  }
  return undefined;
}

async function versionOf(bin: string, args: string[]): Promise<string | undefined> {
  const path = which(bin);
  if (!path) return undefined;
  const result = await exec(path, args, { timeoutMs: DEFAULT_TIMEOUT_MS });
  if (result.spawnError || result.timedOut) return undefined;
  const line = result.output.trim().split(/\r?\n/).find((l) => l.trim().length > 0);
  return line?.slice(0, 200);
}

/** Resolve an executable for a backend (honours ZERO_*_PATH overrides). */
export function resolveSolverBinary(id: FormalBackendId): string | undefined {
  const envKey =
    id === "z3"
      ? "ZERO_Z3_PATH"
      : id === "quint"
        ? "ZERO_QUINT_PATH"
        : id === "apalache"
          ? "ZERO_APALACHE_PATH"
          : "ZERO_TLC_PATH";
  const override = process.env[envKey];
  if (override) return which(override) ?? override;
  if (id === "z3") return which("z3");
  if (id === "quint") return which("quint");
  if (id === "apalache") return which("apalache-mc");
  // TLC is typically java -jar tla2tools.jar; accept a `tlc` wrapper or ZERO_TLC_JAR.
  const jar = process.env.ZERO_TLC_JAR;
  if (jar) return jar;
  return which("tlc");
}

export async function probeSolver(id: FormalBackendId): Promise<SolverProbe> {
  if (id === "z3") {
    const path = resolveSolverBinary("z3");
    if (!path) return { id, available: false, detail: "z3 not found on PATH (set ZERO_Z3_PATH)" };
    const version = await versionOf(path, ["--version"]);
    return version
      ? { id, available: true, version, detail: path }
      : { id, available: false, detail: `z3 at ${path} did not respond to --version` };
  }
  if (id === "quint") {
    const path = resolveSolverBinary("quint");
    if (!path) return { id, available: false, detail: "quint not found on PATH (set ZERO_QUINT_PATH)" };
    const version = await versionOf(path, ["--version"]);
    return version
      ? { id, available: true, version, detail: path }
      : { id, available: false, detail: `quint at ${path} did not respond to --version` };
  }
  if (id === "apalache") {
    const path = resolveSolverBinary("apalache");
    if (!path) return { id, available: false, detail: "apalache-mc not found on PATH (set ZERO_APALACHE_PATH)" };
    const version = await versionOf(path, ["version"]);
    return version
      ? { id, available: true, version, detail: path }
      : { id, available: false, detail: `apalache-mc at ${path} did not respond` };
  }
  // tlc
  const path = resolveSolverBinary("tlc");
  if (!path) return { id, available: false, detail: "tlc / tla2tools.jar not found (set ZERO_TLC_PATH or ZERO_TLC_JAR)" };
  if (path.endsWith(".jar")) {
    const java = which("java");
    if (!java) return { id, available: false, detail: "java required to run tla2tools.jar" };
    const result = await exec(java, ["-jar", path], { timeoutMs: DEFAULT_TIMEOUT_MS });
    const available = /TLC2 Version/i.test(result.output) || /Missing input TLA/i.test(result.output);
    return available
      ? { id, available: true, version: result.output.match(/TLC2 Version[^\n]*/)?.[0], detail: path }
      : { id, available: false, detail: `tla2tools.jar at ${path} did not start TLC` };
  }
  const version = await versionOf(path, ["-help"]);
  return { id, available: true, ...(version ? { version } : {}), detail: path };
}

export async function probeAllSolvers(): Promise<SolverProbe[]> {
  const ids: FormalBackendId[] = ["z3", "quint", "tlc", "apalache"];
  return Promise.all(ids.map(probeSolver));
}

export function pickBackend(
  preferred: FormalBackendId | "auto",
  probes: SolverProbe[],
  kind: "smt" | "state-machine",
): FormalBackendId | undefined {
  const available = new Map(probes.filter((p) => p.available).map((p) => [p.id, p]));
  if (preferred !== "auto") return available.has(preferred) ? preferred : undefined;
  if (kind === "smt") return available.has("z3") ? "z3" : undefined;
  for (const id of ["quint", "apalache", "tlc"] as const) {
    if (available.has(id)) return id;
  }
  return undefined;
}
