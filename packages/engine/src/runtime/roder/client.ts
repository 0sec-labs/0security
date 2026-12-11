/**
 * Persistent multiplexed NDJSON stdio client for an external `roder-0sec serve` binary.
 *
 * Binary paths are resolved strictly from `ZERO_RODER_PATH` via `./binary.js`.
 * One warm child process per resolved binary path handles concurrent `infer`,
 * `cancel`, `info`, and `list_models` requests multiplexed by request `id`.
 * Child and stdio handles are `.ref()`'d only while requests are in flight and
 * `.unref()`'d as soon as `pending.size === 0` so Node/Vitest exit cleanly.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolveRoderBinary } from "./binary.js";

const CHILD_ENV_ALLOWLIST = [
  "PATH", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "LANG", "LANGUAGE", "TZ", "TERM",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "SYSTEMROOT", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR",
] as const;

/**
 * Explicit environment for the `roder-0sec` child. Only these variables plus
 * locale (`LC_*`) are forwarded; the provider credential is NOT passed through
 * the environment (it travels in the `infer` request on stdin).
 */
export function buildRoderChildEnv(source: Readonly<NodeJS.ProcessEnv> = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("LC_") && value !== undefined) out[key] = value;
  }
  return out;
}

export type RoderWireKind =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses"
  | "google-generative-ai"
  | "bedrock-converse-stream"
  | "faux";

export type RoderWireContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; media_type: string; data: string; name?: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error: boolean };

export interface RoderProviderRawOutput {
  provider: string;
  model: string;
  wire_api: string;
  output: unknown[];
}

export interface RoderWireMessage {
  role: "user" | "assistant";
  content: RoderWireContentBlock[];
  provider_raw?: RoderProviderRawOutput;
}

export interface RoderWireToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface RoderRequestPolicyConfig {
  require_request_admission?: boolean;
  require_retry_safe_receipt?: boolean;
  has_fallback?: boolean;
  max_retries?: number;
  max_429_retries?: number;
  max_retry_wait_ms?: number;
  max_429_retry_wait_ms?: number;
  rate_limit_key?: string;
}

export interface RoderCodexAuthConfig {
  use_codex_auth_store?: boolean;
  access_token?: string;
  account_id?: string;
  originator?: string;
  user_agent?: string;
}

export interface RoderUsageSnapshot {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens?: number;
}

export interface RoderQuotaDetails {
  quota_kind?: string;
  plan_type?: string;
  resets_at_ms?: number;
  resets_in_seconds?: number;
  resets_at_iso?: string;
}

export interface RoderFauxToolCall {
  id: string;
  name: string;
  input?: Record<string, unknown>;
}

export interface RoderFauxResponseSpec {
  text?: string;
  thinking?: string;
  tool_calls?: RoderFauxToolCall[];
  stop_reason?: string;
  error?: string;
  delay_ms?: number;
  usage?: RoderUsageSnapshot;
}

export interface RoderInferRequest {
  type: "infer";
  id: string;
  wire: RoderWireKind;
  provider: string;
  model: string;
  base_url: string;
  api_key: string;
  system: string;
  developer?: string;
  developer_context?: string;
  messages: RoderWireMessage[];
  tools: RoderWireToolDef[];
  tool_choice?: string;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  reasoning_effort?: string;
  prompt_cache_key?: string;
  prompt_cache_retention?: string;
  session_id?: string;
  headers?: Record<string, string>;
  timeout_ms?: number;
  stream_idle_timeout_ms?: number;
  policy?: RoderRequestPolicyConfig;
  aws_env?: Record<string, string>;
  codex_auth?: RoderCodexAuthConfig;
  faux_responses?: RoderFauxResponseSpec[];
  metadata?: unknown;
}

export interface RoderDoneEvent {
  id: string;
  type: "done";
  content: RoderWireContentBlock[];
  stop_reason: string;
  usage?: RoderUsageSnapshot;
  provider_raw?: RoderProviderRawOutput;
  duration_ms: number;
}

export interface RoderFailoverRequestedEvent {
  id: string;
  type: "failover_requested";
  reason: string;
  quota?: RoderQuotaDetails;
}

export interface RoderErrorEvent {
  id: string;
  type: "error";
  kind: string;
  message: string;
  http_status?: number;
  retryable: boolean;
  cancelled: boolean;
  timed_out: boolean;
  quota?: RoderQuotaDetails;
}

export type RoderServeEvent =
  | { id: string; type: "text_delta"; text: string }
  | { id: string; type: "reasoning_delta"; text: string }
  | { id: string; type: "reasoning_end"; text: string }
  | { id: string; type: "tool_call_start"; call_id: string; name: string }
  | { id: string; type: "tool_call_delta"; call_id: string; arguments_delta: string }
  | {
      id: string;
      type: "tool_call_done";
      call_id: string;
      name: string;
      arguments: Record<string, unknown>;
      raw_arguments: string;
      arguments_error?: string;
    }
  | { id: string; type: "retry"; reason: string; status: number; delay_ms: number; attempt: number; max_attempts: number }
  | {
      id: string;
      type: "usage";
      input_tokens: number;
      output_tokens: number;
      cached_input_tokens: number;
      cache_write_tokens: number;
      reasoning_tokens?: number;
    }
  | RoderDoneEvent
  | RoderFailoverRequestedEvent
  | RoderErrorEvent
  | { id: string; type: "info_result"; info: Record<string, unknown> }
  | { id: string; type: "models_result"; models: Record<string, unknown> };

export type RoderTerminalEvent = RoderDoneEvent | RoderFailoverRequestedEvent | RoderErrorEvent;

export class RoderProcessExitError extends Error {
  override readonly name = "RoderProcessExitError";
  constructor(message: string) {
    super(message);
  }
}

interface PendingEntry {
  kind: "infer" | "info" | "list_models";
  onEvent?: (event: RoderServeEvent) => void;
  resolve: (event: RoderServeEvent) => void;
  reject: (error: Error) => void;
  cleanup?: () => void;
}

type RefableHandle = { ref?: () => void; unref?: () => void } | null | undefined;

const sharedClients = new Map<string, RoderClient>();

let cooldownGeneration = 0;

/** Rotate `rate_limit_key` epoch so a 429 cooldown in one test does not stall the next test. */
export function resetRoderRateLimitCooldowns(): void {
  cooldownGeneration++;
}

/** Return the process-scoped rate limit cooldown key for `label` in the current epoch. */
export function roderRateLimitKey(label: string): string {
  return cooldownGeneration === 0 ? label : `${label}#${cooldownGeneration}`;
}

/** Return the shared warm `RoderClient` for `binaryPath`, creating one on demand. */
export function getSharedRoderClient(binaryPath: string): RoderClient {
  let client = sharedClients.get(binaryPath);
  if (!client || client.isShutDown) {
    client = new RoderClient(binaryPath);
    sharedClients.set(binaryPath, client);
  }
  return client;
}

/** Resolve `ZERO_RODER_PATH` strictly via `binary.ts` and return its shared `RoderClient`. */
export function getSharedRoderClientFromEnv(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): RoderClient {
  return getSharedRoderClient(resolveRoderBinary(env));
}

/** Shut down all shared `RoderClient` child processes (intended for clean teardown/tests). */
export async function shutdownAllRoderClients(): Promise<void> {
  const entries = [...sharedClients.values()];
  sharedClients.clear();
  await Promise.allSettled(entries.map((c) => c.shutdown()));
}

export interface RoderClientOptions {
  /** Grace window after `abort` before force-settling a hung `infer()` call (default 1000ms). */
  abortGraceMs?: number;
  /** Maximum buffered NDJSON stdout bytes before killing a runaway child (default 64 MiB). */
  maxStdoutBufferBytes?: number;
}

export const DEFAULT_ABORT_GRACE_MS = 1_000;
export const DEFAULT_MAX_STDOUT_BUFFER_BYTES = 64 * 1024 * 1024;

export class RoderClient {
  readonly binaryPath: string;
  private readonly abortGraceMs: number;
  private readonly maxStdoutBufferBytes: number;
  private child: ChildProcess | undefined;
  private finalizeCurrentChild: ((reason: string) => void) | undefined;
  private readonly pending = new Map<string, PendingEntry>();
  private stderrTail = "";
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;

  constructor(binaryPath: string, options: RoderClientOptions = {}) {
    this.binaryPath = binaryPath;
    this.abortGraceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
    this.maxStdoutBufferBytes = options.maxStdoutBufferBytes ?? DEFAULT_MAX_STDOUT_BUFFER_BYTES;
  }

  get isShutDown(): boolean {
    return this.shuttingDown;
  }

  get isRunning(): boolean {
    return this.child !== undefined && this.child.exitCode === null && !this.child.killed;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private updateRefState(): void {
    const child = this.child;
    if (!child) return;
    const active = this.pending.size > 0;
    const handles: RefableHandle[] = [
      child as unknown as RefableHandle,
      child.stdin as unknown as RefableHandle,
      child.stdout as unknown as RefableHandle,
      child.stderr as unknown as RefableHandle,
    ];
    for (const handle of handles) {
      if (active) handle?.ref?.();
      else handle?.unref?.();
    }
  }

  private ensureChild(): ChildProcess {
    if (this.shuttingDown) {
      throw new Error("RoderClient has been shut down");
    }
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child;
    }
    if (this.child) {
      this.finalizeCurrentChild?.(
        `code=${this.child.exitCode ?? "null"}, signal=${this.child.signalCode ?? "null"}`,
      );
    }

    this.stderrTail = "";

    const child = spawn(this.binaryPath, ["serve"], {
      env: buildRoderChildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.updateRefState();

    const onUnexpectedExit = (reason: string): void => {
      if (this.child !== child) return;
      this.child = undefined;
      this.finalizeCurrentChild = undefined;
      const tail = this.stderrTail.trim();
      const detail = tail ? `${reason}: ${tail}` : reason;
      this.failAllPending(
        new RoderProcessExitError(
          `roder-0sec exited unexpectedly (${detail}). Request outcome may be unknown. Automatic replay is disabled`,
        ),
      );
    };
    this.finalizeCurrentChild = onUnexpectedExit;

    child.stdin?.on("error", (err) => {
      if (this.child !== child) return;
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
      onUnexpectedExit(`stdin error: ${err.message}`);
    });

    let frameChunks: Buffer[] = [];
    let frameBytes = 0;
    const finishFrame = (): void => {
      const line = Buffer.concat(frameChunks, frameBytes).toString("utf8").trim();
      frameChunks = [];
      frameBytes = 0;
      if (line) this.handleLine(line);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      let start = 0;
      while (this.child === child && start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? chunk.length : newline;
        frameBytes += end - start;
        if (frameBytes > this.maxStdoutBufferBytes) {
          frameChunks = [];
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          onUnexpectedExit(`stdout buffer exceeded ${this.maxStdoutBufferBytes} bytes`);
          return;
        }
        if (end > start) frameChunks.push(chunk.subarray(start, end));
        if (newline === -1) return;
        finishFrame();
        start = newline + 1;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.child !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    child.on("error", (err) => {
      onUnexpectedExit(`spawn error: ${err.message}`);
    });
    child.on("close", (code, sig) => {
      if (this.child !== child) return;
      if (frameBytes > 0) finishFrame();
      if (this.child !== child) return;
      onUnexpectedExit(`code=${code ?? "null"}, signal=${sig ?? "null"}`);
    });

    return child;
  }

  private handleLine(line: string): void {
    let event: RoderServeEvent;
    try {
      event = JSON.parse(line) as RoderServeEvent;
    } catch {
      return;
    }
    if (!event || typeof event.id !== "string") return;
    let targetId = event.id;
    if (!targetId) {
      if (event.type === "error" && event.kind === "protocol_error" && this.pending.size === 1) {
        const onlyId = this.pending.keys().next().value;
        if (onlyId !== undefined) {
          targetId = onlyId;
          event = { ...event, id: targetId };
        }
      }
      if (!targetId) return;
    }
    const entry = this.pending.get(targetId);
    if (!entry) return;

    const terminal =
      event.type === "done" ||
      event.type === "failover_requested" ||
      event.type === "error" ||
      event.type === "info_result" ||
      event.type === "models_result";

    if (!terminal) {
      entry.onEvent?.(event);
      return;
    }

    this.pending.delete(targetId);
    entry.cleanup?.();
    this.updateRefState();
    entry.resolve(event);
  }

  private failAllPending(error: Error): void {
    if (this.pending.size === 0) return;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      entry.cleanup?.();
      entry.reject(error);
    }
    this.updateRefState();
  }

  private writeMessage(payload: Record<string, unknown>): void {
    const child = this.ensureChild();
    const stdin = child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new RoderProcessExitError(
        "roder-0sec stdin is not writable. Request outcome may be unknown. Automatic replay is disabled",
      );
    }
    stdin.write(`${JSON.stringify(payload)}\n`, () => {
      // Async stream errors are surfaced via child.stdin 'error' listener.
    });
  }

  infer(
    req: Omit<RoderInferRequest, "type">,
    options: { onEvent?: (event: RoderServeEvent) => void; signal?: AbortSignal } = {},
  ): Promise<RoderTerminalEvent> {
    if (options.signal?.aborted) {
      return Promise.resolve({
        id: req.id,
        type: "error",
        kind: "cancelled",
        message: `${req.provider} request cancelled by operator`,
        retryable: false,
        cancelled: true,
        timed_out: false,
      });
    }

    if (!req.id || this.pending.has(req.id)) {
      return Promise.reject(new Error("Roder inference requires a nonempty, unique pending request ID"));
    }

    return new Promise<RoderTerminalEvent>((resolve, reject) => {
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (): void => {
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        this.cancel(req.id);
        if (!graceTimer && this.pending.has(req.id)) {
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            if (!this.pending.has(req.id)) return;
            this.pending.delete(req.id);
            cleanup();
            this.updateRefState();
            resolve({
              id: req.id,
              type: "error",
              kind: "cancelled",
              message: `${req.provider} request cancelled by operator`,
              retryable: false,
              cancelled: true,
              timed_out: false,
            });
          }, this.abortGraceMs);
        }
      };
      this.pending.set(req.id, {
        kind: "infer",
        onEvent: options.onEvent,
        resolve: (ev) => resolve(ev as RoderTerminalEvent),
        reject,
        cleanup,
      });
      this.updateRefState();
      options.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        this.writeMessage({ ...req, type: "infer" });
      } catch (err) {
        this.pending.delete(req.id);
        cleanup();
        this.updateRefState();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  cancel(targetId: string): void {
    if (!this.isRunning || !this.child?.stdin?.writable) return;
    try {
      this.child.stdin.write(
        `${JSON.stringify({ type: "cancel", id: randomUUID(), target_id: targetId })}\n`,
        () => {
          // Child already closing/closed; stdin error/close handler cleans up pending entries.
        },
      );
    } catch {
      // Child already closing/closed; exit handler cleans up pending entries.
    }
  }

  private sendSimpleRequest(
    kind: "info" | "list_models",
    payload: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<RoderServeEvent> {
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`roder-0sec ${kind} request aborted`));
    }
    const id = randomUUID();
    return new Promise<RoderServeEvent>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const failPending = (reason: string): void => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        this.updateRefState();
        reject(new Error(reason));
      };
      const onAbort = (): void => failPending(`roder-0sec ${kind} request aborted`);
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
      };
      this.pending.set(id, { kind, resolve, reject, cleanup });
      this.updateRefState();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        timer = setTimeout(() => failPending(`roder-0sec ${kind} request timed out`), options.timeoutMs);
      }
      try {
        this.writeMessage({ ...payload, id });
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        this.updateRefState();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async info(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<Record<string, unknown>> {
    const ev = await this.sendSimpleRequest("info", { type: "info" }, options);
    if (ev.type === "info_result") return ev.info;
    throw new Error(ev.type === "error" ? ev.message : `Unexpected response type: ${ev.type}`);
  }

  async listModels(
    provider?: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    const ev = await this.sendSimpleRequest(
      "list_models",
      { type: "list_models", ...(provider ? { provider } : {}) },
      options,
    );
    if (ev.type === "models_result") return ev.models;
    throw new Error(ev.type === "error" ? ev.message : `Unexpected response type: ${ev.type}`);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    if (sharedClients.get(this.binaryPath) === this) {
      sharedClients.delete(this.binaryPath);
    }
    this.failAllPending(new RoderProcessExitError("roder-0sec client shut down"));
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    this.shutdownPromise = new Promise<void>((resolve) => {
      child.ref();
      const terminate = setTimeout(() => child.kill("SIGTERM"), 500);
      const forceKill = setTimeout(() => child.kill("SIGKILL"), 1000);
      const finish = (): void => {
        clearTimeout(terminate);
        clearTimeout(forceKill);
        child.off("exit", finish);
        child.off("close", finish);
        resolve();
      };
      child.once("exit", finish);
      child.once("close", finish); // A failed spawn can close without emitting exit.
      child.stdin?.end();
    });
    return this.shutdownPromise;
  }
}
