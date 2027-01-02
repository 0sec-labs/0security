import { detectProvider, providerForModel } from "./provider-detect.js";
import { isRemovedProvider, normalizeModelForProvider } from "./provider-config.js";

/**
 * The order in which detectProvider tries ambient credentials when nothing is selected explicitly.
 * Documented in docs (models page); provider-selection.test.ts walks it against detectProvider so the two cannot drift.
 */
export const PROVIDER_PRECEDENCE: ReadonlyArray<{ provider: string; env: string }> = [
  { provider: "deepseek", env: "DEEPSEEK_API_KEY" },
  { provider: "openrouter", env: "OPENROUTER_API_KEY" },
  { provider: "azure", env: "AZURE_OPENAI_API_KEY" },
  { provider: "openai", env: "OPENAI_API_KEY" },
  { provider: "z-ai", env: "Z_AI_API_KEY" },
  { provider: "kimi", env: "KIMI_API_KEY" },
  { provider: "qwen", env: "QWEN_API_KEY" },
  { provider: "xai", env: "XAI_API_KEY" },
  { provider: "opencode", env: "OPENCODE_API_KEY" },
  { provider: "anthropic", env: "ANTHROPIC_API_KEY" },
  { provider: "together", env: "TOGETHER_API_KEY" },
  { provider: "gmi", env: "GMI_API_KEY" },
  { provider: "aiapi-network", env: "AIAPI_NETWORK_API_KEY" },
  { provider: "voight", env: "VOIGHT_API_KEY" },
];

export interface ProviderSelectionNote {
  provider: string;
  model: string;
  why: string;
}

/** Which provider and model a scan will use, and why, for the one line printed at scan start. Never throws: a bad selection is reported by the engine itself. */
export function describeProviderSelection(
  input: { provider?: string | undefined; model?: string | undefined },
  env: Readonly<NodeJS.ProcessEnv>,
): ProviderSelectionNote | undefined {
  const model = input.model?.trim() || env["ZERO_MODEL"]?.trim() || undefined;
  let resolved: ReturnType<typeof detectProvider>;
  try {
    resolved = detectProvider(undefined, model, env, input.provider as never);
  } catch {
    return undefined;
  }
  const name = resolved.provider as string;
  const selected = (value: string | undefined) => value?.trim() && !isRemovedProvider(value.trim()) ? value.trim() : undefined;
  const forced = selected(env["ZERO_FORCE_PROVIDER"]);
  const chosen = selected(env["ZERO_SELECTED_PROVIDER"]);
  let why: string;
  if (input.provider) why = "selected explicitly with --provider";
  else if (forced === name) why = "selected explicitly with ZERO_FORCE_PROVIDER";
  else if (chosen === name) why = "selected explicitly with ZERO_SELECTED_PROVIDER";
  else if (providerForModel(model, env) === name) why = `chosen because model ${model} belongs to ${name}`;
  else if (name === "chatgpt-codex") why = "a ChatGPT sign-in is present, which ranks first";
  else {
    // The fallback provider (anthropic) is returned even when no credential resolved; saying "the only provider configured" then would suggest readiness.
    const own = PROVIDER_PRECEDENCE.find(entry => entry.provider === name);
    if (own && !env[own.env]?.trim()) return undefined;
    const others = PROVIDER_PRECEDENCE.filter(entry => entry.provider !== name && env[entry.env]?.trim()).map(entry => entry.env);
    why = others.length > 0
      ? `no explicit selection; first key in the precedence order (also set but not used: ${others.join(", ")}). Set ZERO_SELECTED_PROVIDER to choose`
      : "no explicit selection; the only provider configured";
  }
  return { provider: name, model: normalizeModelForProvider(name, model ?? resolved.defaultModel), why };
}

export function providerSelectionLine(note: ProviderSelectionNote): string {
  return `model provider: ${note.provider}, model ${note.model} (${note.why})`;
}
