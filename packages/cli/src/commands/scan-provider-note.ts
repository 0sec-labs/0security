import { describeProviderSelection, providerSelectionLine } from "@0/engine";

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
