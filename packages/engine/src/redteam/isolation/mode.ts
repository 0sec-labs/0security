/**
 * Whether a red-team or eval campaign runs its agent in the engine sandbox or on the host. Sandboxed is the default wherever
 * a backend that can enforce the policy works (macOS Seatbelt, Linux bubblewrap). `--unsafe-no-isolation` is the explicit
 * opt-out, and the only way to run where neither works (inside a container, which is then the isolation; see the docs).
 */
import { detectSandbox, sandboxMode, type SandboxStatus } from "../../sandbox/backend.js";

export type IsolationMode = "sandbox" | "none";
export type IsolationBackend = "seatbelt" | "bwrap";
export type IsolationChoice =
  | { mode: "sandbox"; backend: IsolationBackend; backendPath: string }
  | { mode: "none"; reason: string };

export const UNSAFE_FLAG = "--unsafe-no-isolation";
export const CONTAINER_RECIPE_URL = "https://docs.0.security/ai-security/#run-in-a-container";

/** The backend a red-team run would use here, or why there is none. Windows' Job Object enforces no file or network rule, so it does not count. */
export function redteamSandboxAvailability(env: Readonly<Record<string, string | undefined>> = process.env, status?: SandboxStatus): { ok: true; backend: IsolationBackend; backendPath: string } | { ok: false; reason: string } {
  const m = sandboxMode(env);
  if (!m.ok) return { ok: false, reason: m.error };
  if (m.mode === "off") return { ok: false, reason: "ZERO_SANDBOX=off is set" };
  const s = status ?? detectSandbox(undefined, env);
  if (s.backend === "seatbelt" && s.seatbelt.path) return { ok: true, backend: "seatbelt", backendPath: s.seatbelt.path };
  if (s.backend === "bwrap" && s.bwrap.path) return { ok: true, backend: "bwrap", backendPath: s.bwrap.path };
  if (s.backend === "windows") return { ok: false, reason: "the Windows Job Object cannot keep the agent away from files or the network" };
  return { ok: false, reason: s.reason || `no sandbox backend for ${s.platform}` };
}

/** True when a campaign here starts without `--unsafe-no-isolation` (the console and `redteam mcp` stop asking for it). */
export const redteamSandboxAvailable = (env: Readonly<Record<string, string | undefined>> = process.env, status?: SandboxStatus): boolean => redteamSandboxAvailability(env, status).ok;

export function chooseIsolation(input: { unsafeNoIsolation?: boolean; env?: Readonly<Record<string, string | undefined>>; status?: SandboxStatus }): { ok: true; choice: IsolationChoice } | { ok: false; error: string } {
  if (input.unsafeNoIsolation) return { ok: true, choice: { mode: "none", reason: `${UNSAFE_FLAG} was given` } };
  const a = redteamSandboxAvailability(input.env ?? process.env, input.status);
  if (a.ok) return { ok: true, choice: { mode: "sandbox", backend: a.backend, backendPath: a.backendPath } };
  return {
    ok: false,
    error: `No sandbox is available on this host (${a.reason}), so the agent would run with this user's access. Install bubblewrap (Linux; on Ubuntu 24.04 also allow unprivileged user namespaces), or run inside a throwaway container or VM and pass ${UNSAFE_FLAG} there (recipe: ${CONTAINER_RECIPE_URL}).`,
  };
}
