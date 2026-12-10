import type { AccessProgramMetadata, RuntimeConfig } from "../types.js";
import type { ApiProvider, WireApi, parseCodexAzureConfig } from "./provider-config.js";
import type { ChatGptCodexAuthState } from "./codex-auth.js";
import type { ApiProviderConnection, FallbackEntry } from "./fallback.js";

/** Secret-bearing host IPC state. Never expose through public snapshots or logs. */
export interface PrivateWorkerRuntimeBinding {
  config: RuntimeConfig;
  env: Record<string, string>;
  provider: ApiProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  wireApi: WireApi;
  reasoningEffort?: string;
  azureConfig: ReturnType<typeof parseCodexAzureConfig>;
  serverCompactionTokens?: number;
  codexAuthState?: Omit<ChatGptCodexAuthState, "inflightRefresh">;
  fallbackChain: Array<FallbackEntry & { credentials?: ApiProviderConnection }>;
  fallbackIndex: number;
  identity: string;
  opencodeConversationId: string;
  accessProgramReceipt?: AccessProgramMetadata;
  /** "pi-ai" from the default pi runtime; "roder" from the opt-in experimental Roder runtime; absent or "legacy" in bindings stored by the removed legacy runtime (served by pi-ai). */
  runtimeKind?: "pi-ai" | "legacy" | "roder";
}
