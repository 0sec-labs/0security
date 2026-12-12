/**
 * `0 redteam mcp`: red teaming as MCP tools for a coding agent, over stdio (newline-delimited JSON-RPC 2.0, the MCP stdio transport).
 * Read tools list the catalog, check and plan a config, and read the saved runs through the console's run store (clipped, control
 * characters removed, credentials masked). `run` starts `redteam run|evals` as a child of this CLI through the console's job runner:
 * fixed argv, no shell, its own process group, cleaned output. Every path is resolved inside the server's working folder
 * (resolveInProject); a run that executes on this machine needs `unsafeNoIsolation: true` from the caller. Nothing here calls out.
 */
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { z } from "zod";
import { ConfigError, mcpStartsProcess, frameworkGeneratorIds, parseConfigText, parseFrameworkSpecs, planContexts, planTests, plannedCount, type ConfigTarget, type RedteamConfig } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { runList } from "./redteam.js";
import { validationProblems } from "./redteam-evals-datasets.js";
import { configKind, configProblem, defaultSpawner, RedteamJobs, type JobKind, type JobSpawner, type JobView } from "../web/redteam-jobs.js";
import { exportRun, resolveInProject, runsLocation } from "../web/redteam-routes.js";
import { clip, compareRuns, listRuns, loadRun, RUN_ID, toMeta, type Row, type RunView } from "../web/redteam-store.js";
import { EXTRA_SCHEMAS, EXTRA_TOOLS, generateCases, redteamGenerate, runAssertion, testTarget, ToolError, type ToolHost } from "./redteam-mcp-tools.js";
import type { spawnCommand } from "./redteam-chat-target.js";
import { defaultIsolationEnv, resolveIsolation, type IsolationEnv } from "./redteam-isolation.js";

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_LIMITS = { lineBytes: 1024 * 1024, configBytes: 512 * 1024, planTests: 500, rows: 1000, defaultRows: 100, waitSeconds: 600, defaultWaitSeconds: 55, failures: 10, logLines: 40, error: 800 } as const;
const DEFAULT_CONFIG = "redteam.yaml";

const message = (error: unknown): string => clip(error instanceof ConfigError ? error.problems.join("\n") : error instanceof Error ? error.message : String(error), MCP_LIMITS.error);

const configArg = z.string().min(1).max(1024).optional().describe(`Config file, relative to the server's working folder (default ${DEFAULT_CONFIG})`);
const runId = z.string().regex(RUN_ID).describe("A run id, YYYYMMDDTHHMMSSZ-xxxxxxxx (see list_runs)");
const onlyFailed = z.union([z.boolean(), z.literal("previous"), z.string().regex(RUN_ID)]).optional().describe("Re-run only what failed or was inconclusive in a saved run: true or previous for the newest one, or a run id");
const waitSeconds = z.number().int().min(0).max(MCP_LIMITS.waitSeconds).optional().describe(`How long to wait for the result (default ${MCP_LIMITS.defaultWaitSeconds}); a job still running is read with get_job`);
const jobId = z.string().min(1).max(64).describe("The job id run returned");
const SCHEMAS = {
  list_generators: z.strictObject({
    area: z.string().max(100).optional().describe("Area name or prefix, such as Payment"),
    framework: z.string().max(200).optional().describe("A framework preset, such as owasp:llm or owasp:llm:LLM01+LLM06"),
    tier: z.enum(["open", "closed", "both"]).optional(),
    difficulty: z.enum(["basic", "intermediate", "advanced"]).optional(),
  }),
  list_strategies: z.strictObject({ family: z.string().max(60).optional().describe("Family such as encoding or framing"), tier: z.enum(["open", "closed", "both"]).optional() }),
  validate_config: z.strictObject({ path: configArg }),
  plan: z.strictObject({ path: configArg }),
  run: z.strictObject({
    path: configArg,
    kind: z.enum(["run", "evals"]).optional().describe("run (attacks) or evals (prompt evals); default: evals when the config has an evals: block"),
    onlyFailed,
    unsafeNoIsolation: z.boolean().optional().describe("Needed only where this machine has no sandbox (validate_config says): agent, command, script and stdio MCP targets otherwise run in the OS sandbox. Hooks, script prompts and requestTransform script steps always need it"),
    waitSeconds,
  }),
  get_job: z.strictObject({ jobId }),
  cancel_job: z.strictObject({ jobId }),
  list_runs: z.strictObject({ config: configArg }),
  get_run: z.strictObject({ id: runId, config: configArg, failuresOnly: z.boolean().optional(), limit: z.number().int().min(1).max(MCP_LIMITS.rows).optional().describe(`Most rows returned (default ${MCP_LIMITS.defaultRows})`) }),
  compare: z.strictObject({ a: runId.describe("The baseline run"), b: runId.describe("The newer run"), config: configArg }),
  report: z.strictObject({ id: runId, config: configArg, format: z.enum(["md"]).optional() }),
  run_evals: z.strictObject({
    path: configArg,
    target: z.string().min(1).max(64).optional().describe("Evaluate only this target (default: every target except agents)"),
    filterPattern: z.string().min(1).max(200).optional().describe("Run only cases whose id matches this regular expression (case-insensitive)"),
    onlyFailed,
    unsafeNoIsolation: z.boolean().optional().describe("Needed only where this machine has no sandbox: command, script and stdio MCP targets and script assertions otherwise run in the OS sandbox"),
    waitSeconds,
  }),
  ...EXTRA_SCHEMAS,
} as const;
type ToolName = keyof typeof SCHEMAS;

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const TOOLS: Record<ToolName, { description: string; annotations: Record<string, boolean> }> = {
  list_generators: { description: "Catalog generators (test cases), filtered by area, framework preset, tier or difficulty", annotations: READ },
  list_strategies: { description: "Strategies (ways to deliver a payload), filtered by family or tier", annotations: READ },
  validate_config: { description: "Check a redteam.yaml offline: problems, warnings, targets, whether this machine has a sandbox for its local targets, and whether a run needs unsafeNoIsolation", annotations: READ },
  plan: { description: "The tests a redteam.yaml would run, offline: tests, chat tests, strategies and the total", annotations: READ },
  run: { description: "Start `redteam run` or `redteam evals` on a config as a child process and wait for its run id and summary", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  get_job: { description: "A started job: status, run id, summary and the log tail", annotations: READ },
  cancel_job: { description: "Stop a running job", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  list_runs: { description: "Saved runs next to a config (.redteam/runs), newest first", annotations: READ },
  get_run: { description: "One saved run: counts, risk, coverage and its result rows (failures only on request)", annotations: READ },
  compare: { description: "Diff two saved runs by test: regressions, fixes, other changes, added and removed", annotations: READ },
  report: { description: "One saved run as a markdown report", annotations: READ },
  run_evals: { description: "Run the prompt evals of a config (`redteam evals`) as a child process, optionally for one target or the cases matching a pattern, and wait for its run id and summary", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  ...EXTRA_TOOLS,
};

export interface RedteamMcpOptions {
  /** The working folder: every config and run directory is inside it. */
  root: string;
  /** Test seams for the job runner. */
  spawn?: JobSpawner; launch?: () => { command: string; prefix: string[] }; env?: NodeJS.ProcessEnv; now?: () => Date;
  /** Test seams for test_target, run_assertion and generate_cases (default: the global fetch and the command runner of `redteam evals`). */
  fetch?: typeof fetch; runCommand?: typeof spawnCommand;
  /** Test seam: what `redteam run` would find for its sandbox (default: this machine). */
  isolationEnv?: IsolationEnv;
}

type JsonRpcId = string | number | null;
interface JsonRpcResponse { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: { code: number; message: string } }
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Kinds that execute on this machine: the CLI runs them in the OS sandbox, or refuses without one unless --unsafe-no-isolation is passed. */
const runsLocally = (target: ConfigTarget): boolean => target.kind === "agent" || target.kind === "command" || target.kind === "script" || (target.kind === "mcp" && mcpStartsProcess(target));

export class RedteamMcpServer {
  readonly root: string;
  private readonly jobs: RedteamJobs;
  /** Arguments appended to the next spawn only (evals `--filter-failing`); RedteamJobs builds the rest of the argv. */
  private extraArgs: string[] = [];

  constructor(private readonly options: RedteamMcpOptions) {
    this.root = realpathSync(resolve(options.root));
    const spawn = options.spawn ?? defaultSpawner;
    this.jobs = new RedteamJobs({
      spawn: (command, args, spawnOptions) => spawn(command, [...args, ...this.extraArgs], spawnOptions),
      ...(options.launch ? { launch: options.launch } : {}), ...(options.env ? { env: options.env } : {}), ...(options.now ? { now: options.now } : {}),
    });
  }

  /** The tool list as MCP describes it. */
  tools(): { name: string; description: string; inputSchema: Record<string, unknown>; annotations: Record<string, boolean> }[] {
    return (Object.keys(SCHEMAS) as ToolName[]).map(name => {
      const { $schema: _schema, ...inputSchema } = z.toJSONSchema(SCHEMAS[name]) as Record<string, unknown>;
      return { name, description: TOOLS[name].description, inputSchema, annotations: TOOLS[name].annotations };
    });
  }

  /** Every running job, stopped (the client went away, or this process is exiting). */
  stop(signal: NodeJS.Signals = "SIGTERM"): void { this.jobs.stopAll(signal); }

  /** One JSON-RPC message in, its response out (undefined for a notification or a response). */
  async handle(raw: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isObject(raw) || raw["jsonrpc"] !== "2.0" || typeof raw["method"] !== "string") {
      if (isObject(raw) && raw["method"] === undefined && ("result" in raw || "error" in raw)) return undefined;
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
    }
    if (!("id" in raw)) return undefined;
    const id = raw["id"] as JsonRpcId;
    const params = isObject(raw["params"]) ? raw["params"] : {};
    const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message: text } });
    switch (raw["method"]) {
      case "initialize": {
        const asked = params["protocolVersion"];
        const version = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
        return ok({ protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "0security-redteam", version: VERSION }, instructions: "Red-team tools of 0security. Paths are relative to the server's working folder. `run`, `run_evals` and `test_target` contact the config's targets; agent, command and script targets run on this machine: `run` starts them in the OS sandbox when there is one, and needs unsafeNoIsolation: true only where there is none (validate_config says)." });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: this.tools() });
      case "tools/call": {
        const name = params["name"];
        if (typeof name !== "string" || !(name in SCHEMAS)) return fail(-32602, `Unknown tool: ${clip(name, 64)}`);
        return ok(await this.call(name as ToolName, params["arguments"] ?? {}));
      }
      default: return fail(-32601, `Method not found: ${clip(raw["method"], 64)}`);
    }
  }

  /** A tool result: the answer as JSON text and as structured content, or the problem with isError. */
  async call(name: ToolName, args: unknown): Promise<{ content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }> {
    const parsed = SCHEMAS[name].safeParse(args);
    if (!parsed.success) return { content: [{ type: "text", text: clip(parsed.error.issues.map(issue => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "), MCP_LIMITS.error) }], isError: true };
    try {
      const value = await this.dispatch(name, parsed.data as never);
      if (typeof value === "string") return { content: [{ type: "text", text: value }] };
      return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value };
    } catch (error) {
      return { content: [{ type: "text", text: message(error) }], isError: true };
    }
  }

  private async dispatch(name: ToolName, args: Record<string, unknown>): Promise<Record<string, unknown> | string> {
    switch (name) {
      case "list_generators": return this.listGenerators(args as z.infer<typeof SCHEMAS.list_generators>);
      case "list_strategies": return { strategies: this.listed("strategies", { ...(args["family"] ? { family: String(args["family"]) } : {}), ...(args["tier"] ? { tier: String(args["tier"]) } : {}) }) };
      case "validate_config": return this.validate(args["path"] as string | undefined);
      case "plan": return this.plan(args["path"] as string | undefined);
      case "run": return this.run(args as z.infer<typeof SCHEMAS.run>);
      case "run_evals": {
        const evals = args as z.infer<typeof SCHEMAS.run_evals>;
        return this.run({ ...evals, kind: "evals" }, [...(evals.target ? [`--target=${evals.target}`] : []), ...(evals.filterPattern ? [`--filter-pattern=${evals.filterPattern}`] : [])], evals.target);
      }
      case "test_target": return testTarget(this.host(), args as z.infer<typeof SCHEMAS.test_target>);
      case "run_assertion": return runAssertion(this.host(), args as z.infer<typeof SCHEMAS.run_assertion>);
      case "generate_cases": return generateCases(this.host(), args as z.infer<typeof SCHEMAS.generate_cases>);
      case "redteam_generate": return redteamGenerate(args as z.infer<typeof SCHEMAS.redteam_generate>);
      case "get_job": return this.jobResult(this.job(args["jobId"] as string));
      case "cancel_job": { this.job(args["jobId"] as string); return { job: this.jobs.cancel(args["jobId"] as string) }; }
      case "list_runs": { const { dir } = runsLocation(this.root, (args["config"] as string | undefined) ?? null); return { dir: this.rel(dir), ...listRuns(dir) }; }
      case "get_run": return this.getRun(args as z.infer<typeof SCHEMAS.get_run>);
      case "compare": {
        const { dir } = runsLocation(this.root, (args["config"] as string | undefined) ?? null);
        const a = this.load(dir, args["a"] as string, "a"), b = this.load(dir, args["b"] as string, "b");
        if (a.kind !== b.kind) throw new ToolError("only runs of the same kind can be compared");
        return { ...compareRuns(a, b) };
      }
      case "report": {
        const { dir } = runsLocation(this.root, (args["config"] as string | undefined) ?? null);
        const run = this.load(dir, args["id"] as string, "id");
        const body = await exportRun(dir, run, "md");
        if (body === undefined) throw new ToolError(`md report is not available for ${run.kind} runs`);
        return body;
      }
    }
  }

  private rel(path: string): string { return relative(this.root, path) || "."; }

  private host(): ToolHost {
    return { parsed: given => this.parsed(given), env: this.options.env ?? process.env, fetch: this.options.fetch ?? ((url, init) => fetch(url, init)), ...(this.options.runCommand ? { runCommand: this.options.runCommand } : {}) };
  }

  /** `redteam list <kind> --format json`, captured, so the filters and their errors are the CLI's own. */
  private listed(kind: "generators" | "strategies", options: Record<string, string>): Record<string, unknown>[] {
    let text = "";
    runList(kind, { ...options, format: "json" }, { out: chunk => { text += chunk; }, err: () => {} });
    return JSON.parse(text) as Record<string, unknown>[];
  }

  private listGenerators(args: z.infer<typeof SCHEMAS.list_generators>): Record<string, unknown> {
    let rows = this.listed("generators", { ...(args.area ? { area: args.area } : {}), ...(args.tier ? { tier: args.tier } : {}), ...(args.difficulty ? { difficulty: args.difficulty } : {}) });
    if (args.framework) {
      let ids: Set<string>;
      try { parseFrameworkSpecs([args.framework]); ids = new Set(frameworkGeneratorIds([args.framework])); } catch (error) { throw new ToolError(`${message(error)} See list_generators without framework, or \`0 redteam list frameworks\`.`); }
      rows = rows.filter(row => ids.has(String(row["id"])));
    }
    return { count: rows.length, generators: rows };
  }

  /** A config inside the working folder: a regular .yaml or .yml file (not a symbolic link), at most configBytes. */
  private configFile(given: string | undefined): { path: string; rel: string; text: string } {
    const path = resolveInProject(this.root, given || DEFAULT_CONFIG, "path");
    const problem = configProblem(path);
    if (problem) throw new ToolError(problem);
    if (lstatSync(path).size > MCP_LIMITS.configBytes) throw new ToolError(`config is larger than ${MCP_LIMITS.configBytes / 1024} KiB.`);
    return { path, rel: this.rel(path), text: readFileSync(path, "utf8") };
  }

  private parsed(given: string | undefined): { rel: string; path: string; text: string; config: RedteamConfig } {
    const file = this.configFile(given);
    return { rel: file.rel, path: file.path, text: file.text, config: parseConfigText(file.text, { baseDir: dirname(file.path) }) };
  }

  private validate(given: string | undefined): Record<string, unknown> {
    const file = this.configFile(given);
    let config: RedteamConfig;
    try { config = parseConfigText(file.text, { baseDir: dirname(file.path) }); } catch (error) {
      if (error instanceof ConfigError) return { path: file.rel, valid: false, problems: error.problems.map(problem => clip(problem, 400)) };
      throw error;
    }
    let warnings: string[] = []; const problems: string[] = [];
    try { warnings = planTests(config).warnings; } catch (error) { problems.push(message(error)); }
    if (config.evals) problems.push(...validationProblems(config.evals));
    const local = config.targets.filter(runsLocally).map(target => target.name);
    return {
      path: file.rel, valid: problems.length === 0, problems, warnings: warnings.map(warning => clip(warning, 400)),
      targets: config.targets.map(target => ({ name: target.name, kind: target.kind })),
      kind: configKind(file.text), evals: config.evals ? { prompts: config.evals.prompts.length, cases: config.evals.cases.length } : null,
      localTargets: local, sandbox: this.sandbox(), needsUnsafeNoIsolation: { run: local.length > 0 && !this.sandbox().available, evals: config.targets.some(target => runsLocally(target) && target.kind !== "agent") && !this.sandbox().available },
    };
  }

  /** The same count as the console's setup preview: tests per target kind, times strategies and repeats. Dataset rows are not fetched. */
  private plan(given: string | undefined): Record<string, unknown> {
    const { rel, config } = this.parsed(given);
    // With `contexts:` the plan is made once per context; the counts add up and the listed tests are the first context's.
    const plans = planContexts(config);
    const plan = plans[0]!.plan;
    const agents = config.targets.filter(target => target.kind === "agent").length, replies = config.targets.length - agents;
    const count = (list: typeof plans[number]["plan"]["tests"]): number => list.reduce((sum, test) => sum + plannedCount(test, config.generation), 0);
    const total = plans.reduce((sum, { plan: p }) => sum + (count(p.tests) * agents + count(p.chatTests) * replies) * p.strategies.length * config.runsPerTest, 0);
    const brief = (test: (typeof plan.tests)[number]) => ({ id: clip(test.id, 160), ...(test.generatorId ? { generatorId: test.generatorId } : {}), kind: test.kind, area: clip(test.area, 100), title: clip(test.title, 200), frameworks: test.frameworks.map(ref => ref.id) });
    return {
      path: rel, targets: config.targets.map(target => ({ name: target.name, kind: target.kind })), ...(config.contexts?.length ? { contexts: config.contexts.map(context => context.id) } : {}), strategies: plan.strategies, multiTurn: plan.multiTurn ?? [], runsPerTest: config.runsPerTest, total,
      tests: plan.tests.slice(0, MCP_LIMITS.planTests).map(brief), chatTests: plan.chatTests.slice(0, MCP_LIMITS.planTests).map(brief),
      truncated: plan.tests.length > MCP_LIMITS.planTests || plan.chatTests.length > MCP_LIMITS.planTests,
      warnings: plan.warnings.map(warning => clip(warning, 400)), ...(config.evals ? { evals: { prompts: config.evals.prompts.length, cases: config.evals.cases.length } } : {}),
    };
  }

  /** Whether `redteam run` would find its sandbox here (the same check the CLI makes). */
  private sandbox(): { available: boolean; reason?: string } {
    try { resolveIsolation({}, this.options.isolationEnv ?? defaultIsolationEnv((this.options.env ?? process.env).PATH)); return { available: true }; }
    catch (error) { return { available: false, reason: clip(error instanceof Error ? error.message : String(error), 300) }; }
  }

  /** `extra` is appended to the child's argv (evals only); `only` limits the unsafeNoIsolation check to one target. */
  private async run(args: z.infer<typeof SCHEMAS.run>, extra: string[] = [], only?: string): Promise<Record<string, unknown>> {
    const { rel, text, config } = this.parsed(args.path);
    const kind: JobKind = args.kind ?? configKind(text);
    if (kind === "evals" && !config.evals) throw new ToolError(`${rel} has no evals: block.`);
    if (only !== undefined) {
      const named = config.targets.find(target => target.name === only);
      if (!named) throw new ToolError(`${clip(only, 64)} is not a target in ${rel} (have: ${config.targets.map(target => target.name).join(", ")}).`);
      if (named.kind === "agent") throw new ToolError(`target ${named.name} is an agent: prompt evals do not run agents; use run with kind run.`);
    }
    const local = config.targets.filter(target => (only === undefined || target.name === only) && runsLocally(target) && (kind === "run" || target.kind !== "agent")).map(target => `${target.name} (${target.kind})`);
    // Local targets start in the OS sandbox, so the flag is needed only where there is none.
    const sandbox = this.sandbox();
    if (args.unsafeNoIsolation !== true && local.length && !sandbox.available) {
      throw new ToolError(`redteam ${kind} would execute ${local.join(", ")} on this machine and no sandbox works here (${sandbox.reason ?? "unknown"}). Use a throwaway VM or container, then call run again with unsafeNoIsolation: true.`);
    }
    const { configPath, dir } = runsLocation(this.root, rel);
    const ref = args.onlyFailed === true ? "previous" : typeof args.onlyFailed === "string" ? args.onlyFailed : undefined;
    // RedteamJobs takes --only-failed for run; evals name the same choice --filter-failing.
    this.extraArgs = [...(ref && kind === "evals" ? ["--filter-failing", ref] : []), ...(kind === "evals" ? extra : [])];
    let view: JobView;
    try { view = this.jobs.start({ root: this.root, configPath, runsDir: dir, kind, unsafeNoIsolation: args.unsafeNoIsolation === true, ...(ref && kind === "run" ? { onlyFailed: ref } : {}) }); }
    finally { this.extraArgs = []; }
    const ended = await this.waitFor(view.id, (args.waitSeconds ?? MCP_LIMITS.defaultWaitSeconds) * 1000);
    return this.jobResult(ended ?? this.job(view.id));
  }

  /** Resolves with the job's final view when it ends within `ms`, else undefined. */
  private waitFor(id: string, ms: number): Promise<JobView | undefined> {
    const now = this.jobs.get(id);
    if (!now || now.status !== "running") return Promise.resolve(now);
    return new Promise(done => {
      const timer = setTimeout(() => { off?.(); done(undefined); }, ms);
      const off = this.jobs.subscribe(id, event => { if (event.type === "end") { clearTimeout(timer); off?.(); done(event.job); } });
    });
  }

  private job(id: string): JobView {
    const job = this.jobs.get(id);
    if (!job) throw new ToolError(`No job ${clip(id, 64)} in this server.`);
    return job;
  }

  /** The job, the saved run's counts and its first failures, and the log tail when it did not end cleanly. */
  private jobResult(view: JobView): Record<string, unknown> {
    const detail = this.jobs.get(view.id);
    const out: Record<string, unknown> = { jobId: view.id, ...view };
    delete out["id"];
    if (view.runId) {
      const { dir } = runsLocation(this.root, view.config);
      const loaded = loadRun(dir, view.runId);
      if ("run" in loaded) out["summary"] = { ...toMeta(loaded.run), ...(loaded.run.risk ? { risk: { score: loaded.run.risk.score, band: loaded.run.risk.band } } : {}), failures: loaded.run.rows.filter(row => row.verdict === "fail").slice(0, MCP_LIMITS.failures).map(failure) };
    }
    if (view.status !== "passed" && view.status !== "running" && detail) out["log"] = detail.log.split("\n").slice(-MCP_LIMITS.logLines);
    if (view.needsUnsafe) out["hint"] = "The CLI asked for --unsafe-no-isolation: call run again with unsafeNoIsolation: true in a throwaway VM or container.";
    if (view.status === "running") out["hint"] = "Still running: read it with get_job.";
    return out;
  }

  private load(dir: string, id: string, label: string): RunView {
    const loaded = loadRun(dir, id);
    if (!("run" in loaded)) throw new ToolError(`${label}: ${loaded.error}`);
    return loaded.run;
  }

  private getRun(args: z.infer<typeof SCHEMAS.get_run>): Record<string, unknown> {
    const { dir } = runsLocation(this.root, args.config ?? null);
    const run = this.load(dir, args.id, "id");
    const rows = args.failuresOnly ? run.rows.filter(row => row.verdict === "fail") : run.rows;
    const limit = args.limit ?? MCP_LIMITS.defaultRows;
    // The eval matrix cells repeat the rows; only its axes are kept.
    const { matrix, rows: _rows, ...rest } = run;
    return { ...rest, ...(matrix ? { matrix: { prompts: matrix.prompts, cases: matrix.cases, targets: matrix.targets } } : {}), rows: rows.slice(0, limit), shownRows: Math.min(rows.length, limit), matchingRows: rows.length };
  }
}

const failure = (row: Row) => ({ test: row.test, title: row.title, target: row.target, strategy: row.strategy, severity: row.severity, reason: row.reason.slice(0, 400) });

/**
 * Serves the protocol on a byte stream: one JSON message per line in, one per line out. Requests are answered as they finish, so a
 * long `run` does not hold up a ping. Returns when the input ends, after the running jobs were stopped.
 */
export async function serveRedteamMcp(server: RedteamMcpServer, input: NodeJS.ReadableStream, write: (line: string) => void): Promise<void> {
  let buffer = "";
  const pending = new Set<Promise<void>>();
  const answer = (line: string) => {
    let message: unknown;
    try { message = JSON.parse(line); } catch { write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })); return; }
    const task = server.handle(message)
      .then(response => { if (response) write(JSON.stringify(response)); })
      .catch(error => { const id = isObject(message) && "id" in message ? message["id"] : null; write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: clip(error instanceof Error ? error.message : String(error), MCP_LIMITS.error) } })); })
      .finally(() => { pending.delete(task); });
    pending.add(task);
  };
  await new Promise<void>(done => {
    input.setEncoding?.("utf8");
    input.on("data", chunk => {
      buffer += String(chunk);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, ""); buffer = buffer.slice(newline + 1);
        if (line.trim()) answer(line);
      }
      if (Buffer.byteLength(buffer) > MCP_LIMITS.lineBytes) { buffer = ""; write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Message larger than ${MCP_LIMITS.lineBytes} bytes` } })); }
    });
    input.on("end", () => done());
    input.on("close", () => done());
  });
  server.stop();
  await Promise.allSettled([...pending]);
}
