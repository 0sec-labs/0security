/**
 * `--grader ENDPOINT_ENV:MODEL_ENV[:API_KEY_ENV]` for `redteam run --config` and `redteam evals`: replaces the config's judge endpoint
 * for this run, and the per-provider judges that a case's or a check's own `provider:` names. Names of environment variables only; the
 * grader is contacted only because the operator named it, exactly like the config's judge.
 */
import { createGraderResolver, createOpenAiCompatibleJudge, judgeFromModel, parseGraderFlag, type EvalJudgeFor, type JudgeModel, type RedteamConfig } from "@0/engine";
import { UsageError } from "./output.js";

export const GRADER_FLAG_HELP = "Judge endpoint for this run, as ENDPOINT_ENV:MODEL_ENV or ENDPOINT_ENV:MODEL_ENV:API_KEY_ENV (names of environment variables): replaces the config's judge, and turns on model grading when judge mode is deterministic. Without a key name, REDTEAM_JUDGE_API_KEY is used, as for a judge block with no apiKeyEnv";

/**
 * The config with its judge replaced by `--grader`. The config's apiKeyEnv is dropped unless the flag names one, so a key meant for one
 * endpoint is never sent to another. A deterministic judge becomes `both`: naming a grader on the command line is the opt-in.
 */
export function withGrader(config: RedteamConfig, flag: string | undefined): RedteamConfig {
  if (flag === undefined) return config;
  let grader;
  try { grader = parseGraderFlag(flag); } catch (error) { throw new UsageError(error instanceof Error ? error.message : String(error)); }
  return { ...config, judge: { mode: config.judge.mode === "deterministic" ? "both" : config.judge.mode, endpointEnv: grader.endpointEnv, modelEnv: grader.modelEnv, ...(grader.apiKeyEnv ? { apiKeyEnv: grader.apiKeyEnv } : {}) } };
}

/** The judge for a case's or a check's own `provider:`, one model per provider, built only when a check asks for it. */
export function providerJudges(env: Readonly<Record<string, string | undefined>>, create: (config: { baseUrl: string; model: string; apiKey?: string }) => JudgeModel = c => createOpenAiCompatibleJudge(c)): EvalJudgeFor {
  const resolve = createGraderResolver(env, create);
  const judges = new Map<JudgeModel, ReturnType<typeof judgeFromModel>>();
  return provider => {
    const found = resolve(provider);
    if (!found.ok) return { reason: found.reason };
    let judge = judges.get(found.model);
    if (!judge) { judge = judgeFromModel(found.model); judges.set(found.model, judge); }
    return judge;
  };
}
