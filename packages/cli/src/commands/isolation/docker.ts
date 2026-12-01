/**
 * The only place that starts the docker CLI. Everything else takes a `DockerRunner`, so tests can inject a fake and assert the exact
 * arguments. The runner never goes through a shell: arguments are an array, and the environment handed to the docker CLI is a short
 * allowlist plus the variables the user named with --env (which docker reads from its own environment, so values never appear on a
 * command line).
 */
import { spawn } from "node:child_process";
import type { ChatChild } from "@0/engine";

export interface DockerResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export interface DockerCallOptions { env?: Record<string, string>; timeoutMs?: number }
export interface DockerRunner {
  /** Runs `docker <args>` to completion and returns what it printed (clipped). */
  exec(args: readonly string[], options?: DockerCallOptions): Promise<DockerResult>;
  /** Starts `docker <args>` and leaves its stdio to the caller; the child leads its own process group. */
  spawn(args: readonly string[], options?: DockerCallOptions): ChatChild;
}

const OUTPUT_CAP = 64 * 1024;
const PASS = /^(PATH|HOME|USER|LOGNAME|TMPDIR|LANG|LC_[A-Z_]+|DOCKER_[A-Z_]+|XDG_[A-Z_]+|SSH_AUTH_SOCK|SSH_AGENT_PID)$/;

/** What the docker CLI itself needs to find its daemon and config; nothing else from this process's environment. */
export function dockerCliEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined && PASS.test(name)) out[name] = value;
  return { ...out, ...extra };
}

export function createDockerRunner(env: NodeJS.ProcessEnv = process.env, bin = "docker"): DockerRunner {
  return {
    exec: (args, options = {}) => new Promise(done => {
      let stdout = ""; let stderr = ""; let timedOut = false; let finished = false;
      let child;
      const finish = (code: number | null) => { if (finished) return; finished = true; clearTimeout(timer); done({ code, stdout, stderr, timedOut }); };
      try { child = spawn(bin, [...args], { env: dockerCliEnv(env, options.env), stdio: ["ignore", "pipe", "pipe"] }); }
      catch (error) { done({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false }); return; }
      const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, options.timeoutMs ?? 60_000);
      child.stdout.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString("utf8")).slice(0, OUTPUT_CAP); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(0, OUTPUT_CAP); });
      child.on("error", error => { stderr += error.message; finish(null); });
      child.on("close", code => { finish(code); });
    }),
    spawn: (args, options = {}) => spawn(bin, [...args], { env: dockerCliEnv(env, options.env), detached: true, stdio: ["pipe", "pipe", "pipe"] }) as unknown as ChatChild,
  };
}
