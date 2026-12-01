import { describeProviderSelection, providerSelectionLine } from "@0/engine";

/** One line at scan start: which model provider and model the scan will use, and why. A selection the engine rejects is reported by the engine, so nothing is printed then. */
export function announceProvider(
  options: { provider?: string | undefined; model?: string | undefined },
  deps: { err: (text: string) => void },
  defaultModel: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const note = describeProviderSelection({ provider: options.provider, model: options.model ?? defaultModel }, env);
    if (note) deps.err(providerSelectionLine(note));
  } catch { /* a note about the provider never changes how a scan runs */ }
}
