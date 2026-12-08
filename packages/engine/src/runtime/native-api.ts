import type { RuntimeConfig } from "./types.js";
import { ApiRuntime, isApiRuntime } from "./api-runtime.js";
import type { PrivateWorkerRuntimeBinding } from "./providers/worker-binding.js";

export { ApiRuntime, isApiRuntime };
export type { ConsoleRuntime } from "./api-runtime.js";

/**
 * THE entry point for every API-key/OAuth runtime in the product. pi-ai
 * serves every route. `ZERO_RUNTIME` is a deprecated no-op (`legacy` warns once).
 * Constructing `PiAiRuntime` anywhere else is blocked by
 * `scripts/check-architecture.mjs`.
 */
export function createNativeApiRuntime(config: RuntimeConfig): ApiRuntime {
  return new ApiRuntime(config);
}

/** Rehydrate a worker-side runtime from a trusted private-pipe binding (bindings from the removed legacy runtime are served by pi-ai). */
export function runtimeFromPrivateWorkerBinding(binding: PrivateWorkerRuntimeBinding): ApiRuntime {
  return ApiRuntime.fromPrivateWorkerBinding(binding);
}
