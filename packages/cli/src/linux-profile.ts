/**
 * The Linux microVM profile at the CLI boundary (executionProfile `smolvm` on a Linux KVM host).
 *
 * Operator-only: the profile is read from the operator's global settings and the guest image from the operator's
 * environment. Project settings cannot select it, weaken it or turn it off (see state/settings.ts).
 *
 * Covered: one-shot, offline programs in a guest for verification (executed PoC, thread verification, `findings
 * reproduce`, `findings fix --sandbox smolvm`). Not covered: the agent loop itself. Interactive sessions, scans and
 * Sentinel agent runs would execute tools on the host, so under this profile they are refused, never run unisolated.
 */
import { assertSmolvmLinuxReady, smolvmLinuxConfigFromEnv, type SmolvmLinuxProbes } from "@0/engine";

export const LINUX_PROFILE_SCOPE =
  "The Linux microVM profile isolates one-shot offline verification (executed PoC, thread verification, findings reproduce, findings fix --sandbox smolvm). "
  + "It does not yet run the agent's own shell and tools in the guest, so interactive sessions, scans and Sentinel agent runs are refused instead of running on this host. "
  + "Select the local profile for them (0security config doctor workbench disable) and set ZERO_SANDBOX_BACKEND=smolvm to keep verification in a guest.";

/** Commands that execute nothing on the host and only drive the guest runner. */
export function linuxProfileAllowsCommand(command: readonly string[]): boolean {
  return command[0] === "findings" && command[1] === "reproduce";
}

/**
 * Throws unless the host meets the profile AND the command is one the guest can cover. Never runs anything.
 * Makes every verification lane of this process use the guest; the operator profile wins over a different value in the environment.
 */
export async function enforceLinuxProfile(command: readonly string[], env: NodeJS.ProcessEnv = process.env, probes?: SmolvmLinuxProbes): Promise<void> {
  env.ZERO_SANDBOX_BACKEND = "smolvm";
  await assertSmolvmLinuxReady(smolvmLinuxConfigFromEnv(env), probes);
  if (!linuxProfileAllowsCommand(command)) throw new Error(LINUX_PROFILE_SCOPE);
}
