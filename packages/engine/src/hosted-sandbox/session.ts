import { open } from "node:fs/promises";
import { join } from "node:path";
import { collectHostedWorkspace, type HostedWorkspaceCaps, type HostedWorkspaceManifest } from "./workspace.js";
import type { HostedSandbox, HostedSandboxExecResult, HostedSandboxProvider } from "./types.js";

export interface HostedSandboxRunOptions {
  provider: HostedSandboxProvider;
  workspace: string;
  command: string;
  /** Provider-side lifetime cap. Also bounds this whole run locally. */
  lifetimeMs: number;
  /** Wallclock limit for the command. Defaults to what remains of the lifetime. */
  commandTimeoutMs?: number;
  caps?: Partial<HostedWorkspaceCaps>;
  signal?: AbortSignal;
  /** Called with the exact upload list before anything is sent. Throw to stop the run. */
  onManifest?: (manifest: HostedWorkspaceManifest) => void | Promise<void>;
}

export interface HostedSandboxRunResult extends HostedSandboxExecResult {
  uploadedFiles: number;
  uploadedBytes: number;
  /** False when destroy was not confirmed; the vendor's lifetime cap is then the backstop. */
  destroyed: boolean;
  destroyError?: string;
}

/**
 * Upload the scoped workspace, run one command, and destroy the sandbox on completion, error and abort.
 * Nothing contacts the vendor until the manifest has been built and shown.
 */
export async function runInHostedSandbox(options: HostedSandboxRunOptions): Promise<HostedSandboxRunResult> {
  const manifest = await collectHostedWorkspace(options.workspace, options.caps);
  await options.onManifest?.(manifest);

  const controller = new AbortController();
  const stop = () => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  if (options.signal?.aborted) stop();
  const lifetimeTimer = setTimeout(stop, options.lifetimeMs);
  const started = Date.now();
  let sandbox: HostedSandbox | undefined;
  let uploadedFiles = 0;
  let uploadedBytes = 0;
  try {
    sandbox = await options.provider.create({ lifetimeMs: options.lifetimeMs, signal: controller.signal });
    const fileCap = options.caps?.maxFileBytes ?? Number.POSITIVE_INFINITY;
    for (const entry of manifest.files) {
      if (controller.signal.aborted) throw new Error("The hosted sandbox run was cancelled or reached its lifetime cap during upload.");
      const handle = await open(join(manifest.root, entry.path), "r");
      let content: Buffer;
      try {
        // A file may grow after the manifest; read at most its recorded size plus one byte and refuse the change.
        content = Buffer.alloc(Math.min(entry.bytes, fileCap) + 1);
        const { bytesRead } = await handle.read(content, 0, content.length, 0);
        if (bytesRead !== entry.bytes) throw new Error(`${entry.path} changed after the manifest was shown. Nothing further was uploaded.`);
        content = content.subarray(0, bytesRead);
      } finally { await handle.close(); }
      await sandbox.writeFile(entry.path, content, controller.signal);
      uploadedFiles++;
      uploadedBytes += content.length;
    }
    const remaining = Math.max(1000, options.lifetimeMs - (Date.now() - started));
    const result = await sandbox.exec({ command: options.command, timeoutMs: Math.min(options.commandTimeoutMs ?? remaining, remaining), signal: controller.signal });
    return { ...result, uploadedFiles, uploadedBytes, ...(await finish(sandbox)) };
  } catch (error) {
    // Destroy first so the sandbox never outlives the failure, then report the original error.
    const outcome = sandbox ? await finish(sandbox) : { destroyed: true };
    if (!outcome.destroyed && error instanceof Error) error.message += ` The sandbox could not be confirmed destroyed (${outcome.destroyError}); it ends when its lifetime cap passes.`;
    throw error;
  } finally {
    clearTimeout(lifetimeTimer);
    options.signal?.removeEventListener("abort", stop);
  }
}

async function finish(sandbox: HostedSandbox): Promise<{ destroyed: boolean; destroyError?: string }> {
  try { await sandbox.destroy(); return { destroyed: true }; }
  catch (error) { return { destroyed: false, destroyError: (error instanceof Error ? error.message : String(error)).slice(0, 200) }; }
}
