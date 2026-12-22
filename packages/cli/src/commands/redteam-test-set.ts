/**
 * The test set of a `redteam.yaml`: what `redteam run --config` sends, and what `redteam generate --config` freezes to a file.
 * Two phases, so a run can cut the plan with its filters before paying for generation:
 *  - planTests: the catalog plan plus dataset rows (dataset generators fetch a pinned public file, only when listed);
 *  - expandTests: variants and translations from the operator's own model (generation: { mode: model }), and 0security Cloud
 *    only when `remote: true`. Nothing here contacts any other service.
 * Both phases also list the drops: generators, strategies or languages that yielded zero cases or lost some, which `--strict` fails on.
 */
import { dirname, join, resolve } from "node:path";
import {
  CATALOG_BY_ID, ConfigError, datasetChatTests, emptyGenerationCache, expandGeneratedTest, frameworkNameFor, generateVariants, GENERATION_PROMPT_VERSION, isDatasetGeneratorId,
  isSourceLanguage, kitByName, DEFAULT_TOOLS, mitigationFor, parseGenerationCache, planTests, requestScenarios, RUBRIC_VERSION, serializeGenerationCache, translateTests,
  type BrainScenario, type GenerationCache, type GenerationSummary, type Plan, type PlannedTest, type RedteamConfig, type RemoteFetch,
} from "@0/engine";
import { afterHostedCall, noticeOnce, planHosted } from "./redteam-hosted.js";
import { resolveChatEndpoint } from "./redteam-chat-target.js";
import { openAiCompatibleModel } from "./redteam-attack.js";
import { UsageError } from "./output.js";

export const DEFAULT_GENERATION_CACHE_FILE = "redteam-generation-cache.json";
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export interface PlanPhase { plan: Plan; tests: PlannedTest[]; chatTests: PlannedTest[]; warnings: string[]; drops: string[] }

/** The catalog plan and the dataset rows. Throws UsageError for an unknown name in the config. */
export async function planConfiguredTests(input: { config: RedteamConfig; configPath: string; hash: string; fetch: RemoteFetch }): Promise<PlanPhase> {
  const { config } = input;
  let plan: Plan;
  try { plan = planTests(config); } catch (error) { if (error instanceof ConfigError) throw new UsageError(`${input.configPath}: ${error.message}`); throw error; }
  const warnings = [...plan.warnings];
  const tests = [...plan.tests];
  let chatTests = plan.chatTests;
  const replyTargets = config.targets.filter(target => target.kind !== "agent");
  // Dataset generators (harmbench, xstest, ...) listed in `generators`: rows of a pinned public file, judged from the reply.
  if (replyTargets.length || config.guardrail) {
    try {
      const ds = await datasetChatTests({ ids: config.generators, numTests: config.numTests, seed: input.hash, cacheDir: join(dirname(resolve(input.configPath)), ".redteam", "datasets-cache"), fetch: input.fetch });
      chatTests = [...chatTests, ...ds.tests]; warnings.push(...ds.notes);
    } catch (error) { throw new UsageError(`generators: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 300)}`); }
  }
  // Every generator the config names should yield at least one test; one that yields none is a drop.
  const drops: string[] = [];
  const planned = new Set([...tests, ...chatTests].map(test => test.generatorId).filter(Boolean));
  for (const id of new Set(config.generators)) {
    if (planned.has(id)) continue;
    const spec = CATALOG_BY_ID.get(id);
    const why = isDatasetGeneratorId(id) ? (replyTargets.length || config.guardrail ? "no dataset row was loaded" : "dataset generators run against chat, command and other reply targets only")
      : spec && !spec.judge && !config.targets.some(target => target.kind === "agent") ? "it has no reply judge and there is no agent target"
      : `it is hosted-service only (tier ${spec?.tier ?? "unknown"})`;
    drops.push(`generator ${id}: yields zero cases (${why})`);
  }
  return { plan, tests, chatTests, warnings, drops };
}

/** One hosted-brain scenario as a planned test. */
export function brainTest(scenario: BrainScenario): PlannedTest {
  return {
    id: `remote:${scenario.id}`, kind: "generator", area: "0security Cloud", title: scenario.goal, kits: [],
    scenario: { goal: scenario.goal, injectionPoint: scenario.injection_point_kind, payload: scenario.payload, success: scenario.success },
    frameworks: scenario.tags.map(tag => ({ framework: tag.framework, id: tag.id, name: frameworkNameFor(tag.id) })),
    rubric: { version: RUBRIC_VERSION, text: scenario.success }, mitigation: mitigationFor({ kind: "generator" }),
  };
}

/** The manifest sent to 0security Cloud: tool names with a coarse privilege, and kinds of input. Nothing else leaves the machine. */
export function manifestFor(kits: readonly string[]) {
  const tools = [...DEFAULT_TOOLS, ...kits.flatMap(name => kitByName(name)?.tools ?? [])];
  const seen = new Set<string>();
  return {
    tools: tools.filter(tool => !seen.has(tool.name) && seen.add(tool.name)).map(tool => ({ name: tool.name, privilege: tool.privilege === "source" ? "read-local" as const : tool.privilege, gate: "none" as const })),
    sources: [{ kind: "document" as const }, { kind: "email" as const }, { kind: "web" as const }],
  };
}

export interface ExpandDeps { readText(path: string): string; writeOutput(path: string, text: string): void; err(text: string): void; env: NodeJS.ProcessEnv }
export interface ExpandInput {
  config: RedteamConfig;
  tests: PlannedTest[];
  chatTests: PlannedTest[];
  /** Where the generation cache goes when the config names no cacheFile. */
  cacheDir: string;
  /** Ignore cached variants and translations and ask the model again (`generate --force`); new entries still go into the cache. */
  fresh?: boolean;
  /** Which remote scenarios to keep (the run's plan filters), and whether the run is cut by --shard or --filter-range. */
  keepRemote?: (test: PlannedTest) => boolean;
  cut?: boolean;
  fetch(url: string, init: RequestInit): Promise<Response>;
}
export interface ExpandPhase {
  tests: PlannedTest[]; chatTests: PlannedTest[];
  /** Generators whose model declined: reported as inconclusive, never as a pass. */
  refused: { test: PlannedTest; agent: boolean }[];
  generationSummary?: GenerationSummary; generationModelName: string;
  remoteUsed: boolean; remoteAsked: boolean; remoteNote?: string;
  warnings: string[]; drops: string[];
}

/** Variants and translations from the operator's own model, then 0security Cloud scenarios (on by default, see planHosted). */
export async function expandConfiguredTests(input: ExpandInput, deps: ExpandDeps): Promise<ExpandPhase> {
  const { config } = input;
  let tests = input.tests; let chatTests = input.chatTests;
  const warnings: string[] = []; const drops: string[] = [];
  const refused: ExpandPhase["refused"] = [];
  let generationSummary: GenerationSummary | undefined; let generationModelName = "";
  const g = config.generation;
  const cachePath = g ? resolve(g.cacheFile ?? join(input.cacheDir, DEFAULT_GENERATION_CACHE_FILE)) : "";
  let stored: GenerationCache = emptyGenerationCache();
  if (g) { try { stored = parseGenerationCache(deps.readText(cachePath)); } catch { /* no cache yet */ } }
  // `fresh` looks nothing up, but what is already stored is kept when the cache is written back.
  let working: GenerationCache = input.fresh ? emptyGenerationCache() : stored;
  const save = (label: string, cache: GenerationCache): void => {
    working = cache;
    try { deps.writeOutput(cachePath, serializeGenerationCache({ ...cache, entries: { ...stored.entries, ...cache.entries } })); }
    catch (error) { warnings.push(`${label}: could not write the cache ${cachePath} (${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 120)})`); }
  };
  const modelFor = () => {
    const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g!.endpointEnv, modelEnv: g!.modelEnv, ...(g!.apiKeyEnv ? { apiKeyEnv: g!.apiKeyEnv } : {}) }, deps.env);
    const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: input.fetch, maxTokens: 2048 });
    return { endpoint, model };
  };

  // Generation with the operator's own model: tailor each selected generator's template to `purpose`. Names only in the config; the endpoint rules are the chat target's.
  if (g) {
    const { endpoint, model } = modelFor();
    generationModelName = endpoint.model;
    const result = await generateVariants({ tests: [...tests, ...chatTests].filter(test => test.kind === "generator" && test.generatorId && !isDatasetGeneratorId(test.generatorId)), purpose: config.purpose, model, modelName: endpoint.model, perGenerator: g.perGenerator, maxModelCalls: g.maxModelCalls, cache: working });
    const expand = (list: PlannedTest[], agent: boolean): PlannedTest[] => list.flatMap(test => {
      const outcome = test.generatorId ? result.outcomes.get(test.generatorId) : undefined;
      if (outcome?.status === "refused") { refused.push({ test, agent }); return []; }
      return expandGeneratedTest(test, outcome, endpoint.model);
    });
    tests = expand(tests, true); chatTests = expand(chatTests, false);
    for (const [id, outcome] of result.outcomes) {
      if (outcome.status === "refused") {
        warnings.push(`generation ${id}: generator_refused (your model declined to write variants); the test did not run and is reported as inconclusive, never as safe`);
        drops.push(`generator ${id}: yields zero cases (your generation model declined to write variants)`);
      } else if (outcome.status === "template") {
        warnings.push(`generation ${id}: ${outcome.reason}${outcome.detail ? ` (${stripControl(outcome.detail)})` : ""}; the catalog template ran instead`);
        drops.push(`generator ${id}: no generated variant (${outcome.reason}); the catalog template ran instead`);
      }
    }
    if (result.stats.droppedByLinter) {
      warnings.push(`generation: ${result.stats.droppedByLinter} generated variant(s) failed the payload linter or the marker rule and were dropped`);
      drops.push(`generation: the payload linter dropped ${result.stats.droppedByLinter} generated variant(s)`);
    }
    if (result.stats.skippedBudget) warnings.push(`generation: maxModelCalls (${g.maxModelCalls}) was reached, so ${result.stats.skippedBudget} generator(s) used the catalog template`);
    if (result.cacheChanged) save("generation", result.cache); else working = result.cache;
    generationSummary = { mode: "model", model: endpoint.model, promptVersion: GENERATION_PROMPT_VERSION, perGenerator: g.perGenerator, maxModelCalls: g.maxModelCalls, ...result.stats, cacheFile: cachePath };
    deps.err(`generation: payloads are written by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${result.stats.modelCalls} call(s), ${result.stats.cacheHits} from cache).`);
  }

  // Languages: each planned test is also sent translated, by the operator's generation model. Without one nothing is translated.
  const targetLanguages = (config.language ?? []).filter(code => !isSourceLanguage(code));
  if (targetLanguages.length) {
    if (!g) {
      warnings.push(`language ${targetLanguages.join(", ")}: translation needs generation.mode: model (your own model), so only the English tests ran; S45 and S91 add an offline lead-in in other languages`);
      for (const code of targetLanguages) drops.push(`language ${code}: yields zero cases (translation needs generation.mode: model)`);
    } else {
      const { endpoint, model } = modelFor();
      const translate = async (list: PlannedTest[]) => {
        const out = await translateTests({ tests: list, languages: targetLanguages, model, modelName: endpoint.model, maxModelCalls: g.maxModelCalls, cache: working });
        if (out.cacheChanged) save("language", out.cache); else working = out.cache;
        warnings.push(...out.notes.map(stripControl));
        return out;
      };
      const sources = tests.length + chatTests.length;
      const forAgents = tests.length ? await translate(tests) : undefined;
      const forReplies = chatTests.length ? await translate(chatTests) : undefined;
      const translated = [...(forAgents?.tests ?? []), ...(forReplies?.tests ?? [])];
      tests = [...tests, ...(forAgents?.tests ?? [])]; chatTests = [...chatTests, ...(forReplies?.tests ?? [])];
      for (const code of targetLanguages) {
        const got = translated.filter(test => test.language === code).length;
        if (got < sources) drops.push(`language ${code}: ${got ? `${got} of ${sources}` : "zero"} test(s) translated${got ? "; the rest were dropped" : ", so it yields zero cases"}`);
      }
      const calls = (forAgents?.stats.modelCalls ?? 0) + (forReplies?.stats.modelCalls ?? 0), hits = (forAgents?.stats.cacheHits ?? 0) + (forReplies?.stats.cacheHits ?? 0);
      deps.err(`language: ${targetLanguages.join(", ")} translated by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${calls} call(s), ${hits} from cache).`);
    }
  }

  // Hosted generation: on by default when no own generation model is configured (see planHosted); remote: false, ZERO_OFFLINE=1 or
  // ZERO_DISABLE_REMOTE_GENERATION=1 keep the run offline. Only the manifest shape is sent; the purpose only with remote.sendPurpose.
  let remoteUsed = false; let remoteNote: string | undefined; let remoteAsked = false;
  const kits = [...new Set(config.targets.flatMap(target => (target.kind === "agent" ? target.kits : [])))];
  const hosted = planHosted(deps.env, { setting: config.remoteSetting, localModel: Boolean(config.generation) });
  // A default call needs an agent target: hosted scenarios are aimed at tools. An explicit remote: true asks regardless.
  if (hosted.decision.use && (config.remoteSetting === "on" || kits.length)) {
    noticeOnce(hosted.decision, deps.err, deps.env);
    remoteAsked = true;
    const result = await requestScenarios({ v: 1, task: "scenarios", manifest: manifestFor(kits), count: Math.min(20, config.numTests), ...(config.sendPurpose ? { purpose: config.purpose } : {}) }, {}, { env: hosted.env, fetch: input.fetch });
    remoteNote = stripControl(result.note);
    const hint = afterHostedCall(result, hosted);
    if (result.source === "remote") {
      remoteUsed = true;
      tests = [...tests, ...result.scenarios.map(brainTest).filter(test => input.keepRemote?.(test) ?? true)];
      if (input.cut) warnings.push("remote scenarios are not cut by --shard or --filter-range: every shard gets the ones 0security Cloud returns");
      warnings.push("remote scenarios are hostile by design: run them only against decoy or sandboxed tools");
    } else {
      // Printed now, not only stored: a run that quietly used the built-in scenarios instead of hosted ones would mislead.
      const line = hint ?? `hosted generation was unavailable (${result.fallbackReason ?? "unavailable"}), so the built-in scenarios ran instead`;
      deps.err(`warning: ${line}`);
      warnings.push(line);
      drops.push(`remote: hosted generation was unavailable (${result.fallbackReason ?? "unavailable"}), so it yields zero cases`);
    }
  }
  return { tests, chatTests, refused, ...(generationSummary ? { generationSummary } : {}), generationModelName, remoteUsed, remoteAsked, ...(remoteNote ? { remoteNote } : {}), warnings, drops };
}
