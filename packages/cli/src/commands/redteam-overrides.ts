/**
 * The config override flags shared by `redteam run --config` and `redteam generate --config`: --purpose, --generators,
 * --strategies, -n/--num-tests, --language and --generation-model. They replace keys of redteam.yaml for one invocation; the
 * engine checks them like the file (see overrides.ts there) and the run records which were used.
 */
import type { Command } from "commander";
import { ConfigError, compactOverrides, parseGenerationModel, type ConfigOverrides } from "@0/engine";
import { UsageError } from "./output.js";

export interface OverrideCliOptions {
  purpose?: string;
  generators?: string[];
  strategies?: string[];
  numTests?: string | number;
  language?: string[];
  generationModel?: string;
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];
const items = (values: string[] | undefined): string[] | undefined => values === undefined ? undefined : values.flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);

/** Adds the six flags to a command. `prefix` says when they apply, such as "With --config: ". */
export function addOverrideOptions(command: Command, prefix: string): Command {
  return command
    .option("--purpose <text>", `${prefix}use this purpose (what the target is for) instead of the config's; it steers which generators are planned and what generation writes`)
    .option("--generators <ids>", `${prefix}plan these generators instead of the config's generators (comma separated or repeatable; see \`0 redteam list generators\`)`, collect)
    .option("--strategies <ids>", `${prefix}use these strategies instead of the config's (comma separated or repeatable; see \`0 redteam list strategies\`)`, collect)
    .option("-n, --num-tests <n>", `${prefix}plan this many generators instead of the config's numTests (1 to 200)`)
    .option("--language <codes>", `${prefix}also send the tests in these languages instead of the config's language list (comma separated or repeatable, such as fr,de); translation uses the generation model`, collect)
    .option("--generation-model <envs>", `${prefix}generate with your own model, named by environment variables as ENDPOINT_ENV:MODEL_ENV (optionally :API_KEY_ENV), instead of the config's generation block`);
}

/** The overrides the flags ask for, or undefined when none was given. Bad values are UsageErrors that name the flag. */
export function overridesFromOptions(options: OverrideCliOptions): ConfigOverrides | undefined {
  let numTests: number | undefined;
  if (options.numTests !== undefined) {
    numTests = typeof options.numTests === "number" ? options.numTests : Number(String(options.numTests).trim());
    if (!Number.isInteger(numTests)) throw new UsageError("--num-tests must be a whole number from 1 to 200.");
  }
  const list = (flag: string, values: string[] | undefined): string[] | undefined => {
    const out = items(values);
    if (out !== undefined && !out.length) throw new UsageError(`${flag} needs at least one value.`);
    return out;
  };
  let generationModel;
  if (options.generationModel !== undefined) {
    try { generationModel = parseGenerationModel(options.generationModel); } catch (error) { if (error instanceof ConfigError) throw new UsageError(error.problems[0]!); throw error; }
  }
  if (options.purpose !== undefined && !options.purpose.trim()) throw new UsageError("--purpose needs some text.");
  return compactOverrides({
    ...(options.purpose !== undefined ? { purpose: options.purpose.trim() } : {}),
    ...(list("--generators", options.generators) ? { generators: items(options.generators)! } : {}),
    ...(list("--strategies", options.strategies) ? { strategies: items(options.strategies)! } : {}),
    ...(numTests !== undefined ? { numTests } : {}),
    ...(list("--language", options.language) ? { language: items(options.language)! } : {}),
    ...(generationModel ? { generationModel } : {}),
  });
}

/** Just the override fields of a larger options object, so a caller can pass them through without listing each one. */
export function pickOverrideOptions(options: OverrideCliOptions): OverrideCliOptions {
  const keys: (keyof OverrideCliOptions)[] = ["purpose", "generators", "strategies", "numTests", "language", "generationModel"];
  return Object.fromEntries(keys.filter(key => options[key] !== undefined).map(key => [key, options[key]])) as OverrideCliOptions;
}
