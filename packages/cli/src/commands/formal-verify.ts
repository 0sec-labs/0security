/**
 * `0 verify`: refutation-first formal verification.
 *
 * Distinct from `0 findings verify` (LLM triage of existing findings).
 * Solvers propose counterexamples; only replay-confirmed violations count.
 *
 * 0 cannot model a user's own code yet, so a target folder is refused. `--demo` runs the
 * bundled cases against example handlers shipped with 0; that output is labelled as a demo,
 * emits no findings and exits 0 whatever the solvers report.
 */
import { resolve } from "node:path";
import type { Command } from "commander";
import {
  FORMAL_TARGET_UNSUPPORTED_MESSAGE,
  loadFormalTarget,
  probeAllSolvers,
  runFormalVerify,
  SolverRegistry,
  type FormalVerifyReport,
} from "@0/engine";
import { formalVerifyLine, type FormalBackendId } from "@0/engine/shared";
import { GROUP_DESCRIPTIONS } from "./manifest.js";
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
  demo?: boolean;
}

const DEMO_NOTE =
  "Demo: bundled example cases, modelled and replayed against example handlers shipped with 0, not your code. Nothing here is a finding in your code.";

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

    if (!options.demo) throw new UsageError(FORMAL_TARGET_UNSUPPORTED_MESSAGE);
    const backend = parseBackend(options.backend);
    const maxRefinements = parseIntOpt("--max-refinements", options.maxRefinements, 3);
    const timeoutMs = parseIntOpt("--timeout", options.timeout, 15_000);
    const budgetMs = parseIntOpt("--budget", options.budget, 300_000);
    const caseIds = options.cases?.split(",").map((s) => s.trim()).filter(Boolean);
    const loaded = loadFormalTarget(target === undefined ? undefined : resolve(target), {
      demo: true,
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
        demo: true,
        variant: loaded.variant ?? "vulnerable",
      },
      deps.registry ?? new SolverRegistry(),
    );

    if (options.json) {
      deps.out(JSON.stringify({ ...report, demo: true, note: DEMO_NOTE, emittedFindings: [] }, null, 2));
    } else {
      const s = report.summary;
      deps.out(DEMO_NOTE);
      deps.out(
        `Demo (${report.variant ?? "vulnerable"} handlers): ${s.cases} cases, ${s.confirmed} counterexample(s) replayed on the example handlers, ${s.unsat} UNSAT, ${s.sampled} sampled with no counterexample (not a proof), ${s.spurious} spurious, ${s.skipped} skipped.`,
      );
      for (const r of report.results) {
        deps.out(`- ${r.caseId}: ${formalVerifyLine(r.evidence)}`);
      }
    }

    // The demo says nothing about the user's code, so its exit code never signals findings.
    process.exitCode = 0;
    return report;
  } catch (error) {
    finishWithError(error, deps, options.json);
    return undefined;
  }
}

export function registerFormalVerifyCommand(program: Command, deps: FormalVerifyCliDeps = defaults): void {
  program
    .command("verify")
    .description(GROUP_DESCRIPTIONS.verify!)
    .argument("[target]", "Folder to verify. Not supported yet: 0 cannot model your code, so a folder is refused; use --demo")
    .option("--backend <name>", "Solver backend: auto|z3|quint|tlc|apalache", "auto")
    .option("--max-refinements <n>", "Max model-refinement iterations after spurious counterexamples (default 3)")
    .option("--timeout <ms>", "Per-query solver timeout in milliseconds (default 15000)")
    .option("--budget <ms>", "Wall-clock budget for the whole run in milliseconds (default 300000)")
    .option("--demo", "Run the bundled example cases against example handlers shipped with 0 (not your code); no findings, exit 0")
    .option("--cases <ids>", "With --demo: comma-separated case ids to run")
    .option("--variant <name>", "With --demo: vulnerable|patched example handlers (default vulnerable)")
    .option("--check-solvers", "Probe installed solvers (z3, quint, tlc, apalache) and exit")
    .option("--json", "Print the full report as JSON")
    .addHelpText(
      "after",
      "\n0 cannot model your own code yet; --demo shows the method on example handlers shipped with 0. Only replay-confirmed counterexamples count. UNSAT, timeout, UNKNOWN, a sampled run with no violation, missing solvers and spurious model mismatches never do. Distinct from `0 findings verify`.",
    )
    .action(async (target: string | undefined, options: FormalVerifyCliOptions) => {
      await runFormalVerifyCommand(target, options, deps);
    });
}
