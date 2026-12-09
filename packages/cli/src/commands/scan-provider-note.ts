import { describeProviderSelection, isAdmittedSmolvmWorkbench, providerSelectionLine } from "@0/engine";

/** One line near scan start: the provider and model this shell resolves, and why. It cannot see the settings of a console that was already running, so it says so. A selection the engine rejects is reported by the engine, so nothing is printed then. */
export function announceProvider(
  options: { provider?: string | undefined; model?: string | undefined },
  deps: { err: (text: string) => void },
  defaultModel: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const note = describeProviderSelection({ provider: options.provider, model: options.model ?? defaultModel }, env);
    if (note) deps.err(`${providerSelectionLine(note)}; resolved from this shell, a console that was already running uses its own settings`);
  } catch { /* a note about the provider never changes how a scan runs */ }
}

/** Chosen by measurement: on the same one-file scan it finished in 26s and $0.0014 and recorded its finding first try; glm-5.3-flash took minutes and rejected a dozen `finding` calls. */
export const DEFAULT_SCAN_MODEL = "gpt-6-luna";

/** Providers that serve `DEFAULT_SCAN_MODEL` under that id. Azure deployments are often named after the OpenAI model, so it keeps the old default. */
const OPENAI_FAMILY = new Set(["openai", "chatgpt-codex", "azure"]);

/**
 * The model to request when `--model` is absent. A pinned provider other than OpenAI, `--provider` or `ZERO_MODEL` means the operator
 * already chose where models come from, so no model is sent and the engine resolves it (`ZERO_MODEL`, then the provider's own default).
 * An explicit model would beat `ZERO_MODEL` and, being an OpenAI id, switch a Bedrock-pinned run to OpenAI.
 *
 * With nothing chosen, the credentials in this shell decide, read the way the engine reads them: an OpenAI key or ChatGPT sign-in
 * (or no credential this shell can see, for example a saved connection or a remote engine) keeps `DEFAULT_SCAN_MODEL`; any other
 * provider (only `ANTHROPIC_API_KEY` in CI, say) gets no model, so the engine uses that provider's default instead of sending it an
 * OpenAI id it answers with "model not found".
 */
export function defaultScanModel(options: { provider?: string | undefined }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  // The broker already resolved the scan default with the host credentials.
  const grantedModel = env["ZERO_WORKBENCH_PROVIDER_MODEL"]?.trim();
  if (grantedModel && isAdmittedSmolvmWorkbench()) return grantedModel;
  const pinned = (env["ZERO_FORCE_PROVIDER"] ?? env["ZERO_SELECTED_PROVIDER"])?.trim().toLowerCase();
  if (options.provider || env["ZERO_MODEL"]?.trim() || (pinned && pinned !== "openai")) return undefined;
  if (pinned) return DEFAULT_SCAN_MODEL;
  const ambient = ambientScanProvider(env);
  return ambient && !OPENAI_FAMILY.has(ambient.provider) ? undefined : DEFAULT_SCAN_MODEL;
}

/** The provider and model the engine would pick from this shell's credentials for an unpinned scan, or undefined when it sees none. */
function ambientScanProvider(env: NodeJS.ProcessEnv): { provider: string; model: string } | undefined {
  try { return describeProviderSelection({ model: DEFAULT_SCAN_MODEL }, env); } catch { return undefined; }
}

/** The `model` member of a session's runtime request: the flag, else the provider-aware default, else nothing. */
export function scanModelField(options: { model?: string | undefined; provider?: string | undefined }, env: NodeJS.ProcessEnv = process.env): { model?: string } {
  const model = options.model ?? defaultScanModel(options, env);
  return model ? { model } : {};
}

/** The model as shown in metrics and reports when the engine picks it. */
export function scanModelLabel(options: { model?: string | undefined; provider?: string | undefined }, env: NodeJS.ProcessEnv = process.env): string {
  const pinned = Boolean(options.provider || env["ZERO_FORCE_PROVIDER"]?.trim() || env["ZERO_SELECTED_PROVIDER"]?.trim());
  return options.model ?? defaultScanModel(options, env) ?? env["ZERO_MODEL"]?.trim() ?? (env["ZERO_SELECTED_PROVIDER"]?.trim().toLowerCase() === "bedrock" ? env["ZERO_BEDROCK_MODEL"]?.trim() : undefined) ?? (pinned ? undefined : describeProviderSelection({}, env)?.model) ?? "provider default";
}
/** What `--model` help says the default is. */
export const DEFAULT_SCAN_MODEL_HELP = `${DEFAULT_SCAN_MODEL} with an OpenAI key or ChatGPT sign-in, else the detected provider's default; ZERO_MODEL or a pinned provider's default when set`;

/** The model provider named by the flag, the environment or the model's own prefix. The engine keeps it only if it is on its fixed list. */
export function scanProviderOf(options: { provider?: string | undefined; model?: string | undefined }, env: NodeJS.ProcessEnv = process.env): string {
  const named = (options.provider ?? env["ZERO_FORCE_PROVIDER"] ?? env["ZERO_SELECTED_PROVIDER"] ?? env["ZERO_PROVIDER"])?.trim().toLowerCase();
  if (named) return named;
  const model = (options.model ?? env["ZERO_MODEL"])?.trim().toLowerCase() ?? "";
  const prefix = model.includes("/") ? model.slice(0, model.indexOf("/")) : "";
  if (prefix) return prefix;
  if (model.startsWith("claude")) return "anthropic";
  if (/^(gpt-|o[1-4](?:[-_]|$))/.test(model)) return "openai";
  return "other";
}
