import { HOSTED_SANDBOX_NETWORK_NOTES } from "./types.js";
import type { HostedSandbox, HostedSandboxCreateOptions, HostedSandboxExecRequest, HostedSandboxExecResult, HostedSandboxProvider } from "./types.js";

/**
 * E2B adapter over E2B's published REST surfaces, with no SDK:
 *  - control plane: OpenAPI spec https://github.com/e2b-dev/E2B/blob/main/spec/openapi.yml (POST /v2/sandboxes, DELETE /sandboxes/{id});
 *  - in-sandbox agent (envd): https://github.com/e2b-dev/E2B/blob/main/spec/envd/envd.yaml (files) and
 *    spec/envd/process/process.proto (process.Process/Start, spoken as Connect streaming JSON).
 * Network: `allow_internet_access: false` is documented as equal to denyOut 0.0.0.0/0, see
 * https://docs.e2b.dev/docs/sandbox/internet-access. That blocks outbound traffic from the sandbox; inbound traffic
 * through E2B's proxy to its agent is how files and commands reach it.
 */
const DEFAULT_API_URL = "https://api.e2b.app";
const DEFAULT_ENVD_URL = "https://sandbox.e2b.app";
const ENVD_PORT = "49983";
const OUTPUT_CAP = 1024 * 1024;

export interface E2bOptions {
  apiKey: string;
  apiUrl?: string;
  /** Where the in-sandbox agent is reached. Defaults to the API URL when that is overridden, else E2B's shared sandbox host. */
  envdUrl?: string;
  /** E2B template name. */
  template?: string;
  fetchImpl?: typeof fetch;
}

const text = async (response: Response): Promise<string> => (await response.text().catch(() => "")).slice(0, 300);

function envelope(flags: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}

/** Splits Connect envelopes (1 flag byte, 4 byte big-endian length, payload) out of a byte stream. */
async function* envelopes(body: ReadableStream<Uint8Array>): AsyncGenerator<{ flags: number; payload: Uint8Array }> {
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (value) { const next = new Uint8Array(buffer.length + value.length); next.set(buffer); next.set(value, buffer.length); buffer = next; }
    while (buffer.length >= 5) {
      const length = new DataView(buffer.buffer, buffer.byteOffset).getUint32(1);
      if (length > 4 * 1024 * 1024) throw new Error("E2B sent an oversized stream frame.");
      if (buffer.length < 5 + length) break;
      yield { flags: buffer[0]!, payload: buffer.slice(5, 5 + length) };
      buffer = buffer.slice(5 + length);
    }
    if (done) return;
  }
}

function safeRelative(path: string): string {
  if (!path || path.startsWith("/") || path.split("/").some(part => part === ".." || part === "") || /[\0\\]/.test(path)) throw new Error(`Refusing the sandbox path ${JSON.stringify(path)}.`);
  return path;
}

export function createE2bProvider(options: E2bOptions): HostedSandboxProvider {
  const doFetch = options.fetchImpl ?? fetch;
  const apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const envdUrl = (options.envdUrl ?? (options.apiUrl ? apiUrl : DEFAULT_ENVD_URL)).replace(/\/+$/, "");

  return {
    id: "e2b",
    async create(create: HostedSandboxCreateOptions): Promise<HostedSandbox> {
      const response = await doFetch(`${apiUrl}/v2/sandboxes`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": options.apiKey },
        // No envVars: nothing from this machine's environment is passed in. autoPause stays at its default (off), so the
        // sandbox is ended, not kept, when `timeout` runs out.
        body: JSON.stringify({ templateID: options.template ?? "base", timeout: Math.ceil(create.lifetimeMs / 1000), allow_internet_access: false }),
        ...(create.signal ? { signal: create.signal } : {}),
      });
      if (response.status !== 201 && response.status !== 200) throw new Error(`E2B refused to create a sandbox (HTTP ${response.status}): ${await text(response)}`);
      const created = await response.json() as { sandboxID?: unknown; envdAccessToken?: unknown };
      if (typeof created.sandboxID !== "string" || !/^[\w-]{1,128}$/.test(created.sandboxID)) throw new Error("E2B returned no usable sandbox ID.");
      const id = created.sandboxID;
      const token = typeof created.envdAccessToken === "string" ? created.envdAccessToken : undefined;
      let destroyed = false;
      const envdHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
        "e2b-sandbox-id": id, "e2b-sandbox-port": ENVD_PORT, ...(token ? { "x-access-token": token } : {}), ...extra,
      });
      const filesUrl = (relativePath: string): string => `${envdUrl}/files?path=${encodeURIComponent(`workspace/${safeRelative(relativePath)}`)}`;

      const sandbox: HostedSandbox = {
        id,
        workspaceDir: "~/workspace",
        network: HOSTED_SANDBOX_NETWORK_NOTES.e2b,
        async exec(request: HostedSandboxExecRequest): Promise<HostedSandboxExecResult> {
          const controller = new AbortController();
          let timedOut = false;
          const timer = setTimeout(() => { timedOut = true; controller.abort(); }, request.timeoutMs);
          const relay = () => controller.abort();
          request.signal?.addEventListener("abort", relay, { once: true });
          if (request.signal?.aborted) controller.abort();
          let stdout = "", stderr = "", exitCode = -1, truncated = false;
          try {
            const start = { process: { cmd: "/bin/bash", args: ["-c", `cd "$HOME/workspace" || exit 1\n${request.command}`] }, stdin: false };
            const response = await doFetch(`${envdUrl}/process.Process/Start`, {
              method: "POST",
              headers: envdHeaders({ "content-type": "application/connect+json", "connect-protocol-version": "1" }),
              body: new Blob([envelope(0, new TextEncoder().encode(JSON.stringify(start))) as BlobPart]),
              signal: controller.signal,
            });
            if (!response.ok || !response.body) throw new Error(`E2B could not start the command (HTTP ${response.status}): ${await text(response)}`);
            for await (const frame of envelopes(response.body)) {
              const message = JSON.parse(new TextDecoder().decode(frame.payload)) as { event?: { data?: { stdout?: string; stderr?: string }; end?: { exitCode?: number } }; error?: { message?: string } };
              if (frame.flags & 2) { if (message.error) throw new Error(`E2B command stream failed: ${String(message.error.message ?? "unknown").slice(0, 200)}`); continue; }
              const event = message.event;
              // Past the cap the rest of the output is read off the wire and dropped, never decoded or kept.
              if (event?.data?.stdout) { if (stdout.length < OUTPUT_CAP) stdout = (stdout + Buffer.from(event.data.stdout, "base64").toString("utf8")).slice(0, OUTPUT_CAP); else truncated = true; }
              if (event?.data?.stderr) { if (stderr.length < OUTPUT_CAP) stderr = (stderr + Buffer.from(event.data.stderr, "base64").toString("utf8")).slice(0, OUTPUT_CAP); else truncated = true; }
              if (event?.end) exitCode = event.end.exitCode ?? 0;
            }
          } catch (error) {
            if (!timedOut) throw error;
          } finally {
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", relay);
          }
          return { exitCode: timedOut ? 124 : exitCode, stdout, stderr, timedOut, ...(truncated || stdout.length >= OUTPUT_CAP || stderr.length >= OUTPUT_CAP ? { outputTruncated: true } : {}) };
        },
        async writeFile(relativePath, content, signal) {
          const response = await doFetch(filesUrl(relativePath), { method: "POST", headers: envdHeaders({ "content-type": "application/octet-stream" }), body: new Blob([content as BlobPart]), ...(signal ? { signal } : {}) });
          if (!response.ok) throw new Error(`E2B refused a file upload (HTTP ${response.status}): ${await text(response)}`);
          await response.arrayBuffer().catch(() => undefined);
        },
        async readFile(relativePath, maxBytes, signal) {
          const response = await doFetch(filesUrl(relativePath), { headers: envdHeaders(), ...(signal ? { signal } : {}) });
          if (response.status === 404) return undefined;
          if (!response.ok) throw new Error(`E2B refused a file read (HTTP ${response.status}): ${await text(response)}`);
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.length > maxBytes) throw new Error(`The sandbox file is over the ${maxBytes} byte read cap.`);
          return bytes;
        },
        async destroy() {
          if (destroyed) return;
          const response = await doFetch(`${apiUrl}/sandboxes/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-api-key": options.apiKey } });
          if (response.status !== 204 && response.status !== 404 && !response.ok) throw new Error(`E2B did not confirm that sandbox ${id} was destroyed (HTTP ${response.status}). It ends on its own when its lifetime cap passes.`);
          destroyed = true;
        },
      };
      return sandbox;
    },
  };
}
