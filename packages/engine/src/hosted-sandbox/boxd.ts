import { randomBytes } from "node:crypto";
import { HOSTED_SANDBOX_NETWORK_NOTES } from "./types.js";
import type { HostedSandbox, HostedSandboxCreateOptions, HostedSandboxExecRequest, HostedSandboxExecResult, HostedSandboxProvider } from "./types.js";

/**
 * boxd adapter over the official `@boxd-sh/sdk` (https://docs.boxd.sh/reference/typescript-sdk). The SDK is not a
 * dependency of 0: the operator installs it where 0 runs, and it is loaded only when this provider is used.
 * Each run gets a new machine created from a machine spec (https://docs.boxd.sh/guides/machine-specs):
 *  - `isolated: true`: no private network peers and no boxd credentials inside the machine;
 *  - `egress: ["none"]`: the egress allowlist with nothing on it, documented as "the machine reaches nothing", with
 *    DNS answered only for allowlisted names (https://docs.boxd.sh/guides/egress-allowlist);
 *  - `deleteAfter`: boxd deletes the machine when the lifetime cap passes, whatever state it is in
 *    (https://docs.boxd.sh/guides/delete-after).
 * The allowlist and the delete timer are part of the create call, so they hold from the machine's first boot. The
 * machine boxd returns is checked for both isolation and the empty allowlist before anything is uploaded: a snapshot's
 * own spec could add allowed hosts.
 */
interface BoxdExecStream {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  wait(): Promise<number>;
  close(): void;
}
interface BoxdMachines {
  create(params: Record<string, unknown>): Promise<{ id: string; egressAllow?: readonly string[]; networking?: { isolated?: boolean } }>;
  waitUntilReady(id: string, params?: { timeout?: number }): Promise<unknown>;
  streamExec(id: string, params: { command: string[]; closeStdin: boolean }): BoxdExecStream;
  delete(id: string): Promise<void>;
  readonly fs: {
    write(id: string, path: string, data: Uint8Array): Promise<unknown>;
    read(id: string, path: string, opts: { length: number }): Promise<Uint8Array>;
  };
}
export interface BoxdSdk {
  Boxd: new (options: { apiKey: string; region?: string }) => { machines: BoxdMachines; close?(): Promise<void> };
}

export interface BoxdOptions {
  /** boxd API key. Used for SDK authentication on this host only; never written into the machine. */
  apiKey: string;
  /** Organization (name or id) to create the machine in. Unset leaves it to the SDK default for the API key. */
  org?: string;
  /** boxd region to create the machine in, for example `fra`. Unset uses the API default. */
  region?: string;
  /** Snapshot to start from, for a prepared toolchain. Unset boots the default image. */
  snapshot?: string;
  /** Machine name prefix: a lowercase letter, then lowercase letters, digits and hyphens. A random suffix is added. */
  namePrefix?: string;
  /** Injected in tests. Defaults to importing `@boxd-sh/sdk`. */
  loadSdk?: () => Promise<BoxdSdk>;
}

const OUTPUT_CAP = 1024 * 1024;
const WORKSPACE = "/home/boxd/workspace";
const READY_TIMEOUT_MS = 120_000;
const SDK_MODULE = "@boxd-sh/sdk";
// boxd machine names start with a lowercase letter.
const DEFAULT_NAME_PREFIX = "zero-sandbox-";
const NAME_PREFIX = /^[a-z][a-z0-9-]{0,39}$/;

async function defaultLoadSdk(): Promise<BoxdSdk> {
  try {
    return await import(/* @vite-ignore */ SDK_MODULE) as BoxdSdk;
  } catch {
    throw new Error("The boxd provider needs the official @boxd-sh/sdk package. Install it where 0 runs (npm install @boxd-sh/sdk) and retry.");
  }
}

function safeRelative(path: string): string {
  if (!path || path.startsWith("/") || path.split("/").some(part => part === ".." || part === "") || /[\0\\]/.test(path)) throw new Error(`Refusing the sandbox path ${JSON.stringify(path)}.`);
  return path;
}

/** Seconds between keepalive bytes while a command runs, so a long silent command keeps its output stream active. */
const KEEPALIVE_SECONDS = 600;

/** What the keepalive loop writes to stderr in one write; the adapter removes exactly this sequence and nothing else. */
export const BOXD_KEEPALIVE = Buffer.from("\0zero-keepalive\0", "latin1");

/**
 * The script the machine runs. The command runs in a subshell, so its own `exit` ends only the subshell. Next to it a
 * loop writes BOXD_KEEPALIVE to stderr every KEEPALIVE_SECONDS; the adapter removes those markers from stderr.
 */
export function boxdExecScript(command: string, keepaliveSeconds = KEEPALIVE_SECONDS): string {
  return [
    `mkdir -p ${WORKSPACE} && cd ${WORKSPACE} || exit 1`,
    `( while :; do sleep ${keepaliveSeconds} >/dev/null 2>&1 </dev/null & wait $!; printf '\\0zero-keepalive\\0' >&2; done ) &`,
    "__zero_keepalive=$!",
    `(
${command}
)`,
    "__zero_status=$?",
    "kill $__zero_keepalive 2>/dev/null",
    "exit $__zero_status",
  ].join("\n");
}

/** Keeps at most `cap` bytes of a stream and drops the rest as it arrives, so a flood is never buffered by 0. */
class CappedReader {
  readonly #chunks: Buffer[] = [];
  #kept = 0;
  /** The end of the last chunk while it could be the start of a marker split across chunks. */
  #carry = Buffer.alloc(0);
  truncated = false;
  constructor(readonly cap: number, readonly marker?: Buffer) {}
  /** Reads until the stream ends. What arrived before an error stays readable through `text()`. */
  async read(stream: AsyncIterable<Uint8Array>): Promise<void> {
    try {
      for await (const raw of stream) this.#keep(this.marker ? this.#strip(raw) : raw);
    } finally {
      this.#keep(this.#carry);
      this.#carry = Buffer.alloc(0);
    }
  }
  /** Removes every marker; holds back a tail that may be the start of one. */
  #strip(raw: Uint8Array): Uint8Array {
    const marker = this.marker!;
    let data = this.#carry.length ? Buffer.concat([this.#carry, raw]) : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let at = data.indexOf(marker); at >= 0; at = data.indexOf(marker, at)) data = Buffer.concat([data.subarray(0, at), data.subarray(at + marker.length)]);
    let hold = Math.min(marker.length - 1, data.length);
    while (hold > 0 && !marker.subarray(0, hold).equals(data.subarray(data.length - hold))) hold--;
    this.#carry = Buffer.from(data.subarray(data.length - hold));
    return data.subarray(0, data.length - hold);
  }
  #keep(chunk: Uint8Array): void {
    const room = this.cap - this.#kept;
    if (room > 0 && chunk.length) { const part = Buffer.from(chunk.subarray(0, room)); this.#chunks.push(part); this.#kept += part.length; }
    if (chunk.length > room) this.truncated = true;
  }
  text(): string { return Buffer.concat(this.#chunks).toString("utf8"); }
}

function abortError(): Error { return new Error("The hosted sandbox run was cancelled."); }

/** Settles with `work`, or rejects as soon as `signal` aborts. `work` keeps running; the caller cleans up after it. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createBoxdProvider(options: BoxdOptions): HostedSandboxProvider {
  const namePrefix = options.namePrefix ?? DEFAULT_NAME_PREFIX;
  if (!NAME_PREFIX.test(namePrefix)) throw new Error("The boxd machine name prefix must start with a lowercase letter and hold only lowercase letters, digits and hyphens.");
  return {
    id: "boxd",
    async create(create: HostedSandboxCreateOptions): Promise<HostedSandbox> {
      if (create.signal?.aborted) throw abortError();
      const sdk = await (options.loadSdk ?? defaultLoadSdk)();
      const client = new sdk.Boxd({ apiKey: options.apiKey, ...(options.region ? { region: options.region } : {}) });
      const machines = client.machines;
      const spec = { version: 1, isolated: true, egress: ["none"], labels: { "created-by": "0security-hosted-sandbox" } };
      const creating = machines.create({
        name: `${namePrefix}${randomBytes(6).toString("hex")}`,
        ...(options.org ? { org: options.org } : {}),
        // From a snapshot, boxd merges this spec into the snapshot's own; the result is checked below.
        ...(options.snapshot ? { fromSnapshot: options.snapshot } : {}),
        spec,
        deleteAfter: Math.ceil(create.lifetimeMs / 1000),
        // No env: nothing from this machine's environment is passed in.
      });
      const closeClient = () => { client.close?.().catch(() => undefined); };
      let made: Awaited<typeof creating>;
      try {
        made = await raceAbort(creating, create.signal);
      } catch (error) {
        // A create that completes after an abort is deleted as soon as its id is known.
        creating.then(late => machines.delete(late.id), () => undefined).catch(() => undefined).finally(closeClient);
        throw error;
      }
      const id = made.id;
      let deleted = false;
      const destroy = async (): Promise<void> => {
        if (deleted) return;
        try { await machines.delete(id); } catch (error) {
          if ((error as { name?: string }).name !== "NotFoundError") throw new Error(`boxd did not confirm that machine ${id} was deleted: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}. boxd deletes it when its lifetime cap passes.`);
        }
        deleted = true;
        closeClient();
      };
      try {
        if (made.networking?.isolated !== true || made.egressAllow?.length !== 1 || made.egressAllow[0] !== "none") {
          throw new Error(`boxd created machine ${id} without the isolation and the empty egress allowlist this provider asks for (a snapshot's own spec can add allowed hosts). It was deleted and nothing was uploaded.`);
        }
        await raceAbort(machines.waitUntilReady(id, { timeout: Math.min(READY_TIMEOUT_MS, create.lifetimeMs) }), create.signal);
      } catch (error) {
        await destroy().catch(() => undefined);
        throw error;
      }

      const sandbox: HostedSandbox = {
        id,
        workspaceDir: WORKSPACE,
        network: HOSTED_SANDBOX_NETWORK_NOTES.boxd,
        async exec(request: HostedSandboxExecRequest): Promise<HostedSandboxExecResult> {
          if (request.signal?.aborted) throw abortError();
          // stdin is closed at once, so a command that reads it sees end of file instead of waiting.
          const stream = machines.streamExec(id, { command: ["bash", "-c", boxdExecScript(request.command)], closeStdin: true });
          let timedOut = false;
          let aborted = false;
          // Closing the stream ends the remote command's whole process group.
          const timer = setTimeout(() => { timedOut = true; stream.close(); }, request.timeoutMs);
          const onAbort = () => { aborted = true; stream.close(); };
          request.signal?.addEventListener("abort", onAbort, { once: true });
          try {
            const out = new CappedReader(OUTPUT_CAP);
            const err = new CappedReader(OUTPUT_CAP, BOXD_KEEPALIVE);
            // Once the stream is closed for a timeout or an abort, its read errors are expected; output read until then is kept.
            const closedByUs = <T>(fallback: T) => (error: unknown): T => { if (timedOut || aborted) return fallback; throw error; };
            const [, , exitCode] = await Promise.all([
              out.read(stream.stdout).catch(closedByUs(undefined)),
              err.read(stream.stderr).catch(closedByUs(undefined)),
              stream.wait().catch(closedByUs(-1)),
            ]);
            if (aborted && !timedOut) throw abortError();
            return {
              exitCode: timedOut ? 124 : exitCode, stdout: out.text(), stderr: err.text(), timedOut,
              ...(out.truncated || err.truncated ? { outputTruncated: true } : {}),
            };
          } catch (error) {
            // An unexpected stream error must not leave the command running.
            if (!timedOut && !aborted) stream.close();
            throw error;
          } finally {
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", onAbort);
          }
        },
        async writeFile(relativePath, content, signal) {
          // The SDK call creates missing parent folders.
          await raceAbort(machines.fs.write(id, `${WORKSPACE}/${safeRelative(relativePath)}`, content), signal);
        },
        async readFile(relativePath, maxBytes, signal) {
          let bytes: Uint8Array;
          try {
            // Read one byte past the cap, so an oversized file is refused without reading all of it.
            bytes = await raceAbort(machines.fs.read(id, `${WORKSPACE}/${safeRelative(relativePath)}`, { length: maxBytes + 1 }), signal);
          } catch (error) {
            if ((error as { code?: string }).code === "ENOENT") return undefined;
            throw error;
          }
          if (bytes.length > maxBytes) throw new Error(`The sandbox file is over the ${maxBytes} byte read cap.`);
          return bytes;
        },
        destroy,
      };
      return sandbox;
    },
  };
}
