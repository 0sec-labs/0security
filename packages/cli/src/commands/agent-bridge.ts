/**
 * `0 finding add|update` and `0 agent run|list|get|stop|wait`: the model's shell commands for recording findings and
 * delegating. Thin clients of the per-agent loopback bridge the engine starts for each agent (the engine's
 * agent/cli-bridge.ts): ZERO_ENGINE_URL names the endpoint, ZERO_AGENT_TOKEN is that agent's own bearer token, and both
 * exist only inside an agent's bash tool. Outside one the commands say so and fail.
 *
 * Both are hidden from `--help` and the docs (the manifest marks them hidden): they are an agent interface, not a user
 * one. `finding` is deliberately not `findings`, the user-facing group.
 *
 * Long text fields (poc_steps, verification_spec, impact_assessment, evidence) are easier to send as JSON on stdin than
 * as shell-quoted flags, so `--json -` reads one JSON object from stdin and `--file <path>` reads it from a file; flags
 * given next to it override its fields.
 */
import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { Option } from "commander";
import { UsageError, finishWithError } from "./output.js";

export const BRIDGE_URL_ENV = "ZERO_ENGINE_URL";
export const BRIDGE_TOKEN_ENV = "ZERO_AGENT_TOKEN";
/** What `finding update` may set; the engine enforces the same list. */
export const MODEL_FINDING_STATUSES = ["discovered", "confirmed", "false-positive"] as const;
const REQUEST_TIMEOUT_MS = 150_000;

export interface BridgeDeps {
  out(text: string): void;
  err(text: string): void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Reads all of stdin. */
  readStdin?: () => Promise<string>;
  readFile?: (path: string) => string;
}

const defaults: BridgeDeps = { out: (text) => process.stdout.write(`${text}\n`), err: (text) => process.stderr.write(`${text}\n`) };

interface BridgeResponse { ok: boolean; output?: unknown; error?: string }

function loopback(url: URL): boolean {
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

/** One call to a bridge route. The token is only ever sent to a loopback address. */
export async function callBridge(route: string, body: Record<string, unknown>, deps: BridgeDeps = defaults): Promise<BridgeResponse> {
  const env = deps.env ?? process.env;
  const base = env[BRIDGE_URL_ENV];
  const token = env[BRIDGE_TOKEN_ENV];
  if (!base || !token) throw new UsageError(`This command only works inside an agent's shell: ${BRIDGE_URL_ENV} and ${BRIDGE_TOKEN_ENV} are not set.`);
  let url: URL;
  try { url = new URL(`/v1/${route}`, base); } catch { throw new UsageError(`${BRIDGE_URL_ENV} is not a valid URL.`); }
  if (!loopback(url)) throw new UsageError(`${BRIDGE_URL_ENV} must point at the local engine (http://127.0.0.1:<port>).`);
  const doFetch = deps.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`The agent bridge is not reachable (${error instanceof Error ? error.message : String(error)}). The agent that started this shell may have finished.`);
  }
  const text = (await response.text()).trim();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`The agent bridge answered with something that is not JSON (HTTP ${response.status}).`); }
  if (!parsed || typeof parsed !== "object" || typeof (parsed as BridgeResponse).ok !== "boolean") throw new Error(`Unexpected answer from the agent bridge (HTTP ${response.status}).`);
  return parsed as BridgeResponse;
}

/** Print the bridge answer: JSON on stdout for success, the error on stderr with exit 1. */
function report(response: BridgeResponse, deps: BridgeDeps): void {
  if (response.ok) {
    deps.out(JSON.stringify(response.output ?? null, null, 2));
    return;
  }
  deps.err(response.error ?? "failed");
  process.exitCode = 1;
}

async function readJsonObject(source: { json?: string; file?: string }, deps: BridgeDeps): Promise<Record<string, unknown>> {
  if (source.json === undefined && source.file === undefined) return {};
  if (source.json !== undefined && source.file !== undefined) throw new UsageError("Give --json or --file, not both.");
  let text: string;
  if (source.file !== undefined) text = (deps.readFile ?? ((path) => readFileSync(path, "utf8")))(source.file);
  else if (source.json === "-") text = await (deps.readStdin ?? readAllStdin)();
  else text = source.json!;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new UsageError(`${source.file !== undefined ? "--file" : "--json"} must hold one valid JSON object.`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError("The JSON must be one object of fields.");
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key.replace(/-/g, "_"), value]));
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const number = (flag: string, value: string): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`${flag} must be a number.`);
  return parsed;
};

// ── finding ──

/** `--flag` -> tool argument, with how the value is read. */
const FINDING_FLAGS: ReadonlyArray<readonly [flag: string, key: string, kind: "text" | "number"]> = [
  ["title", "title", "text"], ["description", "description", "text"], ["severity", "severity", "text"], ["category", "category", "text"],
  ["template-id", "template_id", "text"], ["evidence-request", "evidence_request", "text"], ["evidence-response", "evidence_response", "text"],
  ["evidence-analysis", "evidence_analysis", "text"], ["source-path", "source_path", "text"], ["source-start-line", "source_start_line", "number"],
  ["source-end-line", "source_end_line", "number"], ["source-original", "source_original", "text"], ["suggested-replacement", "suggested_replacement", "text"],
  ["fix-explanation", "fix_explanation", "text"], ["poc-steps", "poc_steps", "text"], ["verification-spec", "verification_spec", "text"],
  ["impact-assessment", "impact_assessment", "text"], ["confidence", "confidence", "number"], ["cve", "cve", "text"], ["cwe", "cwe", "text"],
  ["cvss", "cvss", "text"], ["cvss-score", "cvss_score", "number"], ["evidence-paths", "evidence_paths", "text"],
];
const camel = (flag: string): string => flag.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());

export interface FindingAddOptions { json?: string; file?: string; [key: string]: unknown }

export async function runFindingAdd(options: FindingAddOptions, deps: BridgeDeps = defaults): Promise<void> {
  try {
    const body = await readJsonObject(options, deps);
    for (const [flag, key, kind] of FINDING_FLAGS) {
      const value = options[camel(flag)];
      if (typeof value !== "string") continue;
      body[key] = kind === "number" ? number(`--${flag}`, value) : value;
    }
    report(await callBridge("finding.add", body, deps), deps);
  } catch (error) { finishWithError(error, deps, false); }
}

export interface FindingUpdateOptions { status?: string; reason?: string }

export async function runFindingUpdate(id: string, options: FindingUpdateOptions, deps: BridgeDeps = defaults): Promise<void> {
  try {
    if (!options.status || !(MODEL_FINDING_STATUSES as readonly string[]).includes(options.status)) {
      throw new UsageError(`--status must be one of ${MODEL_FINDING_STATUSES.join(", ")}.`);
    }
    if (options.status === "false-positive" && !options.reason?.trim()) throw new UsageError("--reason <text> is required with --status false-positive: say why, citing the code.");
    report(await callBridge("finding.update", { id, status: options.status, ...(options.reason !== undefined ? { reason: options.reason } : {}) }, deps), deps);
  } catch (error) { finishWithError(error, deps, false); }
}

// ── agent ──

const list = (value: string): string[] => value.split(",").map((item) => item.trim()).filter(Boolean);

/** `<path>#<head>[#<origin>]` or a JSON object. */
export function parseExpectedWorkspace(value: string): Record<string, string> {
  const text = value.trim();
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, string>;
    } catch { /* fall through to the usage error */ }
    throw new UsageError("--expected-workspace JSON must be an object with path and head.");
  }
  const [path, head, origin] = text.split("#");
  if (!path || !head) throw new UsageError("--expected-workspace is <path>#<head> (optionally #<origin>) or a JSON object with path and head.");
  return { path, head, ...(origin ? { origin } : {}) };
}

export interface AgentRunOptions {
  task?: string; name?: string; role?: string; model?: string; maxTurns?: string; allowedTools?: string; allowedHttpMethods?: string;
  expectedWorkspace?: string; context?: string; wait?: boolean; agentId?: string; json?: string; file?: string;
}

export async function runAgentRun(options: AgentRunOptions, deps: BridgeDeps = defaults): Promise<void> {
  try {
    const body = await readJsonObject(options, deps);
    const set = (key: string, value: unknown): void => { if (value !== undefined) body[key] = value; };
    set("task", options.task); set("name", options.name); set("role", options.role); set("model", options.model);
    if (options.maxTurns !== undefined) set("max_turns", number("--max-turns", options.maxTurns));
    if (options.allowedTools !== undefined) set("allowed_tools", list(options.allowedTools));
    if (options.allowedHttpMethods !== undefined) set("allowed_http_methods", list(options.allowedHttpMethods).map((method) => method.toUpperCase()));
    if (options.expectedWorkspace !== undefined) set("expected_workspace", parseExpectedWorkspace(options.expectedWorkspace));
    set("context", options.context); set("agent_id", options.agentId);
    if (options.wait === true) body["wait"] = true;
    if (body["task"] === undefined && body["tasks"] === undefined) throw new UsageError("--task <text> is required (or a JSON object with task or tasks on stdin: --json -).");
    report(await callBridge("agent.run", body, deps), deps);
  } catch (error) { finishWithError(error, deps, false); }
}

export async function runAgentList(deps: BridgeDeps = defaults): Promise<void> {
  try { report(await callBridge("agent.list", {}, deps), deps); } catch (error) { finishWithError(error, deps, false); }
}

export async function runAgentGet(id: string, deps: BridgeDeps = defaults): Promise<void> {
  try { report(await callBridge("agent.get", { agent_id: id }, deps), deps); } catch (error) { finishWithError(error, deps, false); }
}

export async function runAgentStop(id: string | undefined, options: { all?: boolean }, deps: BridgeDeps = defaults): Promise<void> {
  try {
    if (options.all !== true && !id) throw new UsageError("Name the agent to stop (0 agent stop <id>) or pass --all.");
    report(await callBridge("agent.stop", options.all === true ? { all: true } : { agent_id: id }, deps), deps);
  } catch (error) { finishWithError(error, deps, false); }
}

export async function runAgentWait(job: string, options: { timeout?: string }, deps: BridgeDeps = defaults): Promise<void> {
  try {
    report(await callBridge("agent.wait", { job_id: job, ...(options.timeout !== undefined ? { timeout_s: number("--timeout", options.timeout) } : {}) }, deps), deps);
  } catch (error) { finishWithError(error, deps, false); }
}

export function registerFindingBridgeCommand(program: Command, deps: BridgeDeps = defaults): void {
  const finding = program.command("finding").description("Record or update a finding from an agent's shell (agent interface)");
  const add = finding.command("add").description("Save a finding; prints {findingId, message}")
    .option("--json <source>", "Read the fields as one JSON object: `-` for stdin, or the JSON text")
    .option("--file <path>", "Read the fields as one JSON object from a file");
  for (const [flag, , kind] of FINDING_FLAGS) add.addOption(new Option(`--${flag} <${kind === "number" ? "n" : "text"}>`));
  add.addHelpText("after", "\nRequired: title, severity, category, evidence_request, evidence_response. Put long fields (poc_steps, verification_spec, impact_assessment) in JSON on stdin: 0 finding add --json - <<'EOF' ... EOF. Flags override the JSON.")
    .action(async (options: FindingAddOptions) => { await runFindingAdd(options, deps); });
  finding.command("update").description("Set a finding's status").argument("<id>", "Finding id")
    .requiredOption("--status <status>", MODEL_FINDING_STATUSES.join(" | "))
    .option("--reason <text>", "Why (required with false-positive)")
    .action(async (id: string, options: FindingUpdateOptions) => { await runFindingUpdate(id, options, deps); });
}

export function registerAgentBridgeCommand(program: Command, deps: BridgeDeps = defaults): void {
  const agent = program.command("agent").description("Start and manage helper agents from an agent's shell (agent interface)");
  agent.command("run").description("Start a helper agent; prints its result, or a job id while it runs")
    .option("--task <text>", "Self-contained task for the helper")
    .option("--name <name>", "Display name")
    .option("--role <role>", "Operator-configured model role")
    .option("--model <id>", "Model id, within the parent's approved choices")
    .option("--max-turns <n>", "Turn budget")
    .option("--allowed-tools <list>", "Comma-separated tool allowlist for the helper and its descendants")
    .option("--allowed-http-methods <list>", "Comma-separated HTTP methods the helper may use")
    .option("--expected-workspace <spec>", "<path>#<head>[#<origin>] or JSON: the checkout the helper must find")
    .option("--context <text>", "Shared background for the task")
    .option("--agent-id <id>", "Send a follow-up task to this running helper (with --task only)")
    .option("--wait", "Block the helper's result behind `0 agent wait <job>` instead of backgrounding it")
    .option("--json <source>", "Read the arguments as one JSON object (task or tasks): `-` for stdin")
    .option("--file <path>", "Read the arguments as one JSON object from a file")
    .action(async (options: AgentRunOptions) => { await runAgentRun(options, deps); });
  agent.command("list").description("List the helpers this agent started").action(async () => { await runAgentList(deps); });
  agent.command("get").description("Show one helper").argument("<id>", "Agent id").action(async (id: string) => { await runAgentGet(id, deps); });
  agent.command("stop").description("Stop one helper, or all of them").argument("[id]", "Agent id").option("--all", "Stop every helper")
    .action(async (id: string | undefined, options: { all?: boolean }) => { await runAgentStop(id, options, deps); });
  agent.command("wait").description("Wait for a job from `agent run`; prints the result, or the job id again if it is still running")
    .argument("<job>", "Job id").option("--timeout <seconds>", "Longest wait before reporting `running` (default 25, at most 110)")
    .action(async (job: string, options: { timeout?: string }) => { await runAgentWait(job, options, deps); });
}
