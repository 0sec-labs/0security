/**
 * Run a check command of `0 findings fix` in an offline SmolVM guest on a Linux KVM host (`--sandbox smolvm`).
 *
 * The guest gets a copy of the work tree without `.git`, mounted read-only and copied into the guest's scratch, no
 * network device, no host environment variables, and the operator-approved image (ZERO_SMOLVM_IMAGE, not a repository
 * choice). A problem with the host (no KVM, wrong image digest) is a failed check with the reason, never a pass and never
 * a run on the host. It cannot download dependencies: use a prepared image, or `--sandbox docker` with `--sandbox-setup`.
 */
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SmolvmRunner, smolvmLinuxConfigFromEnv, type ContainerRunner } from "@0/engine";
import type { SandboxResult } from "./fix-sandbox.js";

export async function runInSmolvmSandbox(cwd: string, command: string, label: string, options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal; runner?: ContainerRunner } = {}): Promise<SandboxResult> {
  const sandbox = label;
  if (options.signal?.aborted) return { command, code: 130, output: "Check cancelled.", sandbox };
  const scratch = mkdtempSync(join(tmpdir(), "0-fix-vm-"));
  try {
    cpSync(cwd, join(scratch, "work"), { recursive: true, verbatimSymlinks: true, filter: path => !/(^|[\\/])\.git$/.test(path) });
    const runner = options.runner ?? new SmolvmRunner(smolvmLinuxConfigFromEnv(options.env));
    const outcome = await runner.run({ dir: join(scratch, "work"), command, network: "none", timeoutMs: options.timeoutMs ?? 10 * 60 * 1000, signal: options.signal, limits: { memory: "4g", cpus: "2", storageSize: "4g" } });
    if (options.signal?.aborted) return { command, code: 130, output: "Check cancelled.", sandbox };
    if (outcome.infraError) return { command, code: 125, output: `The microVM sandbox could not run the check:\n${outcome.infraError}`, sandbox };
    if (outcome.timedOut) return { command, code: 124, output: `${outcome.output}\nStopped: the command did not finish in time.`, sandbox };
    return { command, code: outcome.exitCode ?? 1, output: outcome.output, sandbox };
  } catch (error) {
    if (options.signal?.aborted) return { command, code: 130, output: "Check cancelled.", sandbox };
    return { command, code: 1, output: `The sandbox could not be prepared: ${error instanceof Error ? error.message : String(error)}`, sandbox };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
