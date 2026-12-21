/**
 * Tier 2 — Quint / TLC / Apalache state-machine backends.
 */
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { exec } from "../verifier/process.js";
import { resolveSolverBinary } from "./capability.js";
import type { FormalBackendId } from "../shared/formal-verify.js";
import type { SolverBackend, SolverProbe, SolverQuery, SolverResult } from "./port.js";
import { parseStateMachineOutput, type ParsedTraceOutput } from "./state-machine-parse.js";

/**
 * `quint verify` hands the spec to Apalache, and Quint downloads Apalache from GitHub the
 * first time it has no local copy. 0 makes no undeclared network call, so `verify` runs only
 * when the operator sets this variable; otherwise the Quint backend uses the simulator alone.
 */
export const QUINT_VERIFY_ENV = "ZERO_QUINT_VERIFY";

export function quintVerifyAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[QUINT_VERIFY_ENV] === "1";
}

async function runExec(
  file: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
): Promise<{ output: string; timedOut: boolean; spawnError?: string }> {
  const result = await exec(file, args, { timeoutMs, ...(cwd ? { cwd } : {}) });
  return { output: result.output, timedOut: result.timedOut, ...(result.spawnError ? { spawnError: result.spawnError } : {}) };
}

const VALID_INVARIANT = /^[A-Za-z_][A-Za-z0-9_]*$/;

abstract class BaseStateBackend implements SolverBackend {
  abstract readonly id: FormalBackendId;
  abstract probe(): Promise<SolverProbe>;
  abstract check(query: SolverQuery): Promise<SolverResult>;

  protected validateStateQuery(
    query: Extract<SolverQuery, { kind: "state-machine" }>,
    started: number,
  ): SolverResult | undefined {
    if (query.specPath && query.inline !== undefined) {
      return {
        status: "error",
        backend: this.id,
        durationMs: Date.now() - started,
        detail: "cannot combine inline spec with specPath",
      };
    }
    if (!VALID_INVARIANT.test(query.invariant)) {
      return {
        status: "error",
        backend: this.id,
        durationMs: Date.now() - started,
        detail: `invalid invariant name: ${query.invariant}`,
      };
    }
    return undefined;
  }

  protected missing(started: number, detail: string): SolverResult {
    return { status: "missing", backend: this.id, durationMs: Date.now() - started, detail };
  }

  protected finish(
    started: number,
    output: string,
    timedOut: boolean,
    invariant: string,
    spawnError?: string,
    preParsed?: ParsedTraceOutput,
  ): SolverResult {
    const durationMs = Date.now() - started;
    if (spawnError) return { status: "error", backend: this.id, durationMs, detail: spawnError, rawOutput: output };
    const parsed = preParsed ?? parseStateMachineOutput(output, timedOut, this.id, invariant);
    return {
      status: parsed.status,
      backend: this.id,
      durationMs,
      ...(parsed.trace ? { trace: parsed.trace } : {}),
      ...(parsed.detail ? { detail: parsed.detail } : {}),
      rawOutput: output.slice(0, 8192),
    };
  }
}

/**
 * Quint: the `quint run` simulator samples random traces. A violation it finds is a real
 * trace; "no violation" is only a sampled result. `quint verify` (Apalache) runs afterwards
 * only when ZERO_QUINT_VERIFY=1 (see QUINT_VERIFY_ENV).
 */
export class QuintBackend extends BaseStateBackend {
  readonly id = "quint" as const;
  constructor(private readonly binaryPath?: string) {
    super();
  }

  async probe(): Promise<SolverProbe> {
    const path = this.binaryPath ?? resolveSolverBinary("quint");
    if (!path) return { id: "quint", available: false, detail: "quint not found" };
    const result = await runExec(path, ["--version"], 5_000);
    if (result.spawnError || result.timedOut) {
      return { id: "quint", available: false, detail: result.spawnError ?? "quint --version timed out" };
    }
    return { id: "quint", available: true, version: result.output.trim().split(/\r?\n/)[0], detail: path };
  }

  async check(query: SolverQuery): Promise<SolverResult> {
    const started = Date.now();
    if (query.kind !== "state-machine") {
      return { status: "error", backend: "quint", durationMs: Date.now() - started, detail: "Quint expects a state-machine query" };
    }
    const invalid = this.validateStateQuery(query, started);
    if (invalid) return invalid;
    const path = this.binaryPath ?? resolveSolverBinary("quint");
    if (!path) return this.missing(started, "quint not found on PATH");

    const dir = mkdtempSync(join(tmpdir(), "0-quint-"));
    try {
      const specPath = query.specPath ?? join(dir, "spec.qnt");
      if (query.inline !== undefined) writeFileSync(specPath, query.inline, "utf8");
      if (!existsSync(specPath)) {
        return { status: "error", backend: "quint", durationMs: Date.now() - started, detail: `spec not found: ${specPath}` };
      }

      // Both steps share one deadline: query.timeoutMs bounds the whole check.
      const deadline = started + query.timeoutMs;
      const maxSteps = String(query.maxSteps ?? 20);
      const maxSamples = "100";
      const run = await runExec(
        path,
        ["run", "--invariant", query.invariant, "--max-steps", maxSteps, "--max-samples", maxSamples, specPath],
        query.timeoutMs,
        dirname(specPath),
      );
      const runParsed = parseStateMachineOutput(run.output, run.timedOut, "quint", query.invariant, "sampled");
      const remaining = deadline - Date.now();
      if (run.spawnError || runParsed.status === "sat" || runParsed.status === "timeout" || !quintVerifyAllowed() || remaining <= 0) {
        return this.finish(started, run.output, run.timedOut, query.invariant, run.spawnError, runParsed);
      }

      const verify = await runExec(path, ["verify", "--invariant", query.invariant, specPath], remaining, dirname(specPath));
      return this.finish(started, verify.output, verify.timedOut, query.invariant, verify.spawnError);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

export class ApalacheBackend extends BaseStateBackend {
  readonly id = "apalache" as const;
  constructor(private readonly binaryPath?: string) {
    super();
  }

  async probe(): Promise<SolverProbe> {
    const path = this.binaryPath ?? resolveSolverBinary("apalache");
    if (!path) return { id: "apalache", available: false, detail: "apalache-mc not found" };
    const result = await runExec(path, ["version"], 8_000);
    if (result.spawnError || result.timedOut) {
      return { id: "apalache", available: false, detail: result.spawnError ?? "apalache-mc version timed out" };
    }
    return { id: "apalache", available: true, version: result.output.trim().split(/\r?\n/)[0], detail: path };
  }

  async check(query: SolverQuery): Promise<SolverResult> {
    const started = Date.now();
    if (query.kind !== "state-machine") {
      return { status: "error", backend: "apalache", durationMs: Date.now() - started, detail: "Apalache expects a state-machine query" };
    }
    const invalid = this.validateStateQuery(query, started);
    if (invalid) return invalid;
    const path = this.binaryPath ?? resolveSolverBinary("apalache");
    if (!path) return this.missing(started, "apalache-mc not found on PATH");

    const dir = mkdtempSync(join(tmpdir(), "0-apalache-"));
    try {
      const specPath = query.specPath ?? join(dir, "Spec.tla");
      if (query.inline !== undefined) writeFileSync(specPath, query.inline, "utf8");
      if (!existsSync(specPath)) {
        return { status: "error", backend: "apalache", durationMs: Date.now() - started, detail: `spec not found: ${specPath}` };
      }
      const result = await runExec(
        path,
        ["check", `--inv=${query.invariant}`, specPath],
        query.timeoutMs,
        dirname(specPath),
      );
      return this.finish(started, result.output, result.timedOut, query.invariant, result.spawnError);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

export class TlcBackend extends BaseStateBackend {
  readonly id = "tlc" as const;
  constructor(private readonly binaryPath?: string) {
    super();
  }

  async probe(): Promise<SolverProbe> {
    const path = this.binaryPath ?? resolveSolverBinary("tlc");
    if (!path) return { id: "tlc", available: false, detail: "tlc not found" };
    if (path.endsWith(".jar")) {
      const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
      const result = await runExec(java, ["-jar", path], 8_000);
      const ok = /TLC2 Version/i.test(result.output) || /Missing input TLA/i.test(result.output);
      return ok
        ? { id: "tlc", available: true, version: result.output.match(/TLC2 Version[^\n]*/)?.[0], detail: path }
        : { id: "tlc", available: false, detail: "tla2tools.jar did not start" };
    }
    return { id: "tlc", available: true, detail: path };
  }

  async check(query: SolverQuery): Promise<SolverResult> {
    const started = Date.now();
    if (query.kind !== "state-machine") {
      return { status: "error", backend: "tlc", durationMs: Date.now() - started, detail: "TLC expects a state-machine query" };
    }
    const invalid = this.validateStateQuery(query, started);
    if (invalid) return invalid;
    const path = this.binaryPath ?? resolveSolverBinary("tlc");
    if (!path) return this.missing(started, "tlc not found on PATH");

    const dir = mkdtempSync(join(tmpdir(), "0-tlc-"));
    try {
      const specPath = query.specPath ?? join(dir, "Spec.tla");
      if (query.inline !== undefined) writeFileSync(specPath, query.inline, "utf8");
      if (!existsSync(specPath)) {
        return { status: "error", backend: "tlc", durationMs: Date.now() - started, detail: `spec not found: ${specPath}` };
      }
      // Reuse caller's sibling .cfg when present; otherwise write generated .cfg inside the temp directory.
      const callerCfg = join(dirname(specPath), `${basename(specPath, ".tla")}.cfg`);
      const cfg = existsSync(callerCfg) ? callerCfg : join(dir, `${basename(specPath, ".tla")}.cfg`);
      if (!existsSync(cfg)) {
        writeFileSync(cfg, `SPECIFICATION Spec\nINVARIANT ${query.invariant}\n`, "utf8");
      }
      let result: { output: string; timedOut: boolean; spawnError?: string };
      if (path.endsWith(".jar")) {
        const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
        result = await runExec(java, ["-XX:+UseParallelGC", "-jar", path, "-config", cfg, specPath], query.timeoutMs, dirname(specPath));
      } else {
        result = await runExec(path, ["-config", cfg, specPath], query.timeoutMs, dirname(specPath));
      }
      return this.finish(started, result.output, result.timedOut, query.invariant, result.spawnError);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
