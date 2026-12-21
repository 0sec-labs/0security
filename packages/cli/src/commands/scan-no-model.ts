/** A scan with no model: the free pre-pass leads, then one message on how to connect a model. */
import { noModelMessage } from "../scan-no-model.js";
import type { ScanOutcome } from "../scan-report.js";
import { NO_CONSOLE, type ResolvedTarget, type ScanDeps, type ScanOptions, type ScanTelemetry } from "./scan.js";

export interface NoModelRun {
  resolved: ResolvedTarget; options: ScanOptions; deps: ScanDeps; scope: string[] | undefined; extras: Partial<ScanOutcome>; startedAt: string;
  telemetry: ScanTelemetry;
  /** The pre-pass-only run; with its last argument true it returns the lead count instead of setting the exit code. */
  prePassOnly(resolved: ResolvedTarget, options: ScanOptions, deps: ScanDeps, scope: string[] | undefined, extras: Partial<ScanOutcome>, startedAt: string, noModel: boolean): Promise<number | undefined>;
}

/**
 * No model can be reached and no console is running to borrow one from. Say how to connect one, after the free pre-pass
 * leads when there are any (they need no model, and a first run should leave something useful). The run counts as not
 * configured, not as a failed scan, and exits 2 like `-p` does, so a pipeline never mistakes it for a clean scan.
 */
export async function runNoModel(run: NoModelRun): Promise<void> {
  const { resolved, options, deps, scope, extras, startedAt, telemetry } = run;
  telemetry.started = true;
  let leads: number | undefined;
  if (options.prepass !== "off") {
    try { leads = await run.prePassOnly(resolved, options, deps, scope, extras, startedAt, true); }
    catch { /* the pre-pass is a bonus: the message below is the result */ }
  }
  // The pre-pass report is not a model run: report the scan as `not_configured` with the lead count, not as a tier run.
  delete telemetry.outcome;
  telemetry.errored = true;
  telemetry.cause = "no_model";
  deps.err(noModelMessage({ leads, ...(options.provider ? { provider: options.provider } : {}), codex: deps.codexInstalled ? await deps.codexInstalled().catch(() => false) : false }));
  process.exitCode = 2;
}

/** True when no model is reachable here and no console is running either: a running console holds its own model, so it is tried first. */
export async function noModelAndNoConsole(options: ScanOptions, deps: ScanDeps): Promise<boolean> {
  if (!deps.modelUsable || await deps.modelUsable(options)) return false;
  try { const client = await deps.open(options); try { await client.dispose(); } catch { /* a probe */ } return false; }
  catch (error) { return NO_CONSOLE.test(error instanceof Error ? error.message : String(error)); }
}

/**
 * A person at a terminal is offered to connect a model now (see ../scan-connect-model.ts). True when one was connected
 * and can be reached, so the scan goes on; a report read by a program (non-markdown format on stdout) is never held up.
 */
export async function connectedInline(options: ScanOptions, deps: ScanDeps): Promise<boolean> {
  if (!deps.connectModel) return false;
  const jsonToStdout = options.format !== "md" && options.format !== "markdown" && !options.output;
  try {
    if (!await deps.connectModel({ provider: options.provider, jsonToStdout })) return false;
    return deps.modelUsable ? await deps.modelUsable(options) : true;
  } catch { return false; }
}
