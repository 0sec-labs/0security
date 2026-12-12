/**
 * `0 redteam evals generate-assertions --config redteam.yaml`: drafts new checks for the config's prompts with the operator's OWN
 * generation model (the config's `generation: { mode: model }` block): deterministic ones (contains, regex, is-json, ...) and rubric
 * ones (`g-eval`). Engine: redteam/generation/eval-assertions.ts. Every draft passes the same validation as a hand-written assertion,
 * and the changed config must still load. By default the change is printed as a diff of the config (`evals.defaultTest.assert`, so the
 * checks apply to every case); nothing is written without -w.
 *
 * Outbound: only the generation endpoint the config names through environment variables, one request per run, never a default (the
 * `redteam-evals-generate` entry in scripts/egress-inventory.json). Without a generation block nothing is sent.
 */
import { dirname, resolve } from "node:path";
import {
  ASSERTION_DRAFT_KINDS, ASSERTION_DRAFT_LIMITS, ConfigError, EvalAssertionDraftError, appendDefaultAssertionsToConfigText, defaultAssertionsInConfigText,
  draftEvalAssertions, parseConfigText, unifiedLineDiff, type AssertionDraftKind,
} from "@0/engine";
import type { Command } from "commander";
import { stringify } from "yaml";
import { UsageError } from "./output.js";
import { defaultRunDeps, type RunDeps } from "./redteam-run.js";
import { loadConfig } from "./redteam-config-run.js";
import { resolveChatEndpoint } from "./redteam-chat-target.js";
import { openAiCompatibleModel } from "./redteam-attack.js";

export interface GenerateAssertionsOptions {
  config: string; count?: number; kind?: string; instructions?: string; seed?: string;
  /** Write the change into the config. Without it the change is only printed. */ write?: boolean;
  /** Print only the drafted assertions as a YAML list instead of a diff. */ yaml?: boolean;
}
export interface GenerateAssertionsExtras { fetch(url: string, init: RequestInit): Promise<Response> }
const extrasDefault: GenerateAssertionsExtras = { fetch: (url, init) => fetch(url, init) };
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Returns the exit code: 0 checks were drafted (and written with -w), 1 the model gave no usable check. Misconfiguration throws a UsageError (exit 2). */
export async function runGenerateAssertions(options: GenerateAssertionsOptions, deps: RunDeps = defaultRunDeps, extras: GenerateAssertionsExtras = extrasDefault): Promise<number> {
  const { min, max, fallback } = ASSERTION_DRAFT_LIMITS.count;
  const count = options.count ?? fallback;
  if (!Number.isInteger(count) || count < min || count > max) throw new UsageError(`--count must be a whole number from ${min} to ${max}.`);
  const kind = (options.kind ?? "both") as AssertionDraftKind;
  if (!ASSERTION_DRAFT_KINDS.includes(kind)) throw new UsageError(`--kind must be one of: ${ASSERTION_DRAFT_KINDS.join(", ")}.`);
  if (options.instructions !== undefined && options.instructions.length > ASSERTION_DRAFT_LIMITS.instructions) throw new UsageError(`--instructions must be at most ${ASSERTION_DRAFT_LIMITS.instructions} characters.`);
  if (options.write && options.yaml) throw new UsageError("--yaml prints the drafted checks only; use it without --write.");

  const configPath = resolve(options.config);
  const config = loadConfig(options.config, deps.readText);
  const evals = config.evals;
  if (!evals) throw new UsageError(`${options.config} has no evals: block. Add prompts first; see the prompt evals page.`);
  const g = config.generation;
  if (!g) throw new UsageError(`${options.config} has no generation model. generate-assertions drafts checks with your own model only: add generation: { mode: model, endpointEnv: <VAR>, modelEnv: <VAR> } and set those variables. Nothing was sent.`);
  const prompts = evals.prompts.filter(p => !p.script && p.template.trim()).map(p => p.template);
  if (!prompts.length) throw new UsageError(`${options.config}: every prompt is a script prompt, so there is no template to draft checks for.`);

  const text = deps.readText(configPath);
  // Checks already written: the defaults, then each case's own (cases already carry the defaults, so repeats are left out).
  const seen = new Set<string>(); const existing: unknown[] = [];
  for (const a of [...defaultAssertionsInConfigText(text), ...evals.cases.flatMap(c => c.assert)]) { const key = JSON.stringify(a); if (!seen.has(key)) { seen.add(key); existing.push(a); } }

  const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, deps.env);
  const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: extras.fetch, maxTokens: 4096 });

  let result: Awaited<ReturnType<typeof draftEvalAssertions>>;
  try {
    result = await draftEvalAssertions({ prompts, examples: evals.cases.map(c => c.vars), existing, count, kind, ...(options.instructions ? { instructions: options.instructions } : {}), seed: options.seed ?? "0", model });
  } catch (error) {
    if (error instanceof EvalAssertionDraftError) throw new UsageError(`generate-assertions: ${stripControl(error.message)}`);
    throw error;
  }
  for (const note of result.notes) deps.err(`note: ${stripControl(note)}`);
  deps.err(`generate-assertions: ${result.assertions.length} check(s) drafted by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${result.stats.proposed} proposed, ${result.stats.dropped} dropped).`);
  if (!result.assertions.length) { deps.err("No usable check was drafted, so nothing was written."); return 1; }

  if (options.yaml) { deps.out(stringify(result.assertions, { lineWidth: 0 })); return 0; }

  let next: string;
  try { next = appendDefaultAssertionsToConfigText(text, result.assertions); }
  catch (error) { if (error instanceof EvalAssertionDraftError) throw new UsageError(`${options.config}: ${error.message} Use --yaml to print the drafted checks instead.`); throw error; }
  // The changed config must load exactly like a hand-written one, or nothing is shown as applicable and nothing is written.
  try { parseConfigText(next, { baseDir: dirname(configPath) }); }
  catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const why = stripControl(error.message).slice(0, 600);
    throw new UsageError(`${options.config} would not be valid with the drafted checks (${why}). Use --yaml to print them, or --count for fewer.`);
  }
  if (!options.write) {
    deps.out(unifiedLineDiff(text, next, stripControl(options.config).slice(0, 300)));
    deps.err(`Nothing was written. Review the diff, then run again with -w to add the checks to evals.defaultTest.assert (another run may draft other checks; --seed keeps the request the same).`);
    return 0;
  }
  deps.writeText(configPath, next);
  deps.err(`Added ${result.assertions.length} check(s) to evals.defaultTest.assert in ${configPath}`);
  return 0;
}

export function registerGenerateAssertionsCommand(evals: Command, deps: RunDeps = defaultRunDeps): void {
  evals.command("generate-assertions")
    .description("Draft new checks for your prompts with your own generation model (the config's generation: block): deterministic ones (contains, regex, is-json, ...) and g-eval rubrics, validated like hand-written ones; prints a diff of evals.defaultTest.assert, writes only with -w")
    .option("--config <file>", "The redteam.yaml with an evals: block and a generation: { mode: model } block")
    .option("-n, --count <n>", `How many checks to ask for, ${ASSERTION_DRAFT_LIMITS.count.min} to ${ASSERTION_DRAFT_LIMITS.count.max} (default ${ASSERTION_DRAFT_LIMITS.count.fallback})`, (value: string) => Number(value))
    .option("--kind <kind>", "deterministic (contains, regex, is-json, ...), rubric (g-eval) or both (default)")
    .option("-i, --instructions <text>", "Extra instructions for the model, for example \"replies must be in German\"")
    .option("--seed <value>", "Variation seed (default 0): picks the example cases shown to the model and is part of the request")
    .option("-w, --write", "Write the checks into evals.defaultTest.assert in the config (default: print the diff only)")
    .option("--yaml", "Print only the drafted checks as a YAML list instead of a diff")
    .action(async (options: Omit<GenerateAssertionsOptions, "config"> & { config?: string }, command: Command) => {
      // `--config` may also be given before the subcommand name (`evals --config x generate-assertions`).
      const config = options.config ?? (command.parent?.opts() as { config?: string } | undefined)?.config;
      if (!config) throw new UsageError("generate-assertions needs --config <file>.");
      process.exitCode = await runGenerateAssertions({ ...options, config }, deps);
    });
}
