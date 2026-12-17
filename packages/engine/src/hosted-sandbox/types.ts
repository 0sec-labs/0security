/**
 * Hosted sandbox provider contract. A hosted sandbox is a remote machine run by a third party. Only tool execution
 * happens there: the agent loop and model calls stay on this host, and no model credential is ever passed in.
 */
export const HOSTED_SANDBOX_PROVIDERS = ["e2b", "vercel", "boxd"] as const;
export type HostedSandboxProviderId = (typeof HOSTED_SANDBOX_PROVIDERS)[number];

export interface HostedSandboxExecRequest {
  /** Run with `bash -c` inside the uploaded workspace folder. */
  command: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface HostedSandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** True when the wallclock limit ended the command. */
  timedOut: boolean;
  /** Output past the per-stream cap was dropped while reading. */
  outputTruncated?: boolean;
}

export interface HostedSandbox {
  readonly id: string;
  /** Workspace folder inside the sandbox, as the provider addresses it. */
  readonly workspaceDir: string;
  /** What this provider's network setting does and does not restrict, for the operator notice. */
  readonly network: string;
  exec(request: HostedSandboxExecRequest): Promise<HostedSandboxExecResult>;
  /** `relativePath` is relative to the workspace folder. */
  writeFile(relativePath: string, content: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Returns undefined when the file does not exist. Refuses files over `maxBytes`. */
  readFile(relativePath: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array | undefined>;
  /** Idempotent and best effort: safe to call after a failure or twice. */
  destroy(): Promise<void>;
}

export interface HostedSandboxCreateOptions {
  /** Provider-side lifetime cap. The vendor ends the sandbox after this even if destroy never runs. */
  lifetimeMs: number;
  signal?: AbortSignal;
}

export interface HostedSandboxProvider {
  readonly id: HostedSandboxProviderId;
  create(options: HostedSandboxCreateOptions): Promise<HostedSandbox>;
}

export const MAX_LIFETIME_MS = 60 * 60 * 1000;
export const DEFAULT_LIFETIME_MS = 15 * 60 * 1000;

/** What each vendor's most restrictive network setting does. Shown to the operator before a run. */
export const HOSTED_SANDBOX_NETWORK_NOTES: Readonly<Record<HostedSandboxProviderId, string>> = {
  e2b: "allow_internet_access=false (documented as denyOut 0.0.0.0/0): outbound traffic from the sandbox is denied. The vendor still sees everything you upload and every command output.",
  vercel: "networkPolicy=deny-all (documented: all outbound access including DNS is denied). The vendor still sees everything you upload and every command output.",
  boxd: "isolated machine with egress allowlist none (documented: the machine reaches nothing, DNS included). The vendor still sees everything you upload and every command output.",
};
