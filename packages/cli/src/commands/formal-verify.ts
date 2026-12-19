/**
 * `0 verify <target>`: refutation-first formal verification.
 *
 * Distinct from `0 findings verify` (LLM triage of existing findings).
 * Solvers propose counterexamples; only replay-confirmed violations emit findings.
 */
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  findingFromFormalEvidence,
  loadFormalTarget,
  probeAllSolvers,
  runFormalVerify,
  SolverRegistry,
  type FormalVerifyReport,
} from "@0/engine";
import { formalVerifyLine, type FormalBackendId } from "@0/engine/shared";
import { finishWithError, UsageError } from "./output.js";

const BACKENDS = ["auto", "z3", "quint", "tlc", "apalache"] as const;

export interface FormalVerifyCliOptions {
  backend?: string;
  maxRefinements?: string;
  timeout?: string;
  budget?: string;
  cases?: string;
  variant?: string;
  json?: boolean;
  checkSolvers?: boolean;
}

export interface FormalVerifyCliDeps {
  out(text: string): void;
  err(text: string): void;
  registry?: SolverRegistry;
}

const defaults: FormalVerifyCliDeps = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
};

function parseBackend(value: string | undefined): FormalBackendId | "auto" {
  const v = (value ?? "auto").toLowerCase();
  if (!(BACKENDS as readonly string[]).includes(v)) {
    throw new UsageError(`--backend must be one of ${BACKENDS.join("|")}`);
  }
  return v as FormalBackendId | "auto";
}

function parseIntOpt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${name} must be a non-negative number`);
  return Math.floor(n);
}

export async function runFormalVerifyCommand(
  target: string | undefined,
  options: FormalVerifyCliOptions,
  deps: FormalVerifyCliDeps = defaults,
): Promise<FormalVerifyReport | { solvers: Awaited<ReturnType<typeof probeAllSolvers>> } | undefined> {
  try {
    if (options.checkSolvers) {
      const solvers = await probeAllSolvers();
      if (options.json) deps.out(JSON.stringify({ solvers }, null, 2));
      else {
        for (const s of solvers) {
          deps.out(`${s.id}: ${s.available ? "available" : "missing"}${s.version ? ` (${s.version})` : ""}${s.detail ? ` — ${s.detail}` : ""}`);
        }
      }
      process.exitCode = solvers.some((s) => s.available) ? 0 : 1;
      return { solvers };
    }

    if (!target) throw new UsageError("target path is required (or pass --check-solvers)");
    const backend = parseBackend(options.backend);
    const maxRefinements = parseIntOpt("--max-refinements", options.maxRefinements, 3);
    const timeoutMs = parseIntOpt("--timeout", options.timeout, 15_000);
    const budgetMs = parseIntOpt("--budget", options.budget, 300_000);
    const caseIds = options.cases?.split(",").map((s) => s.trim()).filter(Boolean);
    const loaded = loadFormalTarget(resolve(target), {
      ...(caseIds?.length ? { caseIds } : {}),
      ...(options.variant ? { variant: options.variant } : {}),
    });

    const report = await runFormalVerify(
      {
        targetDir: loaded.targetDir,
        cases: loaded.cases,
        backend,
        maxRefinements,
        timeoutMs,
        budgetMs,
        ...(loaded.variant ? { variant: loaded.variant } : options.variant ? { variant: options.variant } : { variant: "vulnerable" }),
      },
      deps.registry ?? new SolverRegistry(),
    );

    const findings = report.results
      .map((r) => {
        const formalCase = loaded.cases.find((c) => c.id === r.caseId);
        return formalCase ? findingFromFormalEvidence(r.evidence, formalCase) : undefined;
      })
      .filter((f): f is NonNullable<typeof f> => !!f);

    if (options.json) {
      deps.out(JSON.stringify({ ...report, emittedFindings: findings }, null, 2));
    } else {
      deps.out(`Formal verify: ${report.summary.cases} cases, ${report.summary.confirmed} replay-confirmed finding(s), ${report.summary.unsat} UNSAT, ${report.summary.spurious} spurious.`);
      for (const r of report.results) {
        deps.out(`- ${r.caseId}: ${formalVerifyLine(r.evidence)}`);
      }
      if (findings.length > 0) {
        deps.out("");
        deps.out("Findings (replay-confirmed only):");
        for (const f of findings) deps.out(`  [${f.severity}] ${f.title}`);
      }
    }

    process.exitCode = report.summary.confirmed > 0 ? 1 : 0;
    return report;
  } catch (error) {
    finishWithError(error, deps, options.json);
    return undefined;
  }
}

export function registerFormalVerifyCommand(program: Command, deps: FormalVerifyCliDeps = defaults): void {
  program
    .command("verify")
    .description("Refutation-first formal verification: solvers search for counterexamples; only replay-confirmed violations become findings (distinct from findings verify)")
    .argument("[target]", "Directory with formal.verify.json or any path (runs built-in security cases against fixture handlers)")
    .option("--backend <name>", "Solver backend: auto|z3|quint|tlc|apalache", "auto")
    .option("--max-refinements <n>", "Max model-refinement iterations after spurious counterexamples (default 3)")
    .option("--timeout <ms>", "Per-query solver timeout in milliseconds (default 15000)")
    .option("--budget <ms>", "Wall-clock budget for the whole run in milliseconds (default 300000)")
    .option("--cases <ids>", "Comma-separated case ids to run")
    .option("--variant <name>", "vulnerable|patched (default vulnerable)")
    .option("--check-solvers", "Probe installed solvers (z3, quint, tlc, apalache) and exit")
    .option("--json", "Print the full report as JSON")
    .addHelpText(
      "after",
      "\nOnly replay-confirmed counterexamples emit findings. UNSAT, timeout, UNKNOWN, missing solvers, and spurious model mismatches never become findings. Distinct from `0 findings verify`.",
    )
    .action(async (target: string | undefined, options: FormalVerifyCliOptions) => {
      await runFormalVerifyCommand(target, options, deps);
    });
}
