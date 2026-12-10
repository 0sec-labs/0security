import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolveInvocation } from "./command-grammar.js";
import { homedir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { ensurePricingCatalogue, hasKnownPricing, homeStateDir, modelProvider } from "@0/engine/shared";
import { ANALYTICS_LEVEL_ENV, getSmolvmWorkbenchStatus, isAdmittedSmolvmWorkbench, isWorkbenchBrokerProvider, levelAtLeast, resolveAnalyticsLevel, createConsoleRuntime, createWorkbenchProviderBroker } from "@0/engine";
import type { SmolvmWorkbenchApprovedImage, SmolvmWorkbenchResult } from "@0/engine";
import { currentWorkbenchAssets } from "./workbench-assets.js";
import { mapWorkbenchCliArguments } from "./workbench-console-protocol.js";
import { configureWorkbenchFix } from "./workbench-fix-protocol.js";
import { runWorkbenchCli, runWorkbenchFixInference } from "./workbench-console-session.js";
import { remoteBackendClientId } from "./backend-client-mode.js";
import { PROVIDERS } from "./state/provider-status.js";
import { loadGlobalSettings, normalizeSettings, saveSettings } from "./state/settings.js";
import type { TuiSettings, WorkflowName } from "./state/settings.js";
import { enforceLinuxProfile } from "./linux-profile.js";
import { resolveTriageModel } from "./triage-model.js";
import { scanModelField } from "./commands/scan-provider-note.js";
import { FEEDBACK_OPT_OUT_ENV, submissionBlockedReason } from "./state/feedback.js";

// Windows has no POSIX permission bits (Node reports 0666), so the private-mode check only applies elsewhere.
const HAS_POSIX_PERMISSIONS = process.platform !== "win32";
const WORKBENCH_INNER_ARGUMENT = "--workbench-inner";

/** Only operator choices belong here; credentials are resolved for one launch. */
export interface WorkbenchConfig {
  schemaVersion: 1;
  image: string;
  imageDigest: string;
  stateRoot: string;
  /** Unset means the directory from which the operator invokes 0. */
  workspaceRoot?: string;
  providers: string[];
  github: boolean;
  cpus: number;
  memoryMb: number;
  storageGb: number;
  /** Host-only image-reference grants for brokered isolated container actions. */
  approvedImages?: SmolvmWorkbenchApprovedImage[];
  /**
   * Operator opt-in: the host broker may reach the configured model gateway on a loopback or private address.
   * The address still comes from host provider settings, never from the guest. Unset means public upstreams only.
   */
  allowLocalUpstream?: boolean;
}

export function workbenchConfigPath(home: string = process.env.HOME || homedir()): string {
  return join(homeStateDir(home), "workbench.json");
}

export function defaultWorkbenchStateRoot(home: string = process.env.HOME || homedir()): string {
  return join(homeStateDir(home), "workbench");
}

function positiveInteger(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= maximum;
}

export function isPinnedWorkbenchImageReference(value: unknown): value is string {
  return typeof value === "string"
    && /^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(value)
    && !value.slice(0, value.indexOf("@")).slice(value.lastIndexOf("/") + 1).includes(":");
}

export function normalizeWorkbenchConfig(raw: unknown): WorkbenchConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Invalid workbench operator choices.");
  const config = raw as Record<string, unknown>;
  if (config.github === true) throw new Error("GitHub credential forwarding is not supported by the isolated workbench. Revoke the GitHub grant before launch.");
  if (Array.isArray(config.providers) && config.providers.some(provider => !isWorkbenchBrokerProvider(provider))) {
    throw new Error("The isolated workbench supports only host-brokered provider grants listed by doctor workbench providers.");
  }
  const approvedImages: SmolvmWorkbenchApprovedImage[] = [];
  if (config.approvedImages !== undefined) {
    if (!Array.isArray(config.approvedImages)) throw new Error("Invalid workbench sandbox image catalog.");
    const references = new Set<string>();
    for (const rawImage of config.approvedImages) {
      if (typeof rawImage !== "object" || rawImage === null || Array.isArray(rawImage)) throw new Error("Invalid workbench sandbox image catalog.");
      const image = rawImage as Record<string, unknown>;
      if (!isPinnedWorkbenchImageReference(image.reference)
        || typeof image.archive !== "string" || !isAbsolute(image.archive)
        || typeof image.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(image.digest)
        || references.has(image.reference)) throw new Error("Sandbox image grants require unique immutable repository@sha256 references and approved local archives.");
      references.add(image.reference);
      approvedImages.push({ reference: image.reference, archive: image.archive, digest: image.digest });
    }
  }
  if (config.allowLocalUpstream !== undefined && typeof config.allowLocalUpstream !== "boolean") throw new Error("Invalid workbench operator choices.");
  if (config.schemaVersion !== 1 || typeof config.image !== "string" || !isAbsolute(config.image)
    || typeof config.imageDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(config.imageDigest)
    || typeof config.stateRoot !== "string" || !isAbsolute(config.stateRoot)
    || (config.workspaceRoot !== undefined && (typeof config.workspaceRoot !== "string" || !isAbsolute(config.workspaceRoot)))
    || !Array.isArray(config.providers) || config.providers.some((id) => typeof id !== "string" || !PROVIDERS.some((provider) => provider.id === id))
    || typeof config.github !== "boolean" || !positiveInteger(config.cpus, 64)
    || !positiveInteger(config.memoryMb, 262144) || !positiveInteger(config.storageGb, 1024)) {
    throw new Error("Invalid workbench operator choices.");
  }
  return {
    schemaVersion: 1,
    image: config.image,
    imageDigest: config.imageDigest,
    stateRoot: config.stateRoot,
    ...(config.workspaceRoot === undefined ? {} : { workspaceRoot: config.workspaceRoot as string }),
    providers: [...new Set(config.providers as string[])],
    github: config.github,
    cpus: config.cpus,
    memoryMb: config.memoryMb,
    storageGb: config.storageGb,
    ...(approvedImages.length ? { approvedImages } : {}),
    ...(config.allowLocalUpstream === true ? { allowLocalUpstream: true } : {}),
  };
}

export function loadWorkbenchConfig(home?: string): WorkbenchConfig | undefined {
  const file = workbenchConfigPath(home);
  if (!existsSync(file)) return undefined;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (HAS_POSIX_PERMISSIONS && (stat.mode & 0o077) !== 0) || (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Workbench configuration must be an operator-owned, private regular file (mode 0600).");
    }
    return normalizeWorkbenchConfig(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Workbench configuration must")) throw error;
    throw new Error(`Unreadable or invalid workbench configuration at ${file}. Repair the operator choices before setup or launch; no profile fallback is allowed.`);
  }
}

export function saveWorkbenchConfig(config: WorkbenchConfig, home?: string): void {
  const path = workbenchConfigPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(normalizeWorkbenchConfig(config), null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}


export function resolveWorkbenchGuestSettings(settings: TuiSettings, env: Readonly<NodeJS.ProcessEnv> = process.env): TuiSettings {
  const privacy: NodeJS.ProcessEnv = { [ANALYTICS_LEVEL_ENV]: env[ANALYTICS_LEVEL_ENV] ?? settings.analyticsLevel };
  for (const name of FEEDBACK_OPT_OUT_ENV) privacy[name] = env[name];
  const environmentLevel = resolveAnalyticsLevel(privacy);
  return normalizeSettings({
    ...settings,
    executionProfile: "local",
    updatePolicy: "off",
    analyticsLevel: levelAtLeast(environmentLevel, settings.analyticsLevel) ? settings.analyticsLevel : environmentLevel,
    diagnosticReporting: submissionBlockedReason(privacy) === "opt-out" ? "off" : settings.diagnosticReporting,
  });
}

/** The guest has the network. No environment variable turns it off. */
export function workbenchNetworkEnabled(): boolean {
  return true;
}

interface WorkbenchWorkflowArguments {
  workflow?: WorkflowName;
  targetIndex?: number;
  provider?: string;
  model?: string;
  triage?: string | boolean;
  engineReceipt?: string;
  retryPublication?: boolean;
  dryRun?: boolean;
}

export function workbenchTriageGrant(args: WorkbenchWorkflowArguments, provider: string, settings: Pick<TuiSettings, "triageModel">, env = process.env): string | undefined {
  if ((args.workflow !== "verify" && !(args.workflow === "scan" && args.triage !== undefined)) || args.engineReceipt || args.dryRun) return;
  const choice = resolveTriageModel({ flag: args.triage, setting: settings.triageModel, env });
  if (choice.kind !== "chosen") return;
  const selected = modelProvider(choice.model);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(choice.model) || !hasKnownPricing(choice.model)
    || (selected !== provider && !(selected === "openai" && (provider === "azure" || provider === "chatgpt-codex")))) {
    throw new Error("Choose a priced triage model on the workbench provider connection.");
  }
  return choice.model;
}

/** Read the broker selection with the guest command's option syntax. */
export async function workbenchWorkflowArguments(args: readonly string[]): Promise<WorkbenchWorkflowArguments> {
  const workflow = args[0] === "scan" ? "scan"
    : args[0] === "findings" && (args[1] === "verify" || args[1] === "fix") ? args[1] : undefined;
  if (!workflow) return {};
  const offset = workflow === "scan" ? 1 : 2;
  // A path may occur both as an option value and as the positional target.
  const candidates = new Map<string, number>();
  const marker = randomUUID();
  const operands = args.slice(offset).map((arg, index) => {
    if (workflow !== "scan" || (!isAbsolute(arg) && !(arg.startsWith("source:") && isAbsolute(arg.slice(7))))) return arg;
    const key = `${marker}-${index}`;
    candidates.set(key, index + offset);
    return key;
  });
  const [{ Command }, register] = await Promise.all([
    import("commander"),
    workflow === "scan" ? import("./commands/scan.js").then(module => module.registerScanCommand)
      : workflow === "verify" ? import("./commands/verify.js").then(module => module.registerVerifyCommand)
        : import("./commands/fix.js").then(module => module.registerFixCommand),
  ]);
  const parent = new Command();
  register(parent);
  // Parse syntax only. The guest evaluates option values and runs the command.
  const parser = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  for (const option of parent.commands[0]!.options) parser.option(option.flags);
  try {
    const { operands: parsed, unknown } = parser.parseOptions(operands);
    if (unknown.length) return { workflow };
    const { provider, model, live, triage, triageModel, engineReceipt, retryPublication, dryRun } = parser.opts<
      WorkbenchWorkflowArguments & { live?: string; triageModel?: string }
    >();
    if (workflow === "verify" && live !== undefined) return {};
    const original = (value: string | undefined) => value === undefined ? undefined : args[candidates.get(value) ?? -1] ?? value;
    const flag = workflow === "verify" ? triageModel : triage;
    return { workflow, targetIndex: candidates.get(parsed[0]!), provider: original(provider), model: original(model),
      ...(flag !== undefined ? { triage: typeof flag === "string" ? original(flag) : flag } : {}),
      ...(engineReceipt !== undefined ? { engineReceipt: original(engineReceipt) } : {}),
      ...(dryRun ? { dryRun } : {}),
      ...(retryPublication ? { retryPublication } : {}),
    };
  } catch {
    return { workflow };
  }
}

/** Leave admitted guest processes and explicitly local invocations in this process. */
export async function launchConfiguredWorkbench(args: readonly string[]): Promise<number | undefined> {
  const home = process.env.HOME || homedir();
  if (args[0] === WORKBENCH_INNER_ARGUMENT) {
    if (process.platform !== "linux" || !isAdmittedSmolvmWorkbench()) {
      throw new Error("Missing authenticated SmolVM broker admission; refusing internal invocation.");
    }
    process.argv = [process.argv[0]!, process.argv[1]!, ...args.slice(1)];
    return undefined;
  }
  // Child agents may invoke 0 without the private outer argv marker.
  if (process.platform === "linux" && isAdmittedSmolvmWorkbench()) return undefined;
  // The host management surface is deliberately available even after a failed VM launch.
  // Decide on the command that will run: `0 --headless` is `web`, `0 config doctor workbench` is `doctor workbench`.
  const command = resolveInvocation(args);
  if (["api", "config", "web", "doctor", "help", "--help", "-h", "--version", "-v"].some((name) => name === args[0] || name === command[0]) || args.length === 0) return undefined;
  if ((command[0] === "findings" && command[1] === "reports") || (command[0] === "doctor" && command[1] === "workbench")) return undefined;
  if (remoteBackendClientId(args)) return undefined;
  const hostSettings = loadGlobalSettings(home, { requireExecutionProfile: existsSync(workbenchConfigPath(home)) });
  if (hostSettings.executionProfile !== "smolvm") return undefined;
  // Linux KVM profile: the preflight, the guest for every verification lane, and the refusal of what it cannot cover.
  if (process.platform === "linux") { await enforceLinuxProfile(command); return undefined; }
  const config = loadWorkbenchConfig(home);
  if (!config) throw new Error("SmolVM profile is selected but no workbench is configured. Run 0security config doctor workbench setup --image <approved-archive>.");
  const workspaceRoot = realpathSync(config.workspaceRoot ?? process.cwd());
  if (!lstatSync(workspaceRoot).isDirectory()) throw new Error("The configured workbench workspace is not a directory.");
  const workflowArguments = await workbenchWorkflowArguments(args);
  const { workflow, provider: explicitProvider } = workflowArguments;
  if (workflow === "fix" && workflowArguments.retryPublication) {
    configureWorkbenchFix({ kind: "publication-retry", workspace: workspaceRoot });
    return undefined;
  }
  const status = await getSmolvmWorkbenchStatus({ stateRoot: config.stateRoot, image: config.image });
  if (!status.platformSupported || !status.runtimeReady || !status.imageApproved) {
    throw new Error(status.error ?? "SmolVM runtime or approved image is unavailable. Run 0security config doctor workbench setup; host fallback is refused.");
  }
  if (explicitProvider !== undefined && (!isWorkbenchBrokerProvider(explicitProvider) || !config.providers.includes(explicitProvider))) {
    throw new Error("Isolated CLI execution requires an explicitly granted brokered provider. Host fallback is refused.");
  }
  const modelIndex = args.findIndex(argument => argument === "--model" || argument === "-m");
  const modelArgument = modelIndex >= 0 ? args[modelIndex + 1] : args.find(argument => argument.startsWith("--model="))?.slice("--model=".length);
  const modelSelection = workflow
    ? scanModelField({ provider: explicitProvider, model: workflowArguments.model ?? hostSettings.workflows[workflow]?.model })
    : { model: modelArgument };
  const runtime = createConsoleRuntime({ provider: explicitProvider, ...modelSelection });
  const providerId = runtime.resolvedProvider();
  if (!isWorkbenchBrokerProvider(providerId) || !config.providers.includes(providerId)) throw new Error("Isolated CLI execution requires an explicitly granted brokered provider. Host fallback is refused.");
  const model = runtime.resolvedModel();
  const routing = runtime.modelSelection();
  await ensurePricingCatalogue();
  const triageModel = workbenchTriageGrant(workflowArguments, providerId, hostSettings);
  if (triageModel) (await import("./web/operator-services.js")).assertSelectionModelsEnabled({ providerId, model: triageModel });
  const route = runtime.workbenchBrokerRoute();
  const broker = createWorkbenchProviderBroker({ provider: providerId,
    models: [...new Set([model, ...(triageModel ? [triageModel] : []), ...Object.values(routing.agentModels).filter(value => value !== "auto")])],
    resolveCredentials: runtime.workbenchCredentialResolver(),
    baseUrl: route.baseUrl, wireApi: route.wireApi, allowLocalUpstream: config.allowLocalUpstream === true,
  });
  if (workflow === "fix") {
    configureWorkbenchFix({ kind: "proposal", workspace: workspaceRoot, async check(folder, commands, files, signal) {
      const { runWorkbenchFixChecks } = await import("./workbench-fix-checks.js");
      return runWorkbenchFixChecks(config, folder, commands, files, signal);
    }, async requestProposal(head, payloadDigest, signal, request) {
      let emptyWorkspace: string | undefined;
      try {
        emptyWorkspace = await mkdtemp("/tmp/0-workbench-fix-");
        const result = await runWorkbenchFixInference({
          workbench: { ...config, workspaceRoot: emptyWorkspace },
          selection: { provider: providerId, model },
          provider: { ...broker.grant, request: broker.request, close: broker.close },
          assets: currentWorkbenchAssets(), network: false,
          guestSettings: resolveWorkbenchGuestSettings(hostSettings),
        }, { ...request, head, payloadDigest, provider: providerId, model }, signal);
        const { output, payloadDigest: returnedDigest, ...receipt } = result;
        return { ...receipt, ...(output ? { proposal: { payloadDigest: returnedDigest, output } } : {}) };
      } catch (error) {
        const detail = error instanceof Error ? error.message.slice(0, 300) : "Unknown workbench error";
        return { failed: true, timedOut: signal.reason?.name === "TimeoutError", budgetExhausted: false, costUnknown: true,
          error: `The isolated Pi proposal did not return a complete receipt: ${detail}` };
      } finally {
        await broker.close();
        if (emptyWorkspace) await rm(emptyWorkspace, { recursive: true, force: true });
      }
    } });
    return undefined;
  }
  const network = workbenchNetworkEnabled();
  const controller = new AbortController();
  let signalCode: number | undefined;
  const interrupt = () => { signalCode = 130; controller.abort(); };
  const terminate = () => { signalCode = 143; controller.abort(); };
  const hangup = () => { signalCode = 129; controller.abort(); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  process.once("SIGHUP", hangup);
  let result: SmolvmWorkbenchResult;
  const sourceVerification = command[0] === "findings" && command[1] === "verify"
    && !args.some(arg => arg === "--live" || arg.startsWith("--live="));
  try {
    result = await runWorkbenchCli({
      workbench: config, selection: { provider: providerId, model, ...routing }, provider: { ...broker.grant, request: broker.request, close: broker.close },
      assets: currentWorkbenchAssets(), guestSettings: resolveWorkbenchGuestSettings(triageModel ? { ...hostSettings, triageModel } : hostSettings),
      network, args: mapWorkbenchCliArguments(args, workspaceRoot, workflowArguments.targetIndex), signal: controller.signal,
      sourceManifest: command[0] === "scan" || sourceVerification
        ? await (await import("./workbench-pinned-source.js")).captureWorkbenchSource(workspaceRoot, args, { sourceVerification }) : undefined,
      onStdout: (data) => process.stdout.write(data), onStderr: (data) => process.stderr.write(data),
    });
  } finally {
    await broker.close();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGHUP", hangup);
  }
  if (result.cleanupFailed) {
    process.stderr.write("[0] SmolVM cleanup could not be proven. Workbench admission/state is retained; host execution is refused.\n");
    return 125;
  }
  if (result.artifacts) process.stderr.write(`[0] Guest workspace and results saved at ${result.artifacts.directory}\n`);
  if (result.error) process.stderr.write(`[0] ${result.error}\n`);
  if (result.timedOut) return 124;
  return signalCode ?? result.exitCode ?? 125;
}

export function selectWorkbenchProfile(profile: "local" | "smolvm", home?: string): void {
  if (!saveSettings({ ...loadGlobalSettings(home), executionProfile: profile }, home)) throw new Error("Could not persist the operator execution profile.");
}

