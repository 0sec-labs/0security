interface ApiRuntimeAvailability {
  configured: boolean;
  valid: boolean;
  providerLabel: string;
  error?: string;
}

export interface RuntimeAvailability {
  hasApiKey: boolean;
  availableRuntimes: string[];
  apiRuntime: ApiRuntimeAvailability;
}

export async function getRuntimeAvailability(model?: string): Promise<RuntimeAvailability> {
  const { detectAvailableRuntimes, createNativeApiRuntime } = await import("@0/engine");
  const apiRuntimeDiagnostics = createNativeApiRuntime({ type: "api", timeout: 5_000, ...(model ? { model } : {}) }).getConfigurationDiagnostics();
  const hasApiKey = apiRuntimeDiagnostics.valid;
  const availableRuntimes = [...(await detectAvailableRuntimes())];

  return {
    hasApiKey,
    availableRuntimes,
    apiRuntime: {
      configured: apiRuntimeDiagnostics.reason !== "missing_key",
      valid: apiRuntimeDiagnostics.valid,
      providerLabel: apiRuntimeDiagnostics.providerLabel,
      error: apiRuntimeDiagnostics.fatalError,
    },
  };
}
