/** Finds the interpreter for a script runtime. Python: the configured value, else $PYTHON, else python3, python, `py -3`. A candidate must really run Python 3, which also skips the Windows Store stubs. */
import { execFile } from "node:child_process";

export type ScriptRuntime = "python" | "node" | "ruby";
export interface Interpreter { command: string; args: string[] }

const probe = (candidate: Interpreter, probeArgs: string[], env: NodeJS.ProcessEnv): Promise<string | undefined> => new Promise(resolve => {
  try { execFile(candidate.command, [...candidate.args, ...probeArgs], { timeout: 8000, env, windowsHide: true, maxBuffer: 64 * 1024 }, (error, stdout) => resolve(error ? undefined : String(stdout))); }
  catch { resolve(undefined); }
});

const cache = new Map<string, Promise<Interpreter>>();

/** Splits "py -3" into a command and arguments; a quoted or spaced path should be set through $PYTHON without arguments. */
const parseCandidate = (value: string): Interpreter => {
  const trimmed = value.trim();
  if (trimmed.includes(" ") && !/[\\/]/.test(trimmed)) { const [command, ...args] = trimmed.split(/\s+/); return { command: command!, args }; }
  return { command: trimmed, args: [] };
};

export async function resolveInterpreter(runtime: ScriptRuntime, options: { configured?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Interpreter> {
  const env = options.env ?? process.env;
  const key = `${runtime}\0${options.configured ?? ""}\0${env["PYTHON"] ?? ""}\0${env["PATH"] ?? ""}`;
  let found = cache.get(key);
  if (!found) {
    found = find(runtime, options.configured, env);
    cache.set(key, found);
    found.catch(() => cache.delete(key));
  }
  return found;
}

async function find(runtime: ScriptRuntime, configured: string | undefined, env: NodeJS.ProcessEnv): Promise<Interpreter> {
  if (runtime === "ruby") {
    const ruby = { command: "ruby", args: ["--disable-gems"] };
    if (await probe(ruby, ["--version"], { PATH: env["PATH"] })) return ruby;
    throw new Error("Ruby was not found on PATH, so the verifier cannot run");
  }
  if (runtime === "node") {
    const node = { command: "node", args: [] as string[] };
    if (await probe(node, ["--version"], { ...env })) return node;
    if (process.release?.name === "node") return { command: process.execPath, args: [] };
    throw new Error("node was not found on PATH, so a JavaScript script cannot run");
  }
  const explicit = configured?.trim() || env["PYTHON"]?.trim();
  const candidates = explicit ? [parseCandidate(explicit)] : [{ command: "python3", args: [] }, { command: "python", args: [] }, { command: "py", args: ["-3"] }];
  for (const candidate of candidates) {
    const out = await probe(candidate, ["-c", "import sys;print(sys.version_info[0])"], { ...env });
    if (out?.trim() === "3") return candidate;
  }
  throw new Error(explicit ? `the Python interpreter '${explicit.slice(0, 80)}' did not run Python 3` : "no Python 3 interpreter was found (tried python3, python, py -3); set PYTHON or the script's python option");
}
