/**
 * Runs script workers inside the OS sandbox the extensions use (macOS Seatbelt or Linux bubblewrap): no network, no programs beyond
 * the interpreter, read-only access to the script's folder and the system, writes only to a scratch folder. A `script` assertion uses
 * it by default, so it needs no --unsafe-no-isolation where a sandbox works. Where none works the caller keeps the opt-in gate.
 */
import { detectSandbox, planSandbox, sandboxMode, whichIn, type SandboxStatus } from "../../sandbox/backend.js";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { DEFAULT_DECL } from "../../sandbox/policy.js";
import type { ScriptRuntime } from "./interpreter.js";
import type { ScriptLaunch } from "./worker.js";

export type ScriptSandboxSupport = { ok: true; backend: "seatbelt" | "bwrap" } | { ok: false; reason: string };

/** Whether script workers can run sandboxed here. Only Seatbelt and bubblewrap count: they enforce no network and the file limits. */
export function scriptSandboxSupport(env: Readonly<Record<string, string | undefined>> = process.env, status?: SandboxStatus): ScriptSandboxSupport {
  const mode = sandboxMode(env);
  if (!mode.ok) return { ok: false, reason: mode.error };
  if (mode.mode === "off") return { ok: false, reason: "ZERO_SANDBOX=off" };
  const detected = status ?? detectSandbox(undefined, env);
  if (detected.backend === "seatbelt" || detected.backend === "bwrap") return { ok: true, backend: detected.backend };
  if (detected.backend === "windows") return { ok: false, reason: "the Windows Job Object cannot block the network or file reads" };
  return { ok: false, reason: detected.reason || "no sandbox backend is available" };
}

/**
 * A launcher that wraps the interpreter in the sandbox, with `root` as the only readable folder outside the system. It never falls
 * back to an unsandboxed start: anything other than a sandboxed plan is an error.
 */
export function sandboxLauncher(root: string, runtime: ScriptRuntime, env: Readonly<Record<string, string | undefined>> = process.env, status?: SandboxStatus): ScriptLaunch {
  // Only the script's own interpreter may start. Node's permission layer is added for node; for Python it does not apply (and
  // `python -c` is otherwise refused because it could start node, which the OS sandbox here already forbids).
  const interpreters = runtime === "node" ? ["node"] : runtime === "ruby" ? ["ruby"] : ["python3", "python"];
  const planEnv = runtime !== "node" ? { ...env, ZERO_SANDBOX_NODE_PERMISSION: "off" } : env;
  return command => {
    const program = runtime === "python" ? frameworkPython(command.command, command.env["PATH"] ?? "") ?? command.command : command.command;
    const inHome = interpreterInHome(program, command.env["PATH"] ?? "");
    if (inHome && runtime === "ruby") throw new Error("Put a system Ruby interpreter outside the home directory first on PATH for sandboxed checks.");
    if (inHome) throw new Error(`the ${runtime === "node" ? "node" : "Python"} interpreter ${inHome} is inside your home folder, which the sandbox hides. ${runtime === "node" ? "Put a system node (for example from a package manager) first on PATH" : "Set the check's python option or PYTHON to a system interpreter such as /usr/bin/python3 or /opt/homebrew/bin/python3"}, or pass --unsafe-no-isolation to run without the sandbox`);
    const plan = planSandbox({ decl: DEFAULT_DECL, extensionDir: root, workspace: null, argv: [program, ...command.args], interpreters, env: command.env, cwd: command.cwd, label: "the script check" }, { env: planEnv, ...(status ? { status } : {}) });
    if (plan.kind === "refused") throw new Error(plan.error);
    if (plan.kind === "unsandboxed") throw new Error(`the script check was not started because it would run without a sandbox (${plan.status})`);
    return { command: plan.file, args: plan.args, cwd: plan.cwd, env: plan.env, cleanup: plan.cleanup };
  };
}

/**
 * A macOS framework Python (python.org, Homebrew) is a small `bin/python3` that starts `Resources/Python.app/.../Python`, a second
 * program the sandbox would refuse. Start that program directly instead; it is the same interpreter.
 */
export function frameworkPython(command: string, pathEnv: string): string | undefined {
  const found = isAbsolute(command) ? command : whichIn(command, pathEnv);
  if (!found) return undefined;
  let real: string;
  try { real = realpathSync(found); } catch { return undefined; }
  const match = /^(.*\/Python\.framework\/Versions\/[^/]+)\/bin\/python[\d.]*$/.exec(real);
  if (!match) return undefined;
  const app = join(match[1]!, "Resources", "Python.app", "Contents", "MacOS", "Python");
  return existsSync(app) ? app : undefined;
}

/** The interpreter's real path when it lives below the home folder (an nvm node, a virtualenv Python), where the sandbox cannot start it. */
function interpreterInHome(command: string, pathEnv: string): string | undefined {
  const found = isAbsolute(command) ? command : whichIn(command, pathEnv);
  if (!found) return undefined;
  let real: string, home: string;
  try { real = realpathSync(found); home = realpathSync(homedir()); } catch { return undefined; }
  return [found, real].some(p => p.startsWith(home + sep)) ? found : undefined;
}
