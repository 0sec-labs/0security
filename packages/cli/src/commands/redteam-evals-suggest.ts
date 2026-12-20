/**
 * `0 redteam evals --suggest-prompts N`: before the matrix runs, the operator's OWN generation model (the config's `generation:
 * { mode: model }` block) writes N variants of each template prompt; they run as extra prompts next to the original and are listed in
 * the report and the results file (engine: redteam/generation/prompt-variants.ts).
 *
 * Outbound: only the generation endpoint the config names through environment variables, one request per template prompt, never a
 * default (the `redteam-evals-generate` entry in scripts/egress-inventory.json). Without a generation block nothing is sent.
 */
import { PROMPT_VARIANT_LIMITS, PromptVariantError, suggestPromptVariants, type EvalsConfig, type RedteamConfig, type SuggestedPrompt } from "@0/engine";
import { roundFeedback } from "./eval-improvement.js";
import type { EvalCell } from "@0/engine";
import { feedbackInstructions, FEEDBACK_ENV, hasRowNumber } from "./eval-feedback.js";
import { UsageError } from "./output.js";
import type { RunDeps } from "./redteam-run.js";
import { resolveChatEndpoint } from "./redteam-chat-target.js";
import { openAiCompatibleModel } from "./redteam-attack.js";

// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Checks the --suggest-prompts value; undefined when the flag is not given. */
export function suggestCount(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const { min, max } = PROMPT_VARIANT_LIMITS.count;
  if (!Number.isInteger(value) || value < min || value > max) throw new UsageError(`--suggest-prompts must be a whole number from ${min} to ${max}.`);
  return value;
}

/** Adds the variants to the evals. Throws a UsageError (exit 2, nothing sent to a target) when there is no generation model or no usable variant. */
export async function addSuggestedPrompts(evals: EvalsConfig, count: number, config: RedteamConfig, configPath: string, deps: RunDeps, fetchImpl: (url: string, init: RequestInit) => Promise<Response>, minSavings?: number, prior?: { cells: EvalCell[]; suggestions: SuggestedPrompt[] }): Promise<{ evals: EvalsConfig; suggestions: SuggestedPrompt[] }> {
  const g = config.generation;
  if (!g) throw new UsageError(`${configPath} has no generation model. --suggest-prompts writes variants with your own model only: add generation: { mode: model, endpointEnv: <VAR>, modelEnv: <VAR> } and set those variables. Nothing was sent.`);
  const endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, deps.env);
  const model = openAiCompatibleModel({ baseUrl: endpoint.url.replace(/\/chat\/completions$/, ""), model: endpoint.model, ...(endpoint.apiKey ? { key: endpoint.apiKey } : {}), label: "generation", fetch: fetchImpl, maxTokens: 4096 });
  let result: Awaited<ReturnType<typeof suggestPromptVariants>>;
  const feedback = feedbackInstructions(deps.env[FEEDBACK_ENV]);
  if (feedback && evals.cases.some(item => item.dataset || hasRowNumber(item.id))) {
    throw new UsageError("Guidance requires stable case IDs. Use explicit cases without dataset row numbers or turn off Learn from failures.");
  }
  const goal = minSavings === undefined ? "" :
    `Aim for at least ${minSavings}% lower inference cost while preserving accuracy. Minimize prompt and reply tokens. Keep required inputs, labels and constraints. Omit unnecessary formatting and commentary. Do not mention this goal in the prompts.`;
  const instructions = [feedback, goal, prior && roundFeedback(prior.cells, prior.suggestions)].filter(Boolean).join(" ");
  try { result = await suggestPromptVariants({ evals, count, model, ...(prior ? { previous: prior.suggestions } : {}), ...(instructions ? { instructions } : {}) }); }
  catch (error) {
    if (error instanceof PromptVariantError) throw new UsageError(`--suggest-prompts: ${stripControl(error.message)}. No target was called${prior ? " for this round" : ""}.`);
    throw error;
  }
  for (const note of result.notes) deps.err(`note: ${stripControl(note)}`);
  deps.err(`suggest-prompts: ${result.suggestions.length} variant(s) of ${new Set(result.suggestions.map(s => s.from)).size} prompt(s), written by your own model ${stripControl(endpoint.model)} at ${new URL(endpoint.url).host} (${result.stats.modelCalls} call(s)); they run as extra prompts:`);
  for (const s of result.suggestions) deps.err(`--- ${s.id} (from ${s.from})\n${stripControl(s.template)}`);
  return { evals: result.evals, suggestions: result.suggestions };
}
