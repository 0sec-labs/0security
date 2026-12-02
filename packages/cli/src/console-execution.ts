import { existsSync, realpathSync } from "node:fs";
import { createWorkbenchProviderBroker, isAdmittedSmolvmWorkbench, isWorkbenchBrokerProvider } from "@0/engine";
import type { ConsoleRuntime, ConsoleSession, ConsoleSessionConfig } from "@0/engine";
import { findingSchema, type ConsoleExecutionSnapshot, type Finding } from "@0/engine/shared";
import { osecDB } from "@0/engine/storage";
import { randomUUID } from "node:crypto";
import { currentWorkbenchAssets } from "./workbench-assets.js";
import { LINUX_PROFILE_SCOPE } from "./linux-profile.js";
import { loadGlobalSettings } from "./state/settings.js";
import { loadWorkbenchConfig, workbenchConfigPath, workbenchNetworkEnabled, resolveWorkbenchGuestSettings } from "./workbench.js";
import { createWorkbenchConsoleSession } from "./workbench-console-session.js";

export interface ConsoleExecutionOptions {
  homeDir?: string;
  dbPath?: string;
  workspaceRoot?: string;
  /** Trusted host/test asset selection; never read from browser or guest input. */
  assets?: { cliDist: string; dependencies?: string };
  onExecution?: (execution: ConsoleExecutionSnapshot) => void;
  /** Tests only. The host platform decides between the macOS workbench and the Linux microVM profile. */
  platform?: string;
}

/** Host UI selection is independent of model/provider selection and guest admission. */
export function consoleExecutionProfile(homeDir?: string): "local" | "smolvm" {
  if (process.platform === "linux" && isAdmittedSmolvmWorkbench()) return "local";
  return loadGlobalSettings(homeDir, { requireExecutionProfile: existsSync(workbenchConfigPath(homeDir)) }).executionProfile;
}

/** All interactive frontends cross the same execution boundary before opening host tool resources. */
export function createIsolatedConsoleSession(
  config: Omit<ConsoleSessionConfig, "db">,
  options: ConsoleExecutionOptions = {},
): ConsoleSession | undefined {
  if (consoleExecutionProfile(options.homeDir) !== "smolvm") return undefined;
  // Linux KVM profile: the guest cannot host the agent yet. Refuse; never run its tools on the host.
  if ((options.platform ?? process.platform) === "linux") throw new Error(LINUX_PROFILE_SCOPE);
  const workbench = loadWorkbenchConfig(options.homeDir);
  if (!workbench) throw new Error("SmolVM is selected but no workbench is configured. Run 0security config doctor workbench setup --image <approved archive>. Host fallback is refused.");
  const requestedWorkspace = options.workspaceRoot ?? config.workspaceRoot;
  if (workbench.workspaceRoot && requestedWorkspace && realpathSync(workbench.workspaceRoot) !== realpathSync(requestedWorkspace)) throw new Error("This chat folder differs from the configured SmolVM workspace grant. Start a chat in the granted folder or explicitly reconfigure the workbench before execution.");
  if (config.mcpHost) throw new Error("Host MCP resources cannot be forwarded into SmolVM. Configure tools inside the approved guest image.");
  const runtime = config.runtime as Partial<ConsoleRuntime>;
  const provider = runtime.resolvedProvider?.();
  const model = runtime.resolvedModel?.() ?? config.costModel;
  if (!provider || !isWorkbenchBrokerProvider(provider) || !model) throw new Error("The isolated console requires a brokered provider and an explicit resolved model. Host fallback is refused.");
  if (!workbench.providers.includes(provider)) throw new Error("The selected provider is not granted to this workbench. Configure an explicit host-brokered provider grant.");
  const routing = runtime.modelSelection?.();
  const models = [...new Set([model, ...Object.values(routing?.agentModels ?? {}).filter(value => value !== "auto")])];
  if (!runtime.workbenchCredentialResolver || !runtime.workbenchBrokerRoute) throw new Error("The selected runtime cannot bind its account to the host provider broker.");
  const route = runtime.workbenchBrokerRoute();
  const broker = createWorkbenchProviderBroker({ provider, models, resolveCredentials: runtime.workbenchCredentialResolver(), baseUrl: route.baseUrl, wireApi: route.wireApi, allowLocalUpstream: workbench.allowLocalUpstream === true });
  const { runtime: _runtime, ...guestConfig } = config;
  const approvedWorkspace = realpathSync(workbench.workspaceRoot ?? options.workspaceRoot ?? config.workspaceRoot ?? process.cwd());
  const scanId = config.scanId ?? `console-${randomUUID()}`;
  try {
    return createWorkbenchConsoleSession({
      config: { ...guestConfig, scanId, workspaceRoot: approvedWorkspace },
      workbench,
      selection: { provider, model, contextWindowTokens: config.contextWindowTokens, ...routing },
      provider: { ...broker.grant, request: broker.request, close: broker.close },
      assets: options.assets ?? currentWorkbenchAssets(), guestSettings: resolveWorkbenchGuestSettings(loadGlobalSettings(options.homeDir)),
      network: workbenchNetworkEnabled(),
      onExecution: options.onExecution,
      onFindings: (findings, completion) => {
        // No host store is opened until the VM has stopped and native teardown is proven.
        const validated = findings.map(finding => findingSchema.parse(finding) as Finding);
        const db = new osecDB(options.dbPath);
        try {
          if (!db.getScan(scanId)) db.createScan({ target: "", depth: "default", format: "terminal", runtime: "api" }, scanId);
          for (const finding of validated) db.saveFinding(scanId, finding);
          if (!completion?.outcome || completion.outcome.stopReason === "error") db.failScan(scanId, completion?.outcome?.error ?? "Guest turn ended before a complete outcome was saved");
          else db.completeScan(scanId, { source: "console", execution: "smolvm", stopReason: completion.outcome.stopReason });
        } finally { db.close(); }
      },
    });
  } catch (error) {
    void broker.close();
    throw error;
  }
}
