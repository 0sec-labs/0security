/**
 * Per-agent loopback bridge behind the `0 finding` and `0 agent` commands.
 *
 * The model calls these from its shell instead of having `finding` and `spawn_agent` advertised as tools:
 *
 *   0 finding add --title ... --json -        0 finding update <id> --status false-positive --reason ...
 *   0 agent run --task ...                    0 agent list | get <id> | stop <id> | wait <job>
 *
 * Both are thin clients of this endpoint. Every route dispatches into the SAME executor path the tool uses
 * (`executor.execute({ name: "finding" | "spawn_agent" })`), so scope, dedupe, validation, the cost ledger, the
 * concurrency limits, mailbox guards and the workflow tool policy are not re-implemented here.
 *
 * Shape of the guarantees:
 *   - One loopback listener and one 32-byte bearer token per agent (the root agent of a scan or console thread, and
 *     each child, which gets its own). The token reaches only that agent's executor and only the routes in
 *     {@link CLI_BRIDGE_ROUTES}; it stops working when the agent's loop ends. The listener is created inside the
 *     agent's own async context on purpose: the workflow tool policy (`allowed_tools`) is an AsyncLocalStorage value
 *     and a shared listener would run every request under the first agent's policy.
 *   - `finding update` accepts discovered, confirmed and false-positive only. The model cannot reach verified,
 *     reported or fixed through this endpoint.
 *   - Approvals: the bridge is only reachable through a `bash` call, and bash is already put through the same
 *     `beforeCommand` / operator approval gate the delegating tool needed (`ask` mode prompts per command, with the
 *     command text on screen). The bridge therefore raises no second prompt; see BRIDGE_ROUTE_CLASS in
 *     command-hook.ts for the classification each route stands for.
 *   - A spawn can outlive a bash call, so `agent run` returns a job handle when the spawn has not settled within a short
 *     grace period, and `agent wait` long-polls it with its own keepalive.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";
import type { ToolCall, ToolResult } from "./types.js";
import { TOOL_DEFINITIONS } from "./tools/index.js";

/** The only routes a bridge token can reach, each mapped to the tool it stands for. */
export const CLI_BRIDGE_ROUTES = Object.freeze({
  "finding.add": "finding",
  "finding.update": "finding",
  "agent.run": "spawn_agent",
  "agent.list": "spawn_agent",
  "agent.get": "spawn_agent",
  "agent.stop": "spawn_agent",
  "agent.wait": "spawn_agent",
} as const);
export type CliBridgeRoute = keyof typeof CLI_BRIDGE_ROUTES;

/** Statuses the model may set. verified, reported and fixed belong to the verifier and the report pipeline. */
export const CLI_BRIDGE_FINDING_STATUSES: readonly string[] = ["discovered", "confirmed", "false-positive"];

export const CLI_BRIDGE_URL_ENV = "ZERO_ENGINE_URL";
export const CLI_BRIDGE_TOKEN_ENV = "ZERO_AGENT_TOKEN";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_KEEPALIVE_MS = 10_000;
const DEFAULT_RUN_GRACE_MS = 1_500;
const DEFAULT_WAIT_MS = 25_000;
const MAX_WAIT_MS = 110_000;
const MAX_JOBS = 64;

/** Fields `finding add` accepts: the `finding` tool's parameters minus the update-only ones. */
const FINDING_ADD_KEYS: ReadonlySet<string> = new Set(
  Object.keys(TOOL_DEFINITIONS["finding"]?.parameters ?? {}).filter((key) => !["id", "status", "reason"].includes(key)),
);
/** Long fields the tool takes as JSON text; a client that sends the parsed value gets it serialized here. */
const JSON_TEXT_FIELDS = ["poc_steps", "verification_spec", "impact_assessment"] as const;

const AGENT_RUN_KEYS: ReadonlySet<string> = new Set([
  "task", "tasks", "name", "role", "model", "max_turns", "allowed_tools", "allowed_http_methods",
  "expected_workspace", "context", "wait", "agent_id",
]);

/** Minimal view of the executor the bridge drives; `ToolExecutor` satisfies it. */
export interface CliBridgeExecutor {
  execute(call: ToolCall, opts?: { signal?: AbortSignal; bridge?: boolean }): Promise<ToolResult>;
}

export interface CliBridgeOptions {
  /** Which tool families this agent may use through the bridge (default both). A disabled family answers 403. */
  allow?: { finding?: boolean; agent?: boolean };
  /** Aborts in-flight bridge calls (the loop's execution signal). */
  signal?: AbortSignal;
  /**
   * Runs after every dispatched call with the exact call and result, the way the loop's post-tool step runs after a
   * tool call (finding hooks, shadow journal, early-stop bookkeeping). Failures are swallowed: a hook never fails a save.
   */
  afterCall?: (call: ToolCall, result: ToolResult) => void | Promise<void>;
  /** Host `workerPolicy.allowedTools`: a tool the policy leaves out is refused, as it would be as a tool. */
  allowedTools?: () => readonly string[] | undefined;
  /** Whether this agent may start children (depth limit); consulted for every agent.run. */
  canDelegate?: () => boolean;
  keepAliveMs?: number;
  runGraceMs?: number;
}

export interface CliBridgeResponse { ok: boolean; output?: unknown; error?: string }

interface Job {
  id: string;
  done: boolean;
  response?: CliBridgeResponse;
  promise: Promise<CliBridgeResponse>;
}

const toResponse = (result: ToolResult): CliBridgeResponse => result.success
  ? { ok: true, output: result.output ?? null }
  : { ok: false, ...(result.output !== null && result.output !== undefined ? { output: result.output } : {}), error: result.error ?? "failed" };

const fail = (error: string): CliBridgeResponse => ({ ok: false, error });
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export class CliBridge {
  readonly token = randomBytes(32).toString("hex");
  private readonly sockets = new Set<Socket>();
  private readonly jobs = new Map<string, Job>();
  private readonly allow: { finding: boolean; agent: boolean };
  private findingQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private closing: Promise<void> | undefined;
  private urlValue = "";

  private constructor(private readonly server: Server, private readonly executor: CliBridgeExecutor, private readonly options: CliBridgeOptions) {
    this.allow = { finding: options.allow?.finding !== false, agent: options.allow?.agent !== false };
  }

  static async start(executor: CliBridgeExecutor, options: CliBridgeOptions = {}): Promise<CliBridge> {
    let bridge!: CliBridge;
    const server = createServer((req, res) => {
      void bridge.handle(req, res).catch(() => {
        if (!res.destroyed && !res.writableEnded) {
          if (!res.headersSent) res.writeHead(400);
          res.end();
        }
      });
    });
    bridge = new CliBridge(server, executor, options);
    server.on("connection", (socket: Socket) => {
      bridge.sockets.add(socket);
      socket.unref();
      socket.once("close", () => bridge.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    // A bridge never keeps the host process alive: the loop that owns it does.
    server.unref();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The agent CLI bridge did not bind a TCP port.");
    bridge.urlValue = `http://127.0.0.1:${address.port}`;
    return bridge;
  }

  get url(): string { return this.urlValue; }

  /** Environment variables the agent's shell receives. */
  get env(): Record<string, string> {
    return { [CLI_BRIDGE_URL_ENV]: this.urlValue, [CLI_BRIDGE_TOKEN_ENV]: this.token };
  }

  /** Invalidate the token and stop listening. Calls still in flight see their signal abort or finish; new ones get 503. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.jobs.clear();
    this.closing = new Promise<void>((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    });
    return this.closing;
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const expected = Buffer.from(`Bearer ${this.token}`);
    const actual = Buffer.from(header);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown> | "too-large" | "bad-json"> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return "too-large";
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (size === 0) return {};
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return isObject(parsed) ? parsed : "bad-json";
    } catch { return "bad-json"; }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body: CliBridgeResponse): void => { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body)); };
    if (this.closed) { send(503, fail("The agent has finished; this token is no longer valid.")); return; }
    if (!this.authorized(req)) { send(401, fail("Unauthorized")); return; }
    if (req.method !== "POST") { send(405, fail("POST only")); return; }
    const route = new URL(req.url ?? "/", "http://127.0.0.1").pathname.replace(/^\/v1\//, "");
    if (!Object.hasOwn(CLI_BRIDGE_ROUTES, route)) { send(404, fail(`Unknown route: ${route}`)); return; }
    const family = CLI_BRIDGE_ROUTES[route as CliBridgeRoute] === "finding" ? "finding" : "agent";
    if (!this.allow[family]) { send(403, fail(`${family === "finding" ? "finding" : "agent"} commands are not available to this agent.`)); return; }
    const toolName = CLI_BRIDGE_ROUTES[route as CliBridgeRoute];
    const denial = this.toolPolicyDenial(toolName);
    if (denial) { send(403, fail(denial)); return; }
    const body = await this.readBody(req);
    if (body === "too-large") { send(413, fail("Request body too large")); return; }
    if (body === "bad-json") { send(400, fail("Request body must be a JSON object")); return; }

    // The long routes answer with headers at once and whitespace keepalives, so no idle timer on the way cuts them off.
    const long = route === "agent.wait" || route === "agent.run";
    let timer: NodeJS.Timeout | undefined;
    if (long) {
      res.writeHead(200, { "Content-Type": "application/json" });
      timer = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write("\n"); }, this.options.keepAliveMs ?? DEFAULT_KEEPALIVE_MS);
      timer.unref?.();
    }
    let response: CliBridgeResponse;
    try { response = await this.dispatch(route as CliBridgeRoute, body); }
    catch (error) { response = fail(error instanceof Error ? error.message : String(error)); }
    if (timer) clearInterval(timer);
    if (res.destroyed || res.writableEnded) return;
    if (long) res.end(JSON.stringify(response));
    else send(200, response);
  }

  private toolPolicyDenial(name: string): string | undefined {
    const allowedTools = this.options.allowedTools?.();
    if (allowedTools !== undefined && !allowedTools.includes(name)) {
      return `The ${name} capability is not permitted for this agent by its tool policy.`;
    }
  }

  private async run(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    // A finding may have waited for a prior save after its request was admitted.
    if (this.closed || this.options.signal?.aborted) {
      return { success: false, output: null, error: "Tool call cancelled before dispatch." };
    }
    const denial = this.toolPolicyDenial(name);
    if (denial) return { success: false, output: null, error: denial };
    const call: ToolCall = { name, arguments: args };
    const result = await this.executor.execute(call, { bridge: true, ...(this.options.signal ? { signal: this.options.signal } : {}) });
    try { await this.options.afterCall?.(call, result); } catch { /* post-call bookkeeping never fails the call */ }
    return result;
  }

  /** Findings are saved one at a time per agent, as the loop saves them, so dedupe sees the previous save. */
  private serializeFinding<T>(work: () => Promise<T>): Promise<T> {
    const next = this.findingQueue.then(work, work);
    this.findingQueue = next.catch(() => undefined);
    return next;
  }

  private async dispatch(route: CliBridgeRoute, body: Record<string, unknown>): Promise<CliBridgeResponse> {
    switch (route) {
      case "finding.add": {
        const args: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(body)) {
          if (!FINDING_ADD_KEYS.has(key)) {
            return fail(`finding add: unknown field "${key}"${["id", "status", "reason"].includes(key) ? " (use finding update to change an existing finding)" : ""}`);
          }
          args[key] = value;
        }
        for (const key of JSON_TEXT_FIELDS) if (args[key] !== undefined && typeof args[key] !== "string") args[key] = JSON.stringify(args[key]);
        if (typeof args["title"] !== "string" || !args["title"].trim()) {
          return fail("finding add: title is required (also severity, category, evidence_request and evidence_response)");
        }
        return toResponse(await this.serializeFinding(() => this.run("finding", args)));
      }
      case "finding.update": {
        const id = typeof body["id"] === "string" ? body["id"].trim() : "";
        if (!id) return fail("finding update: id is required");
        const status = body["status"];
        if (typeof status !== "string" || !CLI_BRIDGE_FINDING_STATUSES.includes(status)) {
          return fail(`finding update: status must be one of ${CLI_BRIDGE_FINDING_STATUSES.join(", ")}`);
        }
        const args: Record<string, unknown> = { id, status };
        if (body["reason"] !== undefined) {
          if (typeof body["reason"] !== "string") return fail("finding update: reason must be text");
          args["reason"] = body["reason"];
        }
        const extra = Object.keys(body).find((key) => !["id", "status", "reason"].includes(key));
        if (extra) return fail(`finding update: unknown field "${extra}"`);
        return toResponse(await this.serializeFinding(() => this.run("finding", args)));
      }
      case "agent.run": {
        const args: Record<string, unknown> = { op: "spawn" };
        for (const [key, value] of Object.entries(body)) {
          if (!AGENT_RUN_KEYS.has(key)) return fail(`agent run: unknown field "${key}"`);
          args[key] = value;
        }
        if (this.options.canDelegate && !this.options.canDelegate()) return fail("This agent is at the maximum delegation depth and cannot start more agents.");
        return this.startJob(args);
      }
      case "agent.list": return toResponse(await this.run("spawn_agent", { op: "list" }));
      case "agent.get":
      case "agent.stop": {
        const op = route === "agent.get" ? "get" : "stop";
        if (op === "stop" && body["all"] === true) return toResponse(await this.run("spawn_agent", { op: "stop_all" }));
        const agentId = typeof body["agent_id"] === "string" ? body["agent_id"].trim() : "";
        if (!agentId) return fail(`agent ${op}: agent_id is required`);
        return toResponse(await this.run("spawn_agent", { op, agent_id: agentId }));
      }
      case "agent.wait": {
        const jobId = typeof body["job_id"] === "string" ? body["job_id"] : "";
        const job = this.jobs.get(jobId);
        if (!job) return fail(`agent wait: no such job "${jobId}" (it was already collected or never started)`);
        const requested = typeof body["timeout_s"] === "number" && Number.isFinite(body["timeout_s"]) ? body["timeout_s"] * 1000 : DEFAULT_WAIT_MS;
        const waitMs = Math.max(0, Math.min(requested, MAX_WAIT_MS));
        return this.settleOrRunning(job, waitMs);
      }
    }
  }

  /** Start a spawn as a job. Quick results (a validation error, a background start) come back directly; the rest as a handle. */
  private async startJob(args: Record<string, unknown>): Promise<CliBridgeResponse> {
    const job: Job = { id: `job-${randomUUID().slice(0, 8)}`, done: false, promise: undefined as unknown as Promise<CliBridgeResponse> };
    job.promise = this.run("spawn_agent", args).then(toResponse, (error: unknown) => fail(error instanceof Error ? error.message : String(error)))
      .then((response) => { job.done = true; job.response = response; return response; });
    this.jobs.set(job.id, job);
    while (this.jobs.size > MAX_JOBS) {
      const oldestDone = [...this.jobs.values()].find((entry) => entry.done);
      if (!oldestDone) break;
      this.jobs.delete(oldestDone.id);
    }
    const outcome = await this.settleOrRunning(job, this.options.runGraceMs ?? DEFAULT_RUN_GRACE_MS);
    return outcome;
  }

  private async settleOrRunning(job: Job, waitMs: number): Promise<CliBridgeResponse> {
    if (!job.done && waitMs > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([job.promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); timer.unref?.(); })]);
      if (timer) clearTimeout(timer);
    }
    if (job.done) {
      this.jobs.delete(job.id);
      return job.response!;
    }
    return { ok: true, output: { jobId: job.id, status: "running", message: `Still running. Collect the result with: 0 agent wait ${job.id}` } };
  }
}

/** What the executor holds for an attached bridge. */
export interface CliBridgeRegistration {
  readonly env: Record<string, string>;
  readonly url: string;
  readonly token: string;
  dispose(): Promise<void>;
}

/** Whether the bridge is on. `ZERO_CLI_BRIDGE=0` turns it off (the tools keep working in full mode). */
export function cliBridgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["ZERO_CLI_BRIDGE"]?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}

/** Start a bridge for one agent. Call it from the agent's own async context (see the file comment). */
export async function registerCliBridge(executor: CliBridgeExecutor, options: CliBridgeOptions = {}): Promise<CliBridgeRegistration> {
  const bridge = await CliBridge.start(executor, options);
  return { env: bridge.env, url: bridge.url, token: bridge.token, dispose: () => bridge.close() };
}
