/**
 * Where the triage (small) model comes from for `0 scan --triage` and `0 findings verify --triage-model`.
 *
 * Precedence, highest first: CLI flag, then `ZERO_TRIAGE_MODEL`, then the operator `triageModel` setting.
 * An empty setting leaves the choice unset. Triage stays opt-in: scan still needs `--triage`, and verify
 * only runs a small-model pass when a triage model resolves.
 */
import { describeProviderSelection } from "@0/engine";

export type TriageModelSource = "cli" | "env" | "setting";

export type TriageModelResolution =
  | { kind: "chosen"; model: string; source: TriageModelSource }
  | { kind: "unset" };

export interface ResolveTriageModelInput {
  /** `--triage <model>` or `--triage-model <model>`. A bare `--triage` (true/empty) does not count as a CLI model. */
  flag?: string | boolean | undefined;
  /** Operator setting `triageModel`. */
  setting?: string | undefined;
  env?: NodeJS.ProcessEnv;
}

/** Trim and accept a plain model id; reject empty or whitespace-only. */
function cleanModel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/**
 * Resolve the triage model without falling back to the scan/verify model.
 * Callers that want "bare --triage uses the scan model" apply that fallback themselves.
 */
export function resolveTriageModel(input: ResolveTriageModelInput = {}): TriageModelResolution {
  const env = input.env ?? process.env;
  const fromFlag = typeof input.flag === "string" ? cleanModel(input.flag) : undefined;
  if (fromFlag) return { kind: "chosen", model: fromFlag, source: "cli" };
  const fromEnv = cleanModel(env["ZERO_TRIAGE_MODEL"]);
  if (fromEnv) return { kind: "chosen", model: fromEnv, source: "env" };
  const fromSetting = cleanModel(input.setting);
  if (fromSetting) return { kind: "chosen", model: fromSetting, source: "setting" };
  return { kind: "unset" };
}

/**
 * One line naming the provider and model of a cheap pass when that provider is not the main model's provider, else undefined.
 * The engine routes a model id to its natural provider (`providerForModel`), but only when that provider's credentials are
 * already configured; otherwise the call goes to the provider the main model uses. So this names a provider you configured,
 * and still tells you that code or finding text is going there. A pinned `--provider` applies to both passes: no notice.
 */
export function triageProviderNotice(input: { smallModel: string; mainModel?: string | undefined; provider?: string | undefined; env: NodeJS.ProcessEnv; receives: string }): string | undefined {
  if (input.provider) return undefined;
  const small = describeProviderSelection({ model: input.smallModel }, input.env);
  if (!small) return undefined;
  const main = describeProviderSelection({ model: input.mainModel }, input.env);
  if (main?.provider === small.provider) return undefined;
  return `cheap pass: provider ${small.provider}, model ${input.smallModel}${main ? ` (the main model uses ${main.provider})` : ""}; that provider receives ${input.receives}`;
}
