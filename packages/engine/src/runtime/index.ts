export type {
  Runtime,
  RuntimeConfig,
  CyberAccessProgram,
  AccessProgramMetadata,
  RuntimeContext,
  RuntimeResult,
  RuntimeType,
  NativeRuntime,
  NativeMessage,
  NativeContentBlock,
  NativeToolDef,
  NativeRuntimeResult,
  NativeOutputCapCheckpoint,
} from "./types.js";
export { QuotaExhaustedError, OperatorAbortError, parseUsageLimitReached } from "./providers/retry.js";
export type { UsageLimitDetails } from "./providers/retry.js";
export { ProcessRuntime } from "./process.js";
export { CliNativeRuntime } from "./cli-native.js";
export { PiAiRuntime } from "./pi/index.js";
export { createNativeApiRuntime, runtimeFromPrivateWorkerBinding, ApiRuntime, isApiRuntime } from "./native-api.js";
export type { ConsoleRuntime } from "./native-api.js";
export {
  RUNTIME_REGISTRY,
  pickRuntimeForStage,
  detectAvailableRuntimes,
  getRuntimeInfo,
} from "./registry.js";

import type { RuntimeConfig, Runtime } from "./types.js";
import { removedRuntimeMessage } from "../shared/removed-runtimes.js";
import { ProcessRuntime } from "./process.js";
import { createNativeApiRuntime } from "./native-api.js";

export function createRuntime(config: RuntimeConfig): Runtime {
  switch (config.type) {
    case "api":
      // The factory picks pi-ai or the legacy adapter; both implement Runtime and NativeRuntime.
      return createNativeApiRuntime(config);
    case "claude":
    case "codex":
      return new ProcessRuntime(config);
    default:
      // `RuntimeType` no longer names these, but a raw `--runtime` string or a stored config can.
      throw new Error(removedRuntimeMessage(String(config.type)));
  }
}

export { captureSiwcConnection, listSiwcModels } from "./siwc-connection.js";
export type { SiwcConnection, SiwcModel } from "./siwc-connection.js";

export { validateCyberAccessProgram } from "./cyber-access-program.js";
