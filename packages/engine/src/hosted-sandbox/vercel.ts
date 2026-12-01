import { Writable } from "node:stream";
import { HOSTED_SANDBOX_NETWORK_NOTES } from "./types.js";
import type { HostedSandbox, HostedSandboxCreateOptions, HostedSandboxExecRequest, HostedSandboxExecResult, HostedSandboxProvider } from "./types.js";

/**
 * Vercel Sandbox adapter over the official `@vercel/sandbox` SDK. Vercel documents the SDK
 * (https://vercel.com/docs/vercel-sandbox/sdk-reference) but no REST API, so there is no REST fallback here. The SDK is
 * not a dependency of 0: the operator installs it where 0 runs, and it is loaded only when this provider is used.
 * Network: `networkPolicy: "deny-all"` is documented as "Denies all outbound network access, including DNS"
 * (https://vercel.com/docs/vercel-sandbox/concepts/firewall). `persistent: false` stops Vercel from snapshotting the
 * filesystem (and so the uploaded workspace) when the sandbox stops.
 */
interface VercelCommandFinished { exitCode: number | null; stdout?(): Promise<string>; stderr?(): Promise<string> }
interface VercelSandbox {
  runCommand(params: { cmd: string; args?: string[]; signal?: AbortSignal; timeoutMs?: number; stdout?: Writable; stderr?: Writable }): Promise<VercelCommandFinished>;
  writeFiles(files: { path: string; content: Uint8Array }[], opts?: { signal?: AbortSignal }): Promise<void>;
  readFileToBuffer(file: { path: string }, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  stop(opts?: { signal?: AbortSignal }): Promise<unknown>;
  readonly name?: string;
}
export interface VercelSdk {
  Sandbox: { create(options: Record<string, unknown>): Promise<VercelSandbox> };
}

export interface VercelOptions {
  /** Vercel access token. Used for SDK authentication on this host only; never written into the sandbox. */
  token: string;
  teamId: string;
  projectId: string;
  image?: string;
  /** Injected in tests. Defaults to importing `@vercel/sandbox`. */
  loadSdk?: () => Promise<VercelSdk>;
}

const OUTPUT_CAP = 1024 * 1024;

/** A sink that keeps at most `cap` bytes and drops the rest as it arrives, so a flood is never buffered by 0. */
class CappedSink extends Writable {
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  truncated = false;
  constructor(readonly cap: number) { super(); }
  override _write(chunk: Buffer | string, encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
    const room = this.cap - this.#kept;
    if (room > 0) { const part = buffer.subarray(0, room); this.#chunks.push(Buffer.from(part)); this.#kept += part.length; }
    if (buffer.length > room) this.truncated = true;
    done();
  }
  text(): string { return Buffer.concat(this.#chunks).toString("utf8"); }
}
const SDK_MODULE = "@vercel/sandbox";

async function defaultLoadSdk(): Promise<VercelSdk> {
  try {
    return await import(/* @vite-ignore */ SDK_MODULE) as VercelSdk;
  } catch {
    throw new Error("The Vercel provider needs the official @vercel/sandbox package. Install it where 0 runs (npm install -g @vercel/sandbox, or in the project) and retry.");
  }
}

function safeRelative(path: string): string {
  if (!path || path.startsWith("/") || path.split("/").some(part => part === ".." || part === "") || /[\0\\]/.test(path)) throw new Error(`Refusing the sandbox path ${JSON.stringify(path)}.`);
  return path;
}

export function createVercelProvider(options: VercelOptions): HostedSandboxProvider {
  return {
    id: "vercel",
    async create(create: HostedSandboxCreateOptions): Promise<HostedSandbox> {
      const sdk = await (options.loadSdk ?? defaultLoadSdk)();
      const vercel = await sdk.Sandbox.create({
        token: options.token, teamId: options.teamId, projectId: options.projectId,
        networkPolicy: "deny-all",
        persistent: false,
        timeout: create.lifetimeMs,
        // No env: nothing from this machine's environment is passed in.
        ...(options.image ? { image: options.image } : {}),
        ...(create.signal ? { signal: create.signal } : {}),
      });
      let stopped = false;
      const directories = new Set<string>();
      const sandbox: HostedSandbox = {
        id: vercel.name ?? "vercel-sandbox",
        workspaceDir: "workspace",
        network: HOSTED_SANDBOX_NETWORK_NOTES.vercel,
        async exec(request: HostedSandboxExecRequest): Promise<HostedSandboxExecResult> {
          const controller = new AbortController();
          let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; controller.abort(); }, request.timeoutMs);
          const relay = () => controller.abort();
          request.signal?.addEventListener("abort", relay, { once: true });
          if (request.signal?.aborted) controller.abort();
          try {
            // The documented stdout/stderr writables bound output while it streams; stdout() would return it all.
            const out = new CappedSink(OUTPUT_CAP);
            const err = new CappedSink(OUTPUT_CAP);
            const finished = await vercel.runCommand({ cmd: "bash", args: ["-c", `cd workspace || exit 1\n${request.command}`], signal: controller.signal, timeoutMs: request.timeoutMs, stdout: out, stderr: err });
            return { exitCode: finished.exitCode ?? -1, stdout: out.text(), stderr: err.text(), timedOut, ...(out.truncated || err.truncated ? { outputTruncated: true } : {}) };
          } catch (error) {
            if (timedOut) return { exitCode: 124, stdout: "", stderr: "", timedOut: true };
            throw error;
          } finally {
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", relay);
          }
        },
        async writeFile(relativePath, content, signal) {
          const path = `workspace/${safeRelative(relativePath)}`;
          const directory = path.slice(0, path.lastIndexOf("/"));
          if (!directories.has(directory)) {
            // The SDK reference says the directory must exist before writeFiles.
            const made = await vercel.runCommand({ cmd: "mkdir", args: ["-p", directory], ...(signal ? { signal } : {}) });
            if (made.exitCode !== 0) throw new Error("Vercel could not create a folder in the sandbox.");
            directories.add(directory);
          }
          await vercel.writeFiles([{ path, content }], signal ? { signal } : undefined);
        },
        async readFile(relativePath, maxBytes, signal) {
          const buffer = await vercel.readFileToBuffer({ path: `workspace/${safeRelative(relativePath)}` }, signal ? { signal } : undefined);
          if (!buffer) return undefined;
          if (buffer.length > maxBytes) throw new Error(`The sandbox file is over the ${maxBytes} byte read cap.`);
          return buffer;
        },
        async destroy() {
          if (stopped) return;
          await vercel.stop();
          stopped = true;
        },
      };
      return sandbox;
    },
  };
}
