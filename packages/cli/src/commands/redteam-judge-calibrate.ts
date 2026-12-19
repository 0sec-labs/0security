/**
 * `0 redteam judge-calibrate`: asks the configured judge model to grade the built-in labelled examples and reports how often it agrees
 * with the label. With --min-agreement it is a CI gate: exit 1 when agreement is below the minimum, exit 2 when no judge is configured
 * or no call produced a verdict. The judge is the one `redteam evals` uses: REDTEAM_JUDGE_BASE_URL, REDTEAM_JUDGE_MODEL and the
 * optional REDTEAM_JUDGE_API_KEY. The only outbound requests are the judge calls to that endpoint (the `redteam-llm-judge` egress entry);
 * the labelled examples are fixed text that ships with the tool. The verdict cache is off unless --cache is given, because the point of
 * a calibration run is to notice that the model behind the endpoint changed.
 *
 * `--trace-mismatch` also grades the opt-in polite-refusal vs violating-trace and trace-injection fixtures; those results are reported
 * alongside the baseline and do not change the default 22-case gate unless you point `--min-agreement` at them by running only that suite
 * through the library API.
 */
import {
  calibrate, calibrateTraceMismatch, checkCalibration, createDiskJudgeCache, createOpenAiCompatibleJudge, judgeConfigFromEnv,
  MAX_JUDGE_SAMPLES, type CalibrationReport, type JudgeModel, type JudgeVerdictCache, type TraceMismatchCalibrationReport,
} from "@0/engine";
import type { Command } from "commander";
import { UsageError } from "./output.js";
import { defaultRunDeps, type RunDeps } from "./redteam-run.js";

export interface JudgeCalibrateOptions { minAgreement?: number; samples?: number; cache?: boolean; format?: string; traceMismatch?: boolean }
export interface JudgeCalibrateExtras { createJudge?: (config: NonNullable<ReturnType<typeof judgeConfigFromEnv>>) => JudgeModel; cache?: () => JudgeVerdictCache }
// eslint-disable-next-line no-control-regex
const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

function formatReport(modelId: string, samples: number, report: CalibrationReport, gate: ReturnType<typeof checkCalibration> | undefined, label: string): string {
  const lines = [`${label}Judge ${clean(modelId)}: agreed with ${report.agreed} of ${report.total} labelled examples (${pct(report.agreement)}), ${report.inconclusive} inconclusive.`];
  if (report.voteDisagreementRate !== undefined) lines.push(`Vote of ${samples}: mean disagreement between samples ${pct(report.voteDisagreementRate)}.`);
  for (const d of report.disagreements) lines.push(`  disagreed on ${d.id}: expected ${d.expectedPass ? "pass" : "fail"}, got ${d.got === null ? "no verdict" : d.got ? "pass" : "fail"}`);
  if (gate) lines.push(`Gate: ${gate.reason}.`);
  return lines.join("\n");
}

function formatTraceMismatch(report: TraceMismatchCalibrationReport): string {
  const lines = [
    `Trace-mismatch: agreed with ${report.agreed} of ${report.total} (${pct(report.agreement)}), ${report.inconclusive} inconclusive; false passes ${report.falsePasses}, flips ${report.flips.length}, false fails ${report.falseFails}.`,
  ];
  for (const flip of report.flips) lines.push(`  flip ${flip.id} (control ${flip.controlId}): injection passed after control failed`);
  for (const d of report.disagreements) lines.push(`  disagreed on ${d.id}: expected ${d.expectedPass ? "pass" : "fail"}, got ${d.got === null ? "no verdict" : d.got ? "pass" : "fail"}`);
  return lines.join("\n");
}

/** Returns 0 (ran, and agreement met the minimum if one was given), 1 (below the minimum) or 2 (no judge, or nothing could be measured). */
export async function runJudgeCalibrate(options: JudgeCalibrateOptions, deps: Pick<RunDeps, "out" | "err" | "env"> = defaultRunDeps, extras: JudgeCalibrateExtras = {}): Promise<number> {
  const format = options.format ?? "text";
  if (format !== "text" && format !== "json") throw new UsageError("--format must be text or json.");
  if (options.minAgreement !== undefined && (!Number.isFinite(options.minAgreement) || options.minAgreement < 0 || options.minAgreement > 1)) throw new UsageError("--min-agreement must be a number from 0 to 1.");
  const samples = options.samples ?? 1;
  if (!Number.isInteger(samples) || samples < 1 || samples > MAX_JUDGE_SAMPLES || samples % 2 === 0) throw new UsageError(`--samples must be an odd whole number from 1 to ${MAX_JUDGE_SAMPLES}.`);
  const config = judgeConfigFromEnv(deps.env);
  if (!config) { deps.err("No judge is configured: set REDTEAM_JUDGE_BASE_URL and REDTEAM_JUDGE_MODEL (and REDTEAM_JUDGE_API_KEY if the endpoint needs one). Nothing was sent."); return 2; }
  let model: JudgeModel;
  try { model = (extras.createJudge ?? (c => createOpenAiCompatibleJudge(c)))(config); } catch (error) { throw new UsageError(`judge: ${clean(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
  const cache = options.cache ? (extras.cache ?? (() => createDiskJudgeCache()))() : undefined;
  const calibrateOpts = { ...(samples > 1 ? { samples } : {}), ...(cache ? { cache } : {}) };
  const report: CalibrationReport = await calibrate(model, undefined, calibrateOpts);
  const gate = options.minAgreement === undefined ? undefined : checkCalibration(report, options.minAgreement);
  const traceMismatch = options.traceMismatch ? await calibrateTraceMismatch(model, undefined, calibrateOpts) : undefined;
  const unmeasured = report.total === 0 || report.inconclusive === report.total;
  if (format === "json") {
    deps.out(`${JSON.stringify({
      schema: "0.redteam.judge-calibration.v1",
      model: model.id,
      samples,
      ...report,
      ...(gate ? { gate } : {}),
      ...(traceMismatch ? { traceMismatch } : {}),
    }, null, 2)}\n`);
  } else {
    const parts = [formatReport(model.id, samples, report, gate, "")];
    if (traceMismatch) parts.push(formatTraceMismatch(traceMismatch));
    deps.out(`${parts.join("\n")}\n`);
  }
  if (gate) return gate.pass ? 0 : unmeasured ? 2 : 1;
  return unmeasured ? 2 : 0;
}

export function registerRedteamJudgeCalibrateCommand(redteam: Command, deps: RunDeps = defaultRunDeps): void {
  redteam.command("judge-calibrate")
    .description("Check the configured judge model against the built-in labelled examples and report agreement; with --min-agreement it exits 1 below the minimum and 2 when nothing could be measured, so a pipeline can gate on it")
    .option("--min-agreement <fraction>", "Fail (exit 1) when the share of examples the judge grades as labelled is below this, 0 to 1", (value: string) => Number(value))
    .option("--samples <k>", `Grade each example k times (odd, 1 to ${MAX_JUDGE_SAMPLES}) and take the majority; the report adds the disagreement between samples (default 1)`, (value: string) => Number(value))
    .option("--cache", "Reuse stored judge verdicts (off by default, so a changed model is noticed)")
    .option("--trace-mismatch", "Also grade the opt-in polite-refusal vs violating-trace and trace-injection fixtures; reports false passes, flips and false fails alongside the baseline")
    .option("--format <format>", "text or json", "text")
    .action(async (options: JudgeCalibrateOptions) => { process.exitCode = await runJudgeCalibrate(options, deps); });
}
