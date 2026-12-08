/** `redteam list providers`: the provider ids a `kind: chat` target accepts as `provider:`. Reads the built-in registry; no network. */
import { PROVIDERS, PROVIDERS_VERIFIED, providerHost } from "@0/engine";

export function providerRows(): Record<string, unknown>[] {
  return PROVIDERS.map(provider => ({
    id: provider.id, label: provider.label, kind: provider.kind, host: providerHost(provider), baseUrl: provider.defaultBaseUrl,
    local: provider.loopback, endpointEnv: provider.endpointEnv ?? null, modelEnv: provider.defaultModelEnv, apiKeyEnv: provider.apiKeyEnv,
    docs: provider.docs, verified: PROVIDERS_VERIFIED, notes: provider.notes,
  }));
}

export function formatProviders(rows: Record<string, unknown>[]): { header: string[]; cells: (row: Record<string, unknown>) => string[] } {
  return { header: ["ID", "LABEL", "KIND", "HOST", "DOCS"], cells: row => [row["id"], row["label"], row["kind"], row["host"], row["docs"]] as string[] };
}
