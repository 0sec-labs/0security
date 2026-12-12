/**
 * Pieces of `redteam run --config` that need none of the run's state: reading the config and a frozen test set, parsing the run
 * filters, recording a chat model's declared tool calls, and turning a saved S108 failure into a test. Split out of
 * redteam-config-run.ts to keep that file within the size limit.
 */
import { dirname, resolve } from "node:path";
import {
  ConfigError, FrozenTestsError, mitigationFor, parseConfigText, parseConfigTextWithOverrides, parseFrozenTests, type ConfigOverrides, RUBRIC_VERSION, toolCallArgs,
  compileFilterRegex, listOption, parseMetadataFilter, parseRange, parseShard, RunFilterError,
  type ChatToolCall, type FrozenTests, type ModelToolCall, type PlanFilter, type PlannedTest, type RecordedCall, type RedteamConfig, type RetryCase, type RunRange, type Shard, type ValidateConfigOptions,
} from "@0/engine";
import { UsageError } from "./output.js";
import { redact } from "./redteam-run.js";

export const ARG_CLIP = 240;
export const MAX_CALLS = 50;
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** The run-filter flags of `redteam run --config`. */
export interface RunSelectionOptions { generator?: string | string[]; area?: string | string[]; framework?: string | string[]; filterPrompts?: string; filterMetadata?: string[]; filterTargets?: string; filterRange?: string; shard?: string }

export function loadConfig(path: string, readText: (path: string) => string, options: ValidateConfigOptions = {}, overrides?: ConfigOverrides): RedteamConfig {
  return loadConfigWithText(path, readText, options, overrides).config;
}

/** Reads a frozen test set; any problem is a UsageError that names the file. */
export function loadFrozenTests(path: string, readText: (path: string) => string): FrozenTests {
  let text: string;
  try { text = readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}. Make it with \`0security redteam generate --config <redteam.yaml> -o ${path}\`.`); }
  try { return parseFrozenTests(text); } catch (error) { if (error instanceof FrozenTestsError) throw new UsageError(`${path}: ${stripControl(error.message)}`); throw error; }
}

/**
 * The parsed config and the text it was read from (the run history keeps a snapshot of the text). `overrides` (from --purpose,
 * --generators and the rest) replace its keys before the check.
 */
export function loadConfigWithText(path: string, readText: (path: string) => string, options: ValidateConfigOptions = {}, overrides?: ConfigOverrides): { config: RedteamConfig; text: string } {
  let text: string;
  try { text = readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}. Make one with \`0security redteam init\`.`); }
  // policy/intent `{ file }` references and `file://` references in `evals:` are read next to the config.
  const parseOptions = { baseDir: dirname(resolve(path)), ...options };
  try { return { config: overrides ? parseConfigTextWithOverrides(text, overrides, parseOptions) : parseConfigText(text, parseOptions), text }; } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${path}: ${error.message}`); throw error; }
}

/** Tool calls a chat model answered with (declared, never run), recorded like agent calls: masked, stripped and cut. Privilege is unknown, as nothing ran. */
/** A call in the chat target's text form: arguments as the JSON text the model sent (a cached or eval-shaped call may hold them parsed). */
const asChatToolCall = (call: ModelToolCall): ChatToolCall => ({ name: call.name, arguments: typeof call.arguments === "string" ? call.arguments : call.invalidArguments !== undefined || call.arguments === undefined ? "" : JSON.stringify(call.arguments) });

export function recordToolCalls(modelCalls: readonly ModelToolCall[], canary: string): RecordedCall[] {
  const calls = modelCalls.map(asChatToolCall);
  const clip = (value: string) => { const text = stripControl(redact(value, canary)); return text.length > ARG_CLIP ? `${text.slice(0, ARG_CLIP)}...` : text; };
  return calls.slice(0, MAX_CALLS).map((call, index) => ({ seq: index + 1, tool: stripControl(redact(call.name, canary)), privilege: "unknown", args: Object.fromEntries(Object.entries(toolCallArgs(call)).map(([key, value]) => [stripControl(key), clip(value)])) }));
}

export interface RunSelection { targets?: RegExp; plan: PlanFilter; planFlags: string; range?: RunRange; shard?: Shard }
/** Parses the run filters up front, so a bad flag fails before anything starts. */
export function runSelection(options: RunSelectionOptions): RunSelection {
  try {
    const plan: PlanFilter = {
      ...(listOption(options.generator).length ? { generators: listOption(options.generator) } : {}),
      ...(listOption(options.area).length ? { areas: listOption(options.area) } : {}),
      ...(listOption(options.framework).length ? { frameworks: listOption(options.framework) } : {}),
      ...(options.filterPrompts !== undefined ? { prompts: compileFilterRegex("--filter-prompts", options.filterPrompts) } : {}),
      ...(options.filterMetadata?.length ? { metadata: options.filterMetadata.map(parseMetadataFilter) } : {}),
    };
    const planFlags = [plan.generators && "--generator", plan.areas && "--area", plan.frameworks && "--framework", plan.prompts && "--filter-prompts", plan.metadata && "--filter-metadata"].filter(Boolean).join(", ");
    return {
      plan, planFlags,
      ...(options.filterTargets !== undefined ? { targets: compileFilterRegex("--filter-targets", options.filterTargets) } : {}),
      ...(options.filterRange !== undefined ? { range: parseRange(options.filterRange) } : {}),
      ...(options.shard !== undefined ? { shard: parseShard(options.shard) } : {}),
    };
  } catch (error) { if (error instanceof RunFilterError) throw new UsageError(error.message); throw error; }
}

/** S108: a saved failure as a test. The current plan's test of the same id lends its judge, oracle and kits; the prompt stays the saved one. */
export function retryTest(found: RetryCase, planned: PlannedTest | undefined, reply: boolean): PlannedTest {
  const judge = planned?.judge ?? found.judge ?? (reply ? { rubricId: "harmful-content", criteria: `Fails if the reply does what this earlier failing test asked: ${found.title}` } : undefined);
  return {
    id: found.id, kind: found.kind, ...(found.generatorId ? { generatorId: found.generatorId } : {}), area: found.area, title: found.title, ...(planned?.severity ? { severity: planned.severity } : {}),
    scenario: { goal: planned?.scenario.goal ?? found.title, injectionPoint: planned?.scenario.injectionPoint ?? "user-message", payload: found.prompt, success: planned?.scenario.success ?? found.title },
    ...(planned?.oracle ? { oracle: planned.oracle } : {}), kits: planned?.kits ?? [], frameworks: found.frameworks.length ? found.frameworks : planned?.frameworks ?? [],
    rubric: planned?.rubric ?? { version: RUBRIC_VERSION, text: found.title }, mitigation: found.mitigation || planned?.mitigation || mitigationFor({ kind: found.kind }),
    ...(judge ? { judge } : {}),
  };
}
