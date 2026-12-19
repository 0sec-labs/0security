/**
 * Tier 1 — Z3 SMT-LIB2 refutation backend.
 */
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../verifier/process.js";
import { resolveSolverBinary } from "./capability.js";
import type { SolverBackend, SolverProbe, SolverQuery, SolverResult } from "./port.js";
import { parseZ3Output } from "./z3-parse.js";

function ensureCheckSat(source: string): string {
  return /\(check-sat\)/.test(source) ? source : `${source.trimEnd()}\n(check-sat)\n`;
}

function withModel(source: string, getValues?: string[]): string {
  let s = ensureCheckSat(source);
  if (!/\(get-model\)/.test(s) && !(getValues && getValues.length > 0)) {
    s += "(get-model)\n";
  }
  if (getValues && getValues.length > 0) {
    s += `(get-value (${getValues.join(" ")}))\n`;
  }
  return s;
}

export class Z3Backend implements SolverBackend {
  readonly id = "z3" as const;

  constructor(private readonly binaryPath?: string) {}

  async probe(): Promise<SolverProbe> {
    const path = this.binaryPath ?? resolveSolverBinary("z3");
    if (!path) return { id: "z3", available: false, detail: "z3 not found" };
    const result = await exec(path, ["--version"], { timeoutMs: 5_000 });
    if (result.spawnError || result.timedOut) {
      return { id: "z3", available: false, detail: result.spawnError ?? "z3 --version timed out" };
    }
    return { id: "z3", available: true, version: result.output.trim().split(/\r?\n/)[0], detail: path };
  }

  async check(query: SolverQuery): Promise<SolverResult> {
    const started = Date.now();
    if (query.kind !== "smt") {
      return {
        status: "error",
        backend: "z3",
        durationMs: Date.now() - started,
        detail: "Z3 backend expects an SMT query",
      };
    }
    const path = this.binaryPath ?? resolveSolverBinary("z3");
    if (!path) {
      return { status: "missing", backend: "z3", durationMs: Date.now() - started, detail: "z3 not found on PATH" };
    }

    const source = withModel(query.source, query.getValues);
    const dir = mkdtempSync(join(tmpdir(), "0-z3-"));
    const file = join(dir, "query.smt2");
    try {
      writeFileSync(file, source, "utf8");
      // -T:N is soft timeout in seconds; also enforce hard kill via exec.
      const softSec = Math.max(1, Math.ceil(query.timeoutMs / 1000));
      const result = await exec(path, [`-T:${softSec}`, file], { timeoutMs: query.timeoutMs + 2_000 });
      const durationMs = Date.now() - started;
      if (result.spawnError) {
        return { status: "error", backend: "z3", durationMs, detail: result.spawnError, rawOutput: result.output };
      }
      const parsed = parseZ3Output(result.output, result.timedOut);
      return {
        status: parsed.status,
        backend: "z3",
        durationMs,
        ...(parsed.witness ? { witness: parsed.witness } : {}),
        ...(parsed.detail ? { detail: parsed.detail } : {}),
        rawOutput: result.output.slice(0, 8192),
      };
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
