/**
 * `0 redteam generate --config redteam.yaml -o tests.yaml`: plans every test `redteam run --config` would send (catalog,
 * datasets, variants and translations from the operator's own model, and 0security Cloud scenarios when hosted generation is on) and freezes
 * them to one reviewable file. `redteam run --config redteam.yaml --tests tests.yaml` replays exactly those payloads.
 * An existing file made from the same config is kept unless --force; --strict exits 2 and writes nothing when anything dropped.
 */
import { extname, resolve } from "node:path";
import { configHash, overrideFlags, FROZEN_TESTS_SCHEMA, FrozenTestsError, parseFrozenTests, serializeFrozenTests, strategyDrops, type FrozenTests, type RemoteFetch } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { UsageError } from "./output.js";
import { loadConfig } from "./redteam-config-run.js";
import { overridesFromOptions } from "./redteam-overrides.js";
import { expandConfiguredTests, planConfiguredTests } from "./redteam-test-set.js";
import type { GenerateCliOptions, GenerateDeps } from "./redteam-generate.js";

// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Manifest-mode flags that mean nothing for a config: the config holds generators, strategies and the remote choice. */
const MANIFEST_ONLY: (keyof GenerateCliOptions)[] = ["manifest", "framework", "count", "url", "dryRun", "offline", "canary", "generator", "area", "difficulty", "strategy", "listGenerators"];
const flagOf = (key: string): string => `--${key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`;

export async function runGenerateFromConfig(options: GenerateCliOptions, deps: GenerateDeps): Promise<number> {
  const config = options.config!;
  const clash = MANIFEST_ONLY.filter(key => options[key] !== undefined && options[key] !== false);
  if (clash.length) throw new UsageError(`${clash.map(flagOf).join(", ")} ${clash.length > 1 ? "do" : "does"} not work with --config: the config names the generators, strategies and remote choice.`);
  const format = options.output ? (extname(options.output).toLowerCase() === ".json" ? "json" : "yaml") : options.format === "json" ? "json" : "yaml";
  if (options.format !== undefined && !["text", "json", "yaml"].includes(options.format)) throw new UsageError("--format must be text, json or yaml.");
  const writeOutput = deps.writeOutput;
  if (!writeOutput) throw new UsageError("This build cannot write files.");
  // --purpose, --generators, --strategies, -n, --language and --generation-model replace config keys; the file records them for the replay.
  const overrides = overridesFromOptions(options);
  const loaded = loadConfig(config, deps.readText, {}, overrides);
  const hash = configHash(loaded);
  const outPath = options.output ? resolve(options.output) : undefined;

  // An existing tests file from the same config is kept, so CI can call generate on every run and replay the reviewed file.
  if (outPath && !options.force) {
    let existing: string | undefined;
    try { existing = deps.readText(outPath); } catch { /* no file yet */ }
    if (existing !== undefined) {
      let previous: FrozenTests | undefined;
      try { previous = parseFrozenTests(existing); } catch (error) {
        if (!(error instanceof FrozenTestsError)) throw error;
        throw new UsageError(`${options.output} exists and is not a valid tests file (${stripControl(error.problems[0] ?? "")}); pass --force to overwrite it.`);
      }
      if (previous.configHash === hash) {
        deps.err(`${options.output} is up to date with ${config} (hash ${hash.slice(0, 12)}); nothing was regenerated. Pass --force to regenerate it.`);
        return 0;
      }
      deps.err(`${options.output} was made from a different config (hash ${previous.configHash.slice(0, 12)}); regenerating it.`);
    }
  }

  const planned = await planConfiguredTests({ config: loaded, configPath: config, hash, fetch: deps.fetch as unknown as RemoteFetch });
  const expanded = await expandConfiguredTests({ config: loaded, tests: planned.tests, chatTests: planned.chatTests, cacheDir: resolve("."), fetch: deps.fetch, ...(options.force ? { fresh: true } : {}) }, { readText: deps.readText, writeOutput, err: deps.err, env: deps.env });
  const all = [...expanded.tests, ...expanded.chatTests];
  if (!all.length && !expanded.refused.length) throw new UsageError("Nothing to freeze: no generator matched and there are no policy or intent entries. Check purpose, areas and frameworks.");
  const drops = [...planned.drops, ...expanded.drops, ...strategyDrops(all, planned.plan.strategies)];
  if (options.strict && drops.length) {
    for (const drop of drops) deps.err(`--strict: ${stripControl(drop)}`);
    deps.err(`Stopped: --strict is set and ${drops.length} generator, strategy or language problem(s) were found; nothing was written.`);
    return 2;
  }
  for (const drop of drops) deps.err(`warning: ${stripControl(drop)}`);
  if (overrides) deps.err(`overrides: ${overrideFlags(overrides).join(", ")} replaced the config's ${overrideFlags(overrides).length > 1 ? "keys" : "key"}; the tests file records them.`);

  const frozen: FrozenTests = {
    schema: FROZEN_TESTS_SCHEMA, toolVersion: VERSION, configHash: hash, configPath: config, generatedAt: (deps.now?.() ?? new Date()).toISOString(),
    strategies: planned.plan.strategies, ...(planned.plan.multiTurn?.length ? { multiTurn: planned.plan.multiTurn } : {}),
    tests: expanded.tests, chatTests: expanded.chatTests, refused: expanded.refused.map(item => ({ target: item.agent ? "agent" as const : "reply" as const, test: item.test })),
    ...(expanded.generationSummary ? { generation: expanded.generationSummary } : {}),
    ...(expanded.remoteAsked ? { remote: { used: expanded.remoteUsed, ...(expanded.remoteNote ? { note: expanded.remoteNote } : {}) } } : {}),
    ...(overrides ? { overrides } : {}),
    warnings: [...planned.warnings, ...expanded.warnings].map(stripControl), drops: drops.map(stripControl),
  };
  const text = serializeFrozenTests(frozen, format);
  if (!outPath) { deps.out(text); return 0; }
  try { writeOutput(outPath, text); } catch (error) { throw new UsageError(`Cannot write ${options.output}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
  deps.err(`Wrote ${frozen.tests.length + frozen.chatTests.length} test(s) (${frozen.tests.length} for agent targets, ${frozen.chatTests.length} for reply targets) to ${options.output}. Review it, then replay it with: 0security redteam run --config ${config} --tests ${options.output} --unsafe-no-isolation`);
  return 0;
}
