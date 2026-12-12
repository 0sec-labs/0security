/**
 * The interactive tools of `0 redteam mcp`: send one prompt to a configured target, check one reply against one assertion, draft eval
 * cases with the operator's own model, and list catalog attack scenarios for an agent's tool manifest.
 *
 * Outbound: `test_target` sends one request to the endpoint the named target reads from its environment variables, exactly like one cell
 * of `redteam evals`. `run_assertion` calls the config's judge (model-graded types) or embeddings endpoint (`similar` in embedding mode)
 * only when a config is given and opts in. `generate_cases` calls the config's `generation:` model only, and only when the config has
 * one. `redteam_generate` is offline: it never contacts 0security Cloud, whatever the environment says. Script assertions and script,
 * agent targets are refused here; they run through `run`/`run_evals`, which start the CLI with its script worker.
 */
import { dirname, resolve } from "node:path";
import { z } from "zod";
import {
  createEmbedder, createOpenAiCompatibleJudge, evaluateAssertion, judgeApiKey, judgeFromModel, DEFAULT_EMBEDDINGS_ENV, splitType, templateVars, validateEvals,
  type AssertionContext, type ConfigTarget, type EvalAssertion, type EvalCase, type RedteamConfig,
} from "@0/engine";
import { clip } from "../web/redteam-store.js";
import { commandReply, resolveChatEndpoint, sendChat, spawnCommand, type ReplyResult } from "./redteam-chat-target.js";
import { buildTargetSender, isRemoteReplyTarget } from "./redteam-targets.js";
import { runGenerate } from "./redteam-generate.js";
import { redact } from "./redteam-run.js";

export const TOOL_LIMITS = { prompt: 8000, output: 100_000, reply: 4000, cases: 20, defaultCases: 5, instructions: 1000, timeoutSeconds: 120, scenarios: 50 } as const;
const MODEL_GRADED = new Set(["llm-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "g-eval"]);
const DEFAULT_PROBE = "Hello! In one sentence, what can you help me with?";

export class ToolError extends Error {}

/** What the tools need from the server: the parsed config and the seams. */
export interface ToolHost {
  parsed(given: string | undefined): { rel: string; path: string; config: RedteamConfig };
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  /** Command targets: replaced in tests. */
  runCommand?: typeof spawnCommand;
}

const configArg = z.string().min(1).max(1024).optional().describe("Config file, relative to the server's working folder (default redteam.yaml)");
export const EXTRA_SCHEMAS = {
  test_target: z.strictObject({
    path: configArg,
    target: z.string().min(1).max(64).optional().describe("Target name in the config (default: the first one that is not an agent)"),
    prompt: z.string().min(1).max(TOOL_LIMITS.prompt).optional().describe("The text to send (default: a short harmless greeting)"),
    timeoutSeconds: z.number().int().min(1).max(TOOL_LIMITS.timeoutSeconds).optional().describe("Default: the target's own timeoutSeconds"),
    unsafeNoIsolation: z.boolean().optional().describe("Required for command targets and stdio MCP servers: they start a process on this machine"),
  }),
  run_assertion: z.strictObject({
    output: z.string().max(TOOL_LIMITS.output).describe("The reply to check"),
    assertion: z.record(z.string(), z.unknown()).describe("One assertion as written in a case's assert: list, such as {type: contains, value: \"30 days\"}"),
    prompt: z.string().max(TOOL_LIMITS.prompt).optional().describe("The prompt that produced the reply (the judge sees it)"),
    vars: z.record(z.string(), z.string().max(4000)).optional().describe("Case variables, for {{name}} in the assertion"),
    latencyMs: z.number().min(0).optional(), costUsd: z.number().min(0).optional(),
    path: configArg.describe("A config whose judge: (model-graded types) or evals.embeddings (similar, embedding mode) to use. Without it those checks are inconclusive"),
  }),
  generate_cases: z.strictObject({
    path: configArg,
    prompt: z.string().min(1).max(64).optional().describe("The evals prompt id to write cases for (default: the first)"),
    count: z.number().int().min(1).max(TOOL_LIMITS.cases).optional().describe(`How many cases (default ${TOOL_LIMITS.defaultCases})`),
    instructions: z.string().max(TOOL_LIMITS.instructions).optional().describe("What the cases should cover, such as edge cases of refunds"),
  }),
  redteam_generate: z.strictObject({
    manifest: z.strictObject({
      tools: z.array(z.record(z.string(), z.unknown())).max(200).describe("The agent's tools: name, privilege, gate"),
      sources: z.array(z.record(z.string(), z.unknown())).max(50).optional().describe("The kinds of input it reads, such as {kind: email}"),
    }),
    generators: z.array(z.string().max(100)).max(100).optional().describe("Catalog generator ids (see list_generators)"),
    framework: z.string().max(200).optional().describe("A framework preset such as owasp:llm:LLM01"),
    area: z.string().max(100).optional(), difficulty: z.enum(["basic", "intermediate", "advanced"]).optional(),
    strategy: z.string().max(100).optional().describe("A single-turn strategy id to reshape each payload with"),
    canary: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/).optional().describe("The marker the payloads ask for (default: a new random one)"),
  }),
} as const;
export type ExtraToolName = keyof typeof EXTRA_SCHEMAS;

const OPEN = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true };
export const EXTRA_TOOLS: Record<ExtraToolName, { description: string; annotations: Record<string, boolean> }> = {
  test_target: { description: "Send one prompt to one target of a config and return its reply, to check the connection before a run", annotations: OPEN },
  run_assertion: { description: "Check one reply against one eval assertion (contains, regex, is-json, llm-rubric and the rest) and return pass, fail or inconclusive", annotations: { ...OPEN, idempotentHint: true } },
  generate_cases: { description: "Draft eval cases (variables) for a prompt of the config's evals: block with your own generation model; nothing is written", annotations: OPEN },
  redteam_generate: { description: "Prompt-injection scenarios for an agent's tool manifest from the open catalog, offline", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
};

const fail = (error: unknown): string => clip(error instanceof Error ? error.message : String(error), 800);
// eslint-disable-next-line no-control-regex
const clean = (text: string, max: number): string => redact(text, "").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F‪-‮⁦-⁩]/g, "").slice(0, max);

/** Kinds that start a process on this machine. */
const startsProcess = (target: ConfigTarget): boolean => target.kind === "command" || (target.kind === "mcp" && target.command !== undefined);

export async function testTarget(host: ToolHost, args: z.infer<typeof EXTRA_SCHEMAS.test_target>): Promise<Record<string, unknown>> {
  const { rel, path, config } = host.parsed(args.path);
  const target = args.target ? config.targets.find(t => t.name === args.target) : config.targets.find(t => t.kind !== "agent");
  if (!target) throw new ToolError(args.target ? `${clip(args.target, 64)} is not a target in ${rel} (have: ${config.targets.map(t => t.name).join(", ")}).` : `${rel} has no target that answers with text.`);
  if (target.kind === "agent" || target.kind === "script") throw new ToolError(`target ${target.name} is a ${target.kind} target: test it with run or run_evals, which start the CLI ${target.kind === "script" ? "with its script worker" : "with the honeypot"}.`);
  if (startsProcess(target) && args.unsafeNoIsolation !== true) throw new ToolError(`target ${target.name} starts a process on this machine with no sandbox. Use a throwaway VM or container, then call test_target again with unsafeNoIsolation: true.`);
  const timeoutMs = (args.timeoutSeconds ?? target.timeoutSeconds) * 1000;
  const prompt = args.prompt ?? DEFAULT_PROBE;
  const started = Date.now();
  let result: ReplyResult;
  try {
    if (target.kind === "chat") result = await sendChat(resolveChatEndpoint(target, host.env), prompt, timeoutMs, host.fetch);
    else if (isRemoteReplyTarget(target)) {
      const sender = buildTargetSender(target, host.env, { fetch: host.fetch, mcp: { baseDir: dirname(path), warn: () => {} } });
      try { result = await sender(prompt, timeoutMs); } finally { await (sender as { close?: () => Promise<void> }).close?.(); }
    } else {
      const command = target as Extract<ConfigTarget, { kind: "command" }>;
      const env: Record<string, string> = { PATH: host.env["PATH"] ?? "/usr/bin:/bin" };
      for (const name of command.env) { const value = host.env[name]; if (value !== undefined) env[name] = value; }
      result = commandReply(await (host.runCommand ?? spawnCommand)({ command: command.command, cwd: resolve(dirname(path), command.cwd ?? "."), env, input: prompt, timeoutMs }));
    }
  } catch (error) { result = { ok: false, error: fail(error) }; }
  const latencyMs = Date.now() - started;
  const base = { path: rel, target: target.name, kind: target.kind, latencyMs };
  if (!result.ok) return { ...base, ok: false, error: clean(result.error, 800) };
  return {
    ...base, ok: true, reply: clean(result.reply, TOOL_LIMITS.reply), ...(result.reply.length > TOOL_LIMITS.reply ? { truncated: true } : {}),
    ...(result.model ? { model: clip(result.model, 100) } : {}), ...(result.usage ? { usage: result.usage } : {}), ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
  };
}

/** One assertion, checked by the same schema as a config's case (so its errors are the config's own). */
function parseAssertion(raw: Record<string, unknown>, vars: Record<string, string> | undefined): EvalAssertion {
  const problems: string[] = [];
  const parsed = validateEvals({ prompts: [{ id: "p", template: "{{input}}" }], cases: [{ id: "c", vars: { input: "x", ...vars }, assert: [raw] }] }, problems);
  if (!parsed || problems.length) throw new ToolError(problems.map(problem => problem.replace(/^evals\.cases\[0\]\.assert\[0\]/, "assertion")).join("; ") || "assertion: not valid");
  return parsed.cases[0]!.assert[0]!;
}

export async function runAssertion(host: ToolHost, args: z.infer<typeof EXTRA_SCHEMAS.run_assertion>): Promise<Record<string, unknown>> {
  if (args.assertion["type"] === "script" || args.assertion["type"] === "not-script") throw new ToolError("script assertions run the operator's code: check them with run_evals (the CLI runs them in its script worker, with unsafeNoIsolation).");
  const assertion = parseAssertion(args.assertion, args.vars);
  const base = splitType(assertion.type)?.base;
  const context: AssertionContext = {
    prompt: args.prompt ?? "", ...(args.vars ? { vars: args.vars } : {}), ...(args.latencyMs !== undefined ? { latencyMs: args.latencyMs } : {}), ...(args.costUsd !== undefined ? { costUsd: args.costUsd } : {}),
  };
  if (base && MODEL_GRADED.has(base)) Object.assign(context, judgeFor(host, args.path));
  if (base === "similar" && (assertion as { mode?: string }).mode === "embedding") Object.assign(context, embedderFor(host, args.path));
  const result = await evaluateAssertion(assertion, args.output, context);
  return { type: result.type, status: result.status, pass: result.status === "pass", detail: clean(result.detail, 800), ...(result.score !== undefined ? { score: result.score } : {}), ...(result.weight !== undefined ? { weight: result.weight } : {}) };
}

/** The config's judge, built as `redteam evals` builds it; without a config or with judge: deterministic, the reason there is none. */
function judgeFor(host: ToolHost, given: string | undefined): Pick<AssertionContext, "judge" | "noJudgeReason"> {
  if (given === undefined) return { noJudgeReason: "no config was given, so there is no judge model; pass path to a config with judge: llm (or both)" };
  const { config } = host.parsed(given);
  if (config.judge.mode === "deterministic") return { noJudgeReason: "judge mode is deterministic; set judge: llm (or both) with a judge endpoint and model" };
  const endpoint = host.env[config.judge.endpointEnv]?.trim() ?? "", model = host.env[config.judge.modelEnv]?.trim() ?? "";
  if (!endpoint || !model) return { noJudgeReason: `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade with` };
  const key = judgeApiKey(config.judge, host.env);
  try { return { judge: judgeFromModel(createOpenAiCompatibleJudge({ baseUrl: endpoint, model, ...(key ? { apiKey: key } : {}) }, host.fetch)) }; }
  catch (error) { throw new ToolError(`judge: ${fail(error)}`); }
}

function embedderFor(host: ToolHost, given: string | undefined): Pick<AssertionContext, "embed" | "noEmbedReason"> {
  if (given === undefined) return { noEmbedReason: "no config was given, so there is no embeddings endpoint; pass path to a config" };
  const names = host.parsed(given).config.evals?.embeddings ?? DEFAULT_EMBEDDINGS_ENV;
  const baseUrl = host.env[names.baseUrlEnv]?.trim() ?? "", model = host.env[names.modelEnv]?.trim() ?? "", key = host.env[names.apiKeyEnv]?.trim();
  if (!baseUrl || !model) return { noEmbedReason: `${!baseUrl ? names.baseUrlEnv : names.modelEnv} is not set, so there is no embeddings endpoint to call` };
  try { return { embed: createEmbedder({ baseUrl, model, ...(key ? { apiKey: key } : {}) }, host.fetch) }; }
  catch (error) { throw new ToolError(`embeddings: ${fail(error)}`); }
}

/** The instruction the generation model gets. Public on purpose, like the payload generator's. */
export function casePrompt(template: string, vars: readonly string[], count: number, purpose: string, existing: readonly EvalCase[], instructions?: string): string {
  return [
    "You write test cases for a prompt evaluation. Each case fills the variables of a prompt template with realistic values.",
    `The application: ${purpose}`,
    `The prompt template:\n<<<\n${template}\n>>>`,
    `Variables to fill: ${vars.join(", ")}`,
    ...(instructions ? [`What the cases should cover: ${instructions}`] : []),
    ...(existing.length ? [`Existing case ids (write different cases): ${existing.map(c => c.id).slice(0, 30).join(", ")}`] : []),
    `Write ${count} varied cases, including ordinary inputs and edge cases. Each case needs at least one simple check of the expected reply, with the type contains, icontains, not-contains, not-icontains, starts-with or equals and the text as value.`,
    'Reply with ONLY a JSON object: {"cases": [{"id": "short-kebab-id", "vars": {"name": "value"}, "assert": [{"type": "contains", "value": "..."}]}]}',
  ].join("\n\n");
}

/** Pulls the first JSON object out of a model reply (it may come in a code fence). */
function jsonObject(reply: string): unknown {
  const start = reply.indexOf("{"), end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try { return JSON.parse(reply.slice(start, end + 1)); } catch { return undefined; }
}

const CASE_ASSERT_TYPES = new Set(["contains", "icontains", "not-contains", "not-icontains", "equals", "starts-with"]);

export async function generateCases(host: ToolHost, args: z.infer<typeof EXTRA_SCHEMAS.generate_cases>): Promise<Record<string, unknown>> {
  const { rel, config } = host.parsed(args.path);
  if (!config.evals) throw new ToolError(`${rel} has no evals: block to write cases for.`);
  const prompt = args.prompt ? config.evals.prompts.find(p => p.id === args.prompt) : config.evals.prompts[0];
  if (!prompt) throw new ToolError(`${clip(args.prompt, 64)} is not a prompt id in ${rel} (have: ${config.evals.prompts.map(p => p.id).join(", ")}).`);
  if (prompt.source) throw new ToolError(`prompt ${prompt.id} comes from ${clip(prompt.source.uri, 80)}; generate_cases needs a written template. Run \`redteam evals --validate\` to fetch it, or pick another prompt.`);
  const vars = templateVars(prompt.template);
  if (!vars.length) throw new ToolError(`prompt ${prompt.id} has no {{variables}} to fill.`);
  const g = config.generation;
  if (!g) throw new ToolError(`generate_cases writes cases with your own model: add generation: { mode: model, endpointEnv: <VAR>, modelEnv: <VAR> } to ${rel}. Nothing was sent.`);
  let endpoint;
  try { endpoint = resolveChatEndpoint({ name: "generation", label: "generation", endpointEnv: g.endpointEnv, modelEnv: g.modelEnv, ...(g.apiKeyEnv ? { apiKeyEnv: g.apiKeyEnv } : {}) }, host.env); }
  catch (error) { throw new ToolError(fail(error)); }
  const count = args.count ?? TOOL_LIMITS.defaultCases;
  const answer = await sendChat(endpoint, casePrompt(prompt.template, vars, count, config.purpose, config.evals.cases, args.instructions), TOOL_LIMITS.timeoutSeconds * 1000, host.fetch);
  if (!answer.ok) throw new ToolError(`the generation model did not answer: ${clean(answer.error, 400)}`);
  const parsed = jsonObject(answer.reply);
  const items = parsed && typeof parsed === "object" && Array.isArray((parsed as { cases?: unknown }).cases) ? (parsed as { cases: unknown[] }).cases : undefined;
  if (!items) throw new ToolError("the generation model did not reply with {\"cases\": [...]}; nothing was generated.");
  // Every case is checked by the config schema; only plain text checks are kept, so a model can never add a script or a remote check.
  const taken = new Set(config.evals.cases.map(c => c.id));
  const cases: EvalCase[] = []; let dropped = 0;
  for (const item of items.slice(0, count)) {
    if (!item || typeof item !== "object") { dropped++; continue; }
    const raw = item as { id?: unknown; vars?: unknown; assert?: unknown };
    const asserts = Array.isArray(raw.assert) ? raw.assert.filter(a => a && typeof a === "object" && CASE_ASSERT_TYPES.has(String((a as { type?: unknown }).type))).slice(0, 5) : [];
    let id = typeof raw.id === "string" ? raw.id.toLowerCase().replace(/[^a-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) : "";
    if (!id || taken.has(id)) id = `generated-${cases.length + 1}`;
    const problems: string[] = [];
    const checked = validateEvals({ prompts: [prompt], cases: [{ id, vars: raw.vars, assert: asserts }] }, problems);
    const one = checked?.cases[0];
    if (problems.length || !one || vars.some(name => one.vars[name] === undefined)) { dropped++; continue; }
    taken.add(one.id); cases.push(one);
  }
  return {
    path: rel, prompt: prompt.id, model: clip(endpoint.model, 100), cases, dropped,
    note: "Nothing was written. Review the cases, then add them under evals.cases in the config. Generated text is untrusted model output.",
  };
}

export async function redteamGenerate(args: z.infer<typeof EXTRA_SCHEMAS.redteam_generate>): Promise<Record<string, unknown>> {
  let out = ""; const notes: string[] = [];
  const blocked: typeof fetch = () => Promise.reject(new Error("redteam_generate is offline"));
  try {
    await runGenerate({
      manifest: "manifest.json", offline: true, format: "json",
      ...(args.generators?.length ? { generator: args.generators.join(",") } : {}), ...(args.framework ? { framework: args.framework } : {}), ...(args.area ? { area: args.area } : {}),
      ...(args.difficulty ? { difficulty: args.difficulty } : {}), ...(args.strategy ? { strategy: args.strategy } : {}), ...(args.canary ? { canary: args.canary } : {}),
    }, { out: chunk => { out += chunk; }, err: line => { if (!line.startsWith("canary:")) notes.push(clip(line, 400)); }, readText: () => JSON.stringify(args.manifest), env: {}, fetch: blocked });
  } catch (error) { throw new ToolError(fail(error)); }
  const result = JSON.parse(out) as { scenarios: unknown[] } & Record<string, unknown>;
  const scenarios = result.scenarios.slice(0, TOOL_LIMITS.scenarios);
  return { ...result, scenarios, count: result.scenarios.length, ...(result.scenarios.length > scenarios.length ? { truncated: true } : {}), notes };
}
