/**
 * ContainerRunner adapter for the Linux microVM profile. One step runs in one offline, non-root SmolVM guest.
 *
 * What it gives: a KVM boundary, no network device, a read-only mount of the snapshot, a copy of it in the guest's
 * writable scratch, memory/CPU/time/output caps, and a host that is never used as a fallback. What it does not give:
 * the request's `image` is ignored (the guest image is the operator-approved archive), `setup` and
 * `network: "allowed"` are refused (offline only), and the guest root is not read-only (the overlay is writable).
 */
import { runSmolvm, smolvmLaunchArgs, type SmolvmExecutionOptions, type SmolvmExecutionResult } from "./smolvm.js";
import { preflightSmolvmLinux, smolvmLinuxRefusal, type SmolvmLinuxConfig, type SmolvmLinuxPreflight, type SmolvmLinuxProbes } from "./smolvm-linux-profile.js";
import type { ContainerRunner, Probe, StepOutcome, StepRequest } from "../verifier/port.js";

export const SMOLVM_INPUT_MOUNT = "/in";
export const SMOLVM_WORKDIR = "/tmp/app";
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const GUARD = `[ -e ${SMOLVM_INPUT_MOUNT} ] && mkdir -p ${SMOLVM_WORKDIR} && cp -R ${SMOLVM_INPUT_MOUNT}/. ${SMOLVM_WORKDIR}/ || { echo "The snapshot is not visible inside the guest." >&2; exit 125; }; cd ${SMOLVM_WORKDIR} && exec /bin/sh -c "$0"`;

/** `512m` or `2g` to MiB. Anything else falls back to the default. */
export function memoryMbFromLimit(limit: string | undefined, fallback = 512): number {
  const match = /^(\d+)([mg])$/i.exec(limit ?? "");
  if (!match) return fallback;
  const mb = Number(match[1]) * (match[2]!.toLowerCase() === "g" ? 1024 : 1);
  return Math.min(16384, Math.max(32, mb));
}

/** The launcher options for one step. Pure: builds arguments, starts nothing. */
export function smolvmStepOptions(request: StepRequest, config: Required<Pick<SmolvmLinuxConfig, "imageArchive" | "imageDigest">> & SmolvmLinuxConfig): SmolvmExecutionOptions {
  const cpus = Math.min(16, Math.max(1, Math.ceil(Number(request.limits?.cpus) || 1)));
  const storageMb = memoryMbFromLimit(request.limits?.storageSize, 1024);
  return {
    imageArchive: config.imageArchive, imageDigest: config.imageDigest,
    ...(config.binary ? { binary: config.binary } : {}),
    // The command travels as an argument ($0 of the guest shell); the host never parses it.
    command: ["/bin/sh", "-c", GUARD, request.command],
    mounts: [{ source: request.dir, target: SMOLVM_INPUT_MOUNT }],
    timeoutMs: Math.min(600_000, Math.max(100, request.timeoutMs)),
    memoryMb: memoryMbFromLimit(request.limits?.memory), cpus,
    storageGb: Math.min(64, Math.max(1, Math.ceil(storageMb / 1024) + 3)),
    maxOutputBytes: MAX_OUTPUT_BYTES,
    ...(request.signal ? { signal: request.signal } : {}),
  };
}

/** The argv `runSmolvm` would pass to setpriv, for tests and diagnostics. */
export function smolvmStepArgv(request: StepRequest, config: Required<Pick<SmolvmLinuxConfig, "imageArchive" | "imageDigest">> & SmolvmLinuxConfig): string[] {
  const options = smolvmStepOptions(request, config);
  return smolvmLaunchArgs({ binary: options.binary ?? "smolvm", archive: "<archive>", cpus: options.cpus, memoryMb: options.memoryMb, storageGb: options.storageGb, mounts: options.mounts ?? [], command: options.command });
}

export interface SmolvmRunnerDeps {
  probes?: SmolvmLinuxProbes;
  /** Test seam for the launcher. Defaults to the real `runSmolvm`. */
  launch?: (options: SmolvmExecutionOptions) => Promise<SmolvmExecutionResult>;
}

export class SmolvmRunner implements ContainerRunner {
  /** The port has no separate value for a microVM; a guest is the stronger form of "container". */
  readonly isolation = "container" as const;
  #ready: Promise<SmolvmLinuxPreflight> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: SmolvmLinuxConfig, private readonly deps: SmolvmRunnerDeps = {}) {}

  /** Cached after a pass so a many-step verification hashes the archive once. A failure is retried next time. */
  #preflight(): Promise<SmolvmLinuxPreflight> {
    this.#ready ??= preflightSmolvmLinux(this.config, this.deps.probes).then((result) => { if (!result.ok) this.#ready = undefined; return result; });
    return this.#ready;
  }

  async probe(): Promise<Probe> {
    const result = await this.#preflight();
    return result.ok ? { ok: true, runtime: `smolvm microVM (${this.config.imageDigest})` } : { ok: false, reason: smolvmLinuxRefusal(result) };
  }

  async run(request: StepRequest): Promise<StepOutcome> {
    const refuse = (infraError: string): StepOutcome => ({ exitCode: null, output: "", timedOut: false, durationMs: 0, infraError });
    if (request.network !== "none") return refuse("The Linux microVM profile is offline only: a step that needs the network is refused, not run elsewhere.");
    if (request.setup) return refuse("The Linux microVM profile is offline only: a setup step that needs the network is refused, not run elsewhere.");
    const result = await this.#preflight();
    if (!result.ok) return refuse(smolvmLinuxRefusal(result));
    const options = smolvmStepOptions(request, this.config as Required<Pick<SmolvmLinuxConfig, "imageArchive" | "imageDigest">>);
    // One guest at a time: the launcher state and the host's memory are sized for one.
    const turn = this.#queue.then(() => (this.deps.launch ?? runSmolvm)(options));
    this.#queue = turn.catch(() => undefined);
    const outcome = await turn.catch((error: unknown): SmolvmExecutionResult => ({ exitCode: null, stdout: "", stderr: "", durationMs: 0, timedOut: false, error: error instanceof Error ? error.message : String(error) }));
    const infra = outcome.cleanupFailed || (!outcome.timedOut && outcome.exitCode === null) ? outcome.error ?? "the guest did not report an exit code" : undefined;
    return {
      exitCode: outcome.exitCode, output: `${outcome.stdout}${outcome.stderr}`, timedOut: outcome.timedOut, durationMs: outcome.durationMs,
      ...(infra ? { infraError: infra } : {}),
    };
  }
}

/** A runner that refuses everything, for a backend name the operator mistyped: never a silent fallback to Docker or the host. */
export class RefusingRunner implements ContainerRunner {
  readonly isolation = "container" as const;
  constructor(private readonly reason: string) {}
  async probe(): Promise<Probe> { return { ok: false, reason: this.reason }; }
  async run(): Promise<StepOutcome> { return { exitCode: null, output: "", timedOut: false, durationMs: 0, infraError: this.reason }; }
}
