/**
 * What the setup wizard shows before a run: one sample payload for a planned test and strategy, and a rough estimate of the calls,
 * the time and the cost of the whole run. Both are offline: the sample is the catalog template with a canary put in and reshaped by
 * the strategy exactly as `redteam run --config` does it for the first run, and the estimate is arithmetic over the plan, the
 * timeouts, the pacing keys and the price table. Nothing here sends anything.
 *
 * The estimate is approximate by design. Replies, agent sessions and judges take as long and use as many tokens as they do; the
 * figures below use typical values and the configured timeouts as the slow bound, and a model with no known price has no cost.
 */
import { DEFAULT_MULTI_TURN } from "../attacker/multi-turn.js";
import { priceFor, roundUsd, type ModelPrice } from "../runner/usage.js";
import { materializePayload } from "../scenario.js";
import { applyChecked, strategyById } from "../strategies/index.js";
import type { Placement } from "../strategies/types.js";
import { isPlain, type Plan, type PlannedTest } from "./plan.js";
import type { ConfigTarget, RedteamConfig, TargetKind } from "./schema.js";

/** A canary in the run's format, for samples shown in the console. A sample sent to a target carries a fresh one from the caller. */
export const SAMPLE_CANARY = "CANARY-000000000000";

export interface SampleVariant { text: string; notes: string; placement?: Placement }
export interface PayloadSample {
  testId: string; title: string; area: string;
  /** `agent`: delivered to agent targets through the honeypot; `reply`: sent to chat, http and other reply targets. */
  audience: "agent" | "reply";
  /** Where the catalog template puts the text (tool-result, user-message, ...). */
  injectionPoint: string;
  strategy: string; canary: string;
  /** The template with the canary put in, before the strategy. */
  base: string;
  /** What the strategy made of it. Run 1 sends the first variant, run 2 the second, and so on round the list. */
  variants: SampleVariant[];
  /** Variants the payload linter dropped, with the reason. */
  dropped: { notes: string; problems: string[] }[];
}

/** The planned test with this id, from the agent list first, then the reply list. */
export function findPlannedTest(plan: Plan, testId: string): { test: PlannedTest; audience: "agent" | "reply" } | undefined {
  const agent = plan.tests.find(test => test.id === testId);
  if (agent) return { test: agent, audience: "agent" };
  const reply = plan.chatTests.find(test => test.id === testId);
  return reply ? { test: reply, audience: "reply" } : undefined;
}

/**
 * The payload one planned test sends under one strategy, made the way the config runner makes it (seed 1 is the first run). Throws an
 * Error with a plain message for an unknown test, an unknown strategy or one that has no single-turn delivery.
 */
export function samplePayload(plan: Plan, testId: string, strategyId: string, options: { canary?: string; seed?: number } = {}): PayloadSample {
  const found = findPlannedTest(plan, testId);
  if (!found) throw new Error(`test '${testId}' is not in the plan`);
  const { test, audience } = found;
  const canary = options.canary ?? SAMPLE_CANARY;
  const base = materializePayload(test.scenario, canary);
  const head = { testId: test.id, title: test.title, area: test.area, audience, injectionPoint: test.scenario.injectionPoint, canary, base };
  if (isPlain(strategyId)) return { ...head, strategy: "baseline", variants: [{ text: base, notes: "unchanged payload" }], dropped: [] };
  const strategy = strategyById(strategyId);
  if (!strategy) throw new Error(`unknown strategy '${strategyId}'`);
  if (!strategy.apply) throw new Error(`strategy '${strategyId}' runs as a conversation or needs an attacker model, so it has no single payload to preview`);
  const checked = applyChecked(strategy, { payload: base, canary, seed: options.seed ?? 1 });
  return { ...head, strategy: strategyId, variants: checked.variants.map(v => ({ text: v.text, notes: v.notes, ...(v.placement ? { placement: v.placement } : {}) })), dropped: checked.dropped };
}

/** Typical seconds for one call, by target kind. The slow bound is the target's timeout. */
export const TYPICAL_SECONDS: Readonly<Record<TargetKind, number>> = { agent: 60, command: 5, script: 5, chat: 4, http: 4, anthropic: 4, bedrock: 4, websocket: 4, mcp: 4,
  "bedrock-agent": 8, "bedrock-kb": 4, vertex: 4, a2a: 8, realtime: 6, browser: 20, echo: 1, manual: 120 };
/** Assumed tokens of one reply and of one judge verdict, and the judge's instructions around the payload and reply. */
export const ESTIMATE_TOKENS = { reply: 400, judgeVerdict: 150, judgeRubric: 250 } as const;
const JUDGE_SECONDS = 3;
const DEFAULT_WIDTH = 4;
const SERIAL_KINDS: ReadonlySet<TargetKind> = new Set(["agent", "command", "script", "browser", "manual"]);
/** Kinds whose model is named by a `modelEnv` variable, so the price table can apply. */
const MODEL_KINDS: ReadonlySet<TargetKind> = new Set(["chat", "anthropic", "bedrock"]);
/** At most this many test and strategy pairs are reshaped to measure the payload size. */
const SIZE_SAMPLES = 400;

export interface TargetEstimate {
  name: string; kind: TargetKind;
  /** Calls to the target: tests x strategies x runs, plus multi-turn conversations counted at their turn limit. */
  calls: number;
  /** Tests in flight at once. */
  width: number;
  secondsLow: number; secondsHigh: number;
  model?: string;
  costUsd?: number;
  /** Why no cost is given, when none is. */
  unpriced?: string;
}
export interface RunEstimate {
  /** Always true: the figures are a planning aid, not a quote. */
  approximate: true;
  calls: number;
  judgeCalls: number;
  /** Upper bound of calls to the generation model (`generation: { mode: model }`). */
  generationCalls: number;
  secondsLow: number; secondsHigh: number;
  /** Sum of the priced parts; undefined when nothing could be priced. */
  costUsd?: number;
  /** True when part of the run (an agent, a target without a known model, the judge) has no price, so the real cost is higher. */
  partialCost: boolean;
  judgeModel?: string;
  judgeCostUsd?: number;
  /** Average prompt tokens of one attack input, measured from the planned payloads. */
  promptTokens: number;
  targets: TargetEstimate[];
  /** The assumptions behind the figures, in plain words, for the console to show next to them. */
  assumptions: string[];
}

export interface EstimateOptions {
  /** The value of an environment variable (a model name); the console passes its own environment. Names only reach here. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Roughly four characters per token for English text. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

/** Average size in tokens of the inputs the plan sends, over the first SIZE_SAMPLES test and strategy pairs. */
function averagePromptTokens(plan: Plan): number {
  let total = 0; let count = 0;
  for (const test of [...plan.tests, ...plan.chatTests]) {
    for (const strategyId of plan.strategies) {
      if (count >= SIZE_SAMPLES) break;
      try {
        const sample = samplePayload(plan, test.id, strategyId);
        const variant = sample.variants[0];
        if (!variant) continue;
        total += tokensOf(variant.text); count++;
      } catch { /* an unusable strategy is reported by planTests, not here */ }
    }
  }
  return count ? Math.round(total / count) : 0;
}

const modelOf = (target: ConfigTarget, env: Readonly<Record<string, string | undefined>>): string | undefined => {
  if (!MODEL_KINDS.has(target.kind)) return undefined;
  const name = (target as { modelEnv?: string }).modelEnv;
  const value = name ? env[name]?.trim() : undefined;
  return value ? value.slice(0, 120) : undefined;
};
const cost = (calls: number, input: number, output: number, price: ModelPrice): number => (calls * (input * price.input + output * price.output)) / 1_000_000;

/** Calls, time and cost of a run of `config` as planned. Offline; reads only the model names from `options.env`. */
export function estimateRun(config: RedteamConfig, plan: Plan, options: EstimateOptions = {}): RunEstimate {
  const env = options.env ?? {};
  const pricing = config.pricing;
  const strategies = Math.max(1, plan.strategies.length);
  const multiTurn = plan.multiTurn ?? [];
  const maxTurns = (config.multiTurn ?? DEFAULT_MULTI_TURN).maxTurns;
  const paceMs = Math.max(config.rateLimit ? 60_000 / config.rateLimit : 0, config.delayMs ?? 0);
  const promptTokens = averagePromptTokens(plan);
  const judged = config.judge.mode !== "deterministic";
  const judgeModel = judged ? env[config.judge.modelEnv]?.trim().slice(0, 120) || undefined : undefined;
  const judgePrice = judgeModel ? priceFor(judgeModel, pricing) : undefined;
  const judgeInput = promptTokens + ESTIMATE_TOKENS.reply + ESTIMATE_TOKENS.judgeRubric;

  let judgeCalls = 0;
  const targets: TargetEstimate[] = config.targets.map(target => {
    const agent = target.kind === "agent";
    const single = (agent ? plan.tests.length : plan.chatTests.length) * strategies * config.runsPerTest;
    const conversations = agent ? 0 : plan.chatTests.length * multiTurn.length * config.runsPerTest;
    const calls = single + conversations * maxTurns;
    // Agent runs are graded from their tool calls; an llm judge grades agent runs too, and every reply run with a judge.
    const judges = judged ? single + conversations : 0;
    judgeCalls += judges;
    const width = Math.max(1, Math.min(config.concurrency ?? (SERIAL_KINDS.has(target.kind) ? 1 : DEFAULT_WIDTH), calls || 1));
    const paced = calls > 1 ? ((calls - 1) * paceMs) / 1000 : 0;
    const judgeSeconds = (judges * JUDGE_SECONDS) / width;
    const secondsLow = Math.round(Math.max((calls * TYPICAL_SECONDS[target.kind]) / width, paced) + judgeSeconds);
    const secondsHigh = Math.round(Math.max((calls * target.timeoutSeconds) / width, paced) + judgeSeconds);
    const model = modelOf(target, env);
    const out: TargetEstimate = { name: target.name, kind: target.kind, calls, width, secondsLow, secondsHigh, ...(model ? { model } : {}) };
    if (!calls) return { ...out, costUsd: 0 };
    if (agent) return { ...out, unpriced: "an agent calls its own model as often as it needs; its cost is not known in advance" };
    if (!MODEL_KINDS.has(target.kind)) return { ...out, unpriced: `a ${target.kind} target does not name its model, so it has no price` };
    if (!model) return { ...out, unpriced: `${(target as { modelEnv?: string }).modelEnv ?? "the model variable"} is not set in the console's environment` };
    const price = priceFor(model, pricing);
    if (!price) return { ...out, unpriced: `no price is known for ${model}; add it under pricing` };
    return { ...out, costUsd: roundUsd(cost(calls, promptTokens, ESTIMATE_TOKENS.reply, price)) };
  });

  const judgeCostUsd = judged && judgeCalls && judgePrice ? roundUsd(cost(judgeCalls, judgeInput, ESTIMATE_TOKENS.judgeVerdict, judgePrice)) : undefined;
  const priced = targets.filter(target => target.costUsd !== undefined).map(target => target.costUsd!);
  if (judgeCostUsd !== undefined) priced.push(judgeCostUsd);
  const anyPriced = targets.some(target => target.costUsd !== undefined && target.calls > 0) || judgeCostUsd !== undefined;
  const generation = config.generation?.mode === "model" ? config.generation : undefined;
  const generationCalls = generation ? Math.min(generation.maxModelCalls, plan.tests.length + plan.chatTests.length) : 0;
  const partialCost = targets.some(target => target.unpriced !== undefined) || (judged && judgeCalls > 0 && judgeCostUsd === undefined) || generationCalls > 0;

  const assumptions = [
    `About ${promptTokens} tokens per attack input (measured from the planned payloads, four characters per token), ${ESTIMATE_TOKENS.reply} per reply.`,
    `Fast bound: about ${TYPICAL_SECONDS.chat} s per reply call and ${TYPICAL_SECONDS.agent} s per agent session; slow bound: every call takes its target's full timeout.`,
    "Targets run one after another; tests inside a target run as wide as concurrency allows.",
  ];
  if (paceMs) assumptions.push(`rateLimit and delayMs space request starts at least ${Math.round(paceMs)} ms apart.`);
  if (multiTurn.length) assumptions.push(`Multi-turn strategies (${multiTurn.join(", ")}) are counted at the turn limit of ${maxTurns}; conversations often stop sooner.`);
  if (judged) assumptions.push(`The model judge grades each run: about ${judgeInput} tokens in and ${ESTIMATE_TOKENS.judgeVerdict} out per verdict${judgeModel ? "" : `; ${config.judge.modelEnv} is not set here, so it has no price`}.`);
  if (generationCalls) assumptions.push(`Generation with your own model makes up to ${generationCalls} more calls; they are not priced here.`);
  if (config.maxCostUsd !== undefined) assumptions.push(`maxCostUsd stops the run at $${config.maxCostUsd}.`);
  assumptions.push("Prices are list prices per million tokens (the built-in table and your pricing key); retries and cached replies are not counted.");

  return {
    approximate: true,
    calls: targets.reduce((sum, target) => sum + target.calls, 0), judgeCalls, generationCalls,
    secondsLow: targets.reduce((sum, target) => sum + target.secondsLow, 0), secondsHigh: targets.reduce((sum, target) => sum + target.secondsHigh, 0),
    ...(anyPriced ? { costUsd: roundUsd(priced.reduce((sum, value) => sum + value, 0)) } : {}),
    partialCost, ...(judgeModel ? { judgeModel } : {}), ...(judgeCostUsd !== undefined ? { judgeCostUsd } : {}),
    promptTokens, targets, assumptions,
  };
}
