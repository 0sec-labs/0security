import type { Command } from "commander";
import { addEnvFileOption } from "./env-file.js";
import { GROUP_DESCRIPTIONS } from "./manifest.js";
import { registerEvaluationRunner, runRedteamEvals, type EvalsRunOptions } from "./redteam-evals.js";
import { addRunLabelOptions, runHistoryCompare, type HistoryOptions } from "./redteam-history.js";
import { addIsolationOptions } from "./redteam-isolation.js";
import { defaultRunDeps, type RunDeps } from "./redteam-run.js";
import { addOutputOptions } from "./run-outputs.js";

const defaultConfig = "evaluation.yaml";

export function registerTestCommand(program: Command, deps: RunDeps = defaultRunDeps): void {
  registerEvaluationRunner(program.command("test").description(GROUP_DESCRIPTIONS["test"]!), deps, defaultConfig);
}

export function registerImproveCommand(program: Command, deps: RunDeps = defaultRunDeps): void {
  const command = program.command("improve").description(GROUP_DESCRIPTIONS["improve"]!)
    .option("--config <file>", "Test configuration with one prompt and a generation model", defaultConfig)
    .option("--variants <n>", "Alternatives per round (maximum 10 across all rounds)", Number, 2)
    .option("--rounds <n>", "Number of improvement rounds (1 to 5)", Number, 1)
    .option("--min-pass <fraction>", "Required pass rate from 0 to 1", Number)
    .option("--min-savings <percent>", "Require inference savings on both splits (0 to 100). Missing prices are inconclusive", Number)
    .option("--target <name>", "Select a target by name (comma-separated for several)")
    .option("--prompt <file>", "Use this prompt file as the baseline", (file: string) => [file])
    .option("--filter-prompts <regex>", "Select a single baseline by prompt ID")
    .option("--format <format>", "text, json, md, junit, csv or html")
    .option("--results <file>", "Write machine-readable results and the recommendation here")
    .option("--no-history", "Skip saving to local run history")
    .option("--validate", "Check configuration offline without invoking models");
  addIsolationOptions(command);
  addOutputOptions(addRunLabelOptions(addEnvFileOption(command)), "the report")
    .addHelpText("after", "\nThe model generates alternatives for review. Your prompt stays unchanged and the suite exit status still includes the baseline.")
    .action(async ({ variants, ...options }: EvalsRunOptions & { variants: number }) => {
      process.exitCode = await runRedteamEvals({ ...options, autoImprove: variants }, deps);
    });
}

export function registerCompareCommand(program: Command): void {
  program.command("compare <a> <b>").description(GROUP_DESCRIPTIONS["compare"]!)
    .option("--config <file>", "Read saved runs next to this test configuration", defaultConfig)
    .option("--format <format>", "text, json or md", "text")
    .option("--fail-on-new", "Also exit 1 for newly added failing tests")
    .addHelpText("after", "\nUse result files, run IDs, or previous and latest. Exits 1 when the second run regresses.")
    .action((a: string, b: string, options: HistoryOptions) => {
      process.exitCode = runHistoryCompare(a, b, { ...options, kind: "eval" });
    });
}
