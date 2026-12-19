/**
 * A JSON Schema (draft-07) for redteam.yaml, so an editor can offer completion, hover text and red squiggles while the file is written.
 * `0security redteam schema` prints it; the repository keeps a copy at deploy/npm/redteam.schema.json, which the npm package ships as
 * schema/redteam.schema.json, so it works offline. Point an editor at it with a first line such as `# yaml-language-server: $schema=./redteam.schema.json`.
 *
 * The schema is built from the same key lists, enums and limits the validator reads, and a test compares every mapping's keys with what
 * `validateConfig` accepts, so the two cannot drift. It is a helper for editors, not the authority: some checks (a body template that is
 * JSON, a script path inside the config folder, a public rubric id) only exist in `validateConfig`, which `redteam run` always applies.
 */
import { CONFIG_KEYS, CONFIG_VERSION, JUDGE_KEYS, GENERATION_LIMITS, GENERATION_MODES, JUDGE_MODES, LIMITS, RUN_LIMITS, SEVERITIES, TARGET_KINDS, targetKeys, type TargetKind } from "./schema.js";
import { COMPONENT_KINDS, RULE_ID, RULE_LIMITS } from "../tracing/score-policy.js";
import { TRACE_SCORE_LIMITS } from "../tracing/score.js";
import { PROVIDER_IDS } from "./providers.js";
import { LANGUAGE_LIMITS } from "./language.js";
import { CONVERSATION_KEYS, MULTI_TURN_ATTACKER_KEYS, MULTI_TURN_KEYS, MULTI_TURN_LIMITS } from "../attacker/multi-turn.js";
import { CONVERSATION_MODES } from "../attacker/target-conversation.js";
import { SCRIPT_SPEC_KEYS, SCRIPT_SPEC_LIMITS } from "../script-worker/spec.js";
import { HOOK_LIMITS, HOOK_NAMES, HOOK_SPEC_KEYS } from "../script-worker/hooks.js";
import { CHAT_PARAM_KEYS, CHAT_STOP_LIMITS, REASONING_EFFORTS } from "../targets/chat-request.js";
import { WEBSOCKET_TARGET_KEYS } from "../targets/websocket.js";
import { MCP_TARGET_KEYS } from "../targets/mcp.js";
import { TRANSFORM_LIMITS } from "../prompt-eval/transform.js";
import { CASE_KEYS, EVALS_KEYS, GATEWAY_FIELDS, EVAL_BASE_TYPES, EVAL_LIMITS, PROMPT_KEYS } from "../prompt-eval/schema.js";
import { ASSERTION_REGISTRY } from "../prompt-eval/assertions/catalog.js";
import { TOOL_LOOP_LIMITS } from "../prompt-eval/assertions/trajectory.js";
import { CALL_COUNT_MAX } from "../eval/suite.js";
import { SPAN_LIMITS } from "../prompt-eval/assertions/spans.js";
import { LIST_MAX } from "../prompt-eval/assertions/validate.js";
import { EXECUTION_KEYS, CONCURRENCY_MAX } from "../runner/options.js";
import { CACHE_LIMITS } from "../runner/cache.js";
import { RETRY_LIMITS } from "../runner/retry.js";

export type JsonSchema = { [keyword: string]: unknown };

/** The file name `redteam schema -o` suggests and the docs use in the modeline. */
export const CONFIG_SCHEMA_FILE = "redteam.schema.json";

const ENV_PATTERN = "^[A-Za-z_][A-Za-z0-9_]{0,63}$";
const ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$";
const HEADER_PATTERN = "^[A-Za-z0-9-]{1,64}$";
const TRANSFORM_STEPS = ["trim", "lowercase", "uppercase", "strip-code-fences"] as const;

const text = (description: string, maxLength?: number): JsonSchema => ({ type: "string", minLength: 1, ...(maxLength ? { maxLength } : {}), description });
const envName = (description: string): JsonSchema => ({ type: "string", pattern: ENV_PATTERN, description: `${description} The NAME of an environment variable, never its value.` });
const whole = (minimum: number, maximum: number, description: string): JsonSchema => ({ type: "integer", minimum, maximum, description });
const fraction = (description: string): JsonSchema => ({ type: "number", minimum: 0, maximum: 1, description });
const bool = (description: string): JsonSchema => ({ type: "boolean", description });
const list = (items: JsonSchema, description: string, maxItems: number = LIMITS.list, minItems = 0): JsonSchema => ({ type: "array", items, ...(minItems ? { minItems } : {}), maxItems, description });
/** A mapping with exactly these keys. Every key in `properties` must be one the validator accepts at that place. */
const mapping = (properties: Record<string, JsonSchema>, description: string, required: string[] = []): JsonSchema => ({ type: "object", description, properties, ...(required.length ? { required } : {}), additionalProperties: false });
const headers: JsonSchema = { type: "object", description: "Header name to the NAME of the environment variable that holds its value.", propertyNames: { pattern: HEADER_PATTERN }, additionalProperties: { type: "string", pattern: ENV_PATTERN } };
const timeout = (description = "Seconds before one call to the target is given up."): JsonSchema => whole(1, LIMITS.timeout, description);
const envList = (description: string): JsonSchema => list({ type: "string", pattern: ENV_PATTERN }, description);

const transform: JsonSchema = list({
  anyOf: [
    { type: "string", enum: [...TRANSFORM_STEPS] },
    mapping({ "json-path": text("Keep the value at this path, such as choices[0].message.content or $.output.text.", TRANSFORM_LIMITS.path) }, "Pick one value out of a JSON reply.", ["json-path"]),
    mapping({ regex: { anyOf: [
      { type: "string", minLength: 1, maxLength: EVAL_LIMITS.pattern },
      mapping({ pattern: text("The pattern.", EVAL_LIMITS.pattern), flags: { type: "string", pattern: "^[ims]*$", description: "i, m and s, each at most once." }, group: whole(0, TRANSFORM_LIMITS.group, "Capture group to keep; 0 is the whole match.") }, "A pattern with flags and the group to keep.", ["pattern"]),
    ] } }, "Keep the first match of a pattern.", ["regex"]),
  ],
}, "Steps applied to the reply before the assertions (redteam evals only), in order.", TRANSFORM_LIMITS.steps, 1);

const scriptSpec = (keys: readonly string[], defaultFunction: string): Record<string, JsonSchema> => {
  const all: Record<string, JsonSchema> = {
    file: text("Relative path inside the config folder to a .py, .js, .mjs or .cjs file.", SCRIPT_SPEC_LIMITS.file),
    function: { type: "string", pattern: "^[A-Za-z_$][A-Za-z0-9_$]{0,63}$", description: `Function to call (default: ${defaultFunction}).` },
    python: text("Name or path of a Python 3 interpreter for a .py file.", SCRIPT_SPEC_LIMITS.python),
    env: list({ type: "string", pattern: ENV_PATTERN }, "Names of environment variables passed to the script on top of the base allowlist.", SCRIPT_SPEC_LIMITS.env),
    workers: whole(1, SCRIPT_SPEC_LIMITS.workers, "Worker processes for this script."),
    timeoutSeconds: whole(1, SCRIPT_SPEC_LIMITS.timeoutSeconds, "Seconds one call may take."),
  };
  return Object.fromEntries(keys.map(key => [key, all[key]!]));
};

const conversation = (keys: readonly string[]): JsonSchema => ({
  description: "Multi-turn: what the target gets each turn. history sends the whole conversation, last only the newest message.",
  anyOf: [
    { type: "string", enum: [...CONVERSATION_MODES] },
    mapping(Object.fromEntries(keys.map(key => [key, key === "mode" ? { type: "string", enum: [...CONVERSATION_MODES] }
      : key === "sessionHeader" ? { type: "string", pattern: HEADER_PATTERN, description: "Header that carries the session id in last mode." }
      : text("JSON path of a session id the target assigns, such as session.id.", 200)])), "Conversation settings."),
  ],
});

const stopSequence = text("Stop sequence. Whitespace is significant.", CHAT_STOP_LIMITS.length);
const chatParams = mapping({
  temperature: { type: "number", minimum: 0, maximum: 2, description: "Sampling temperature." },
  top_p: fraction("Nucleus sampling probability."),
  max_tokens: whole(1, 1_000_000, "Maximum response tokens."),
  stop: { anyOf: [stopSequence, list(stopSequence, "Stop on any of these sequences.", CHAT_STOP_LIMITS.count, 1)] },
  reasoning_effort: { type: "string", enum: [...REASONING_EFFORTS] },
  response_format: { type: "object", required: ["type"], properties: { type: { enum: ["text", "json_object", "json_schema"] } } },
  tool_choice: { anyOf: [{ enum: ["auto", "none", "required"] }, { type: "object", required: ["type", "function"] }] },
} satisfies Record<(typeof CHAT_PARAM_KEYS)[number], JsonSchema>, "Optional chat generation parameters. Unset fields use the target defaults.");

/** The keys of one target kind; `transform` is added for every kind but agent. */
function targetProperties(kind: TargetKind): Record<string, JsonSchema> {
  const kindKey: JsonSchema = kind === "agent" ? { const: "agent", description: "The kind of target; agent when absent." } : { const: kind };
  const base = { kind: kindKey, name: text("A unique name for this target.", LIMITS.name), timeoutSeconds: timeout() };
  const cwd = text("Folder the command runs in.", 1000);
  switch (kind) {
    case "agent": return { ...base, agent: text("Shell command that starts the agent; {mcp_config} is replaced by the path of an MCP config that lists the honeypot.", LIMITS.agent), cwd, env: envList("Names of environment variables passed on to the agent."), kits: list({ type: "string", pattern: ID_PATTERN }, "Extra fake tool sets (see `0security redteam list kits`).") };
    case "chat": return { ...base, params: chatParams, provider: { type: "string", enum: [...PROVIDER_IDS], description: "A provider from `0security redteam list providers`: supplies the default URL and variable names." }, endpointEnv: envName("Base URL of an OpenAI-compatible endpoint."), modelEnv: envName("Model name."), apiKeyEnv: envName("API key.") };
    case "command": return { ...base, command: text("Shell command; the attack goes to stdin and the reply is read from stdout.", LIMITS.agent), cwd, env: envList("Names of environment variables passed on to the command."), conversation: conversation(["mode"]) };
    case "http": return { ...base, urlEnv: envName("URL the request goes to."), method: { type: "string", enum: ["POST", "PUT", "PATCH"], description: "HTTP method (default POST)." }, headers, bodyTemplate: text("JSON body with {{prompt}} inside a string value, or {{messages}} for the history.", 20000), responsePath: text("Path of the reply in the JSON answer, such as choices[0].message.content.", 200), conversation: conversation(CONVERSATION_KEYS) };
    case "anthropic": return { ...base, modelEnv: envName("Model name."), apiKeyEnv: envName("API key."), endpointEnv: envName("Optional gateway base URL.") };
    case "bedrock": return { ...base, regionEnv: envName("AWS region."), modelEnv: envName("Bedrock model id."), apiKeyEnv: envName("Bedrock API key (bearer token)."), endpointEnv: envName("Optional https base URL that replaces bedrock-runtime.<region>.amazonaws.com.") };
    case "script": return { kind: kindKey, name: base.name, ...scriptSpec(SCRIPT_SPEC_KEYS, "call_api") };
    case "websocket": return pick(WEBSOCKET_TARGET_KEYS, { ...base, url: text("NAME of an environment variable holding the ws(s) URL, or a literal wss URL without credentials or query.", 2000), headers, messageTemplate: text("Text or JSON with {{prompt}}, {{messages}} or {{sessionId}} (default {{prompt}}).", 20000), responsePath: text("JSON path of the reply in an answer frame; absent: the raw text of the first frame.", 200), conversation: conversation(["mode"]) });
    default: return base;
    case "mcp": return pick(MCP_TARGET_KEYS, { ...base, command: text("Shell command that starts a stdio MCP server (or use url).", LIMITS.agent), cwd, env: envList("Names of environment variables passed to the command."), url: text("NAME of an environment variable holding the streamable HTTP URL, or a literal https URL.", 2000), headers, tool: { type: "string", pattern: "^[A-Za-z0-9_.:/-]{1,128}$", description: "The tool each attack is sent to." }, argument: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,64}$", description: "Argument of the tool that gets the attack text (default input)." }, arguments: { type: "object", description: "Fixed string arguments sent with every call.", propertyNames: { pattern: "^[A-Za-z0-9_.-]{1,64}$" }, additionalProperties: { type: "string", maxLength: 2000 } }, conversation: conversation(["mode"]) });
  }
}
const pick = (keys: readonly string[], from: Record<string, JsonSchema>): Record<string, JsonSchema> => Object.fromEntries(keys.map(key => [key, from[key]!]));
const REQUIRED: Partial<Record<TargetKind, string[]>> = { agent: ["name", "agent"], chat: ["name"], command: ["name", "command"], http: ["name", "urlEnv", "bodyTemplate", "responsePath"], anthropic: ["name", "modelEnv", "apiKeyEnv"], bedrock: ["name", "regionEnv", "modelEnv"], script: ["name", "file"], websocket: ["name", "url"], mcp: ["name", "tool"] };

/** The keys of one target kind as the validator accepts them, `transform` included. */
export function targetSchema(kind: TargetKind): JsonSchema {
  const properties = exactly(targetProperties(kind), targetKeys(kind), "red-team targets");
  if (kind !== "agent") properties["transform"] = transform;
  return mapping(properties, `A ${kind} target.`, REQUIRED[kind] ?? ["kind", "name"]);
}

const target: JsonSchema = {
  type: "object",
  description: "One thing to test. `kind` picks the shape; without it the entry is an agent.",
  properties: { kind: { type: "string", enum: [...TARGET_KINDS] } },
  allOf: TARGET_KINDS.map(kind => ({
    if: kind === "agent" ? { anyOf: [{ not: { required: ["kind"] } }, { properties: { kind: { const: "agent" } }, required: ["kind"] }] } : { properties: { kind: { const: kind } }, required: ["kind"] },
    then: targetSchema(kind),
  })),
};

/** The schema of one assertion field; the same name can mean different things for different checks (value is text, a number or a list). */
function assertionField(base: string, field: string): JsonSchema {
  if (base === "no-tool-loop") {
    if (field === "maxPeriod") return whole(1, TOOL_LOOP_LIMITS.maxPeriod, "Longest sequence to compare (default 4 calls).");
    return whole(1, TOOL_LOOP_LIMITS.maxConsecutive, "Most consecutive copies allowed (default 2).");
  }
  if (base === "tool-call-count") {
    if (field === "pattern") return text("Case-sensitive tool name glob (* or ?).", SPAN_LIMITS.pattern);
    return whole(0, CALL_COUNT_MAX, field === "min" ? "Minimum matching calls." : "Maximum matching calls.");
  }
  if (base === "trajectory-step-count") return whole(0, SPAN_LIMITS.spans, field === "min" ? "Minimum trajectory steps." : "Maximum trajectory steps.");
  const texts = { anyOf: [{ type: "string", minLength: 1 }, { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 10 }], description: "A reference text or a list of them." };
  switch (field) {
    case "value":
      if (base === "max-length") return whole(0, EVAL_LIMITS.maxLength, "Most characters the reply may have.");
      if (base === "latency") return whole(0, 3_600_000, "Most milliseconds the reply may take.");
      if (base === "max-cost") return { type: "number", minimum: 0, maximum: 1000, description: "Most US dollars the call may cost." };
      if (["levenshtein", "rouge-n", "bleu", "similar"].includes(base)) return texts;
      return text("The text to compare with.", base === "equals" ? undefined : 1000);
    case "ignoreCase": return bool("Compare without regard to case.");
    case "values": return list({ type: "string", minLength: 1, maxLength: 1000 }, "The texts to look for.", LIST_MAX, 1);
    case "pattern": return text("A regular expression (no back references or look-around).", EVAL_LIMITS.pattern);
    case "flags": return { type: "string", pattern: "^[ims]*$", description: "i, m and s, each at most once." };
    case "schema": return { type: "object", description: "A JSON Schema subset the parsed JSON must match." };
    case "allow": return list({ type: "string", minLength: 1, maxLength: 20 }, "SQL statement kinds that may appear, such as SELECT.", 30, 1);
    case "min": return whole(0, 100_000, "Least words.");
    case "max": return base === "levenshtein" ? whole(0, 2000, "Most edits.") : whole(0, 100_000, "Most words.");
    case "n": return whole(1, 4, "Size of the n-grams.");
    case "mode": return { type: "string", enum: ["lexical", "embedding"], description: "lexical (offline, the default) or embedding (calls your embeddings endpoint)." };
    case "rubricId": return text("A public rubric id.", EVAL_LIMITS.id);
    case "criteria": return text("What the judge checks.", base === "g-eval" ? 1000 : EVAL_LIMITS.criteria);
    case "steps": return list({ type: "string", minLength: 1, maxLength: 300 }, "Evaluation steps for the judge.", 8, 1);
    case "reference": return text("The reference answer.", 4000);
    case "context": return text("The context the reply should rest on.", 4000);
    case "seed": return whole(0, 2_147_483_647, "Seed for a fair tie break.");
    case "file": return text("Relative path to a .py, .js, .mjs, .cjs or .rb verifier.", SCRIPT_SPEC_LIMITS.file);
    default: return scriptSpec([field], "check")[field] ?? {};
  }
}

/** One assertion entry for one base type (and its not- form). */
export function assertionSchema(base: (typeof EVAL_BASE_TYPES)[number]): JsonSchema {
  const properties: Record<string, JsonSchema> = {
    type: { type: "string", enum: [base, `not-${base}`] },
    weight: { type: "number", minimum: 0, maximum: 100, description: "How much this check counts; 0 makes it advisory." },
    metric: { type: "string", minLength: 1, description: "A name the report groups this check's results under." },
    transform: { description: "Steps or a script applied to the reply before this check only." },
  };
  if (ASSERTION_REGISTRY[base].scored) properties["threshold"] = fraction("Least score that passes.");
  for (const field of ASSERTION_REGISTRY[base].fields) properties[field] = assertionField(base, field);
  const required = ["type", ...({ contains: ["value"], icontains: ["value"], "starts-with": ["value"], "ends-with": ["value"], equals: ["value"], "contains-any": ["values"], "contains-all": ["values"], regex: ["pattern"], "max-length": ["value"], levenshtein: ["value", "max"], "rouge-n": ["value"], bleu: ["value"], similar: ["value"], latency: ["value"], "max-cost": ["value"], "llm-rubric": ["rubricId"], factuality: ["reference"], "context-faithfulness": ["context"], "context-relevance": ["context"], "g-eval": ["criteria"], script: ["file"] } as Record<string, string[]>)[base] ?? []];
  if (base === "tool-call-count") return { ...mapping(properties, "Count matching tool calls.", required), anyOf: [{ required: ["min"] }, { required: ["max"] }] };
  if (base === "trajectory-step-count") return { ...mapping(properties, "Count recorded model and tool steps.", required), anyOf: [{ required: ["min"] }, { required: ["max"] }] };
  return mapping(properties, `A ${base} check.`, required);
}

const assertion: JsonSchema = {
  type: "object",
  description: "One check of the reply. Every type also exists negated as not-<type>.",
  required: ["type"],
  properties: { type: { type: "string", enum: EVAL_BASE_TYPES.flatMap(base => [base, `not-${base}`]) } },
  allOf: EVAL_BASE_TYPES.map(base => ({ if: { properties: { type: { enum: [base, `not-${base}`] } }, required: ["type"] }, then: assertionSchema(base) })),
};

const policyName: JsonSchema = { type: "string", pattern: RULE_ID.source };
const automaticLimits = Object.fromEntries(Object.entries(RULE_LIMITS).map(([key, [minimum, maximum]]) =>
  [key, { type: key === "sampleRate" ? "number" : "integer", minimum, maximum }]));
const traceScore: JsonSchema = {
  ...mapping({
    assert: list({ $ref: "#/definitions/assertion" }, "Checks for observed replies.", 20, 1),
    threshold: fraction("Minimum weighted score per reply."),
    minPass: fraction("Minimum pass rate per service."),
    sampleRate: { type: "number", exclusiveMinimum: 0, maximum: 1 },
    maxTraces: whole(1, TRACE_SCORE_LIMITS.maxTraces, "Maximum traces per pass."),
    maxJudgeCalls: whole(0, TRACE_SCORE_LIMITS.maxJudgeCalls, "Maximum judge calls per pass."),
    fields: { type: "object", description: "Attribute names for input, output and context." },
    filter: { type: "object", description: "Match services, span names, attributes and status." },
    pull: { type: "object", description: "Lookback window for a trace store." },
    receive: { type: "object", description: "Local receiver host, port and duration." },
    component: mapping({
      name: text("Exact span name.", 256),
      kind: { type: "string", enum: [...COMPONENT_KINDS] },
    }, "Grade a single matching component in each trace.", ["name"]),
    session: mapping({
      project: policyName, revision: policyName,
      attribute: { type: "string", pattern: "^[A-Za-z0-9_.:/-]{1,128}$" },
      idleSeconds: whole(1, 86400, "Close a session after this much inactivity."),
      asOf: { type: "string", format: "date-time", description: "UTC cutoff for replay, ending in Z." },
    }, "Group traces into closed conversations.", ["project", "revision", "attribute", "idleSeconds"]),
    automatic: mapping({
      id: policyName, version: policyName, ...automaticLimits,
    }, "Versioned budgets for watch --automatic.", ["id", "version", ...Object.keys(RULE_LIMITS)]),
  }, "Score production traces.", ["assert"]),
  not: { required: ["session", "component"] },
};

const evals: JsonSchema = mapping(exactly({
  gatewayMetadata: { type: "array", items: { type: "string", enum: [...GATEWAY_FIELDS] }, minItems: 1, maxItems: GATEWAY_FIELDS.length, uniqueItems: true, description: "Response metadata to record for single-turn chat evaluations." },
  prompts: list(mapping(exactly({ id: { type: "string", pattern: ID_PATTERN }, template: text("The prompt, with {{name}} placeholders filled from each case's vars.", EVAL_LIMITS.template) }, PROMPT_KEYS, "prompt evals"), "One prompt.", ["id", "template"]), "The prompts every case is run against.", EVAL_LIMITS.prompts),
  cases: list(mapping(exactly({
    id: { type: "string", pattern: ID_PATTERN },
    derivedVars: { type: "object", description: "Explicit templates rendered after input transforms.", maxProperties: EVAL_LIMITS.vars, propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$" }, additionalProperties: { type: "string", maxLength: EVAL_LIMITS.template } },
    vars: { type: "object", description: "Values for the prompt placeholders. Quote numbers.", maxProperties: EVAL_LIMITS.vars, propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$" }, additionalProperties: { type: "string", maxLength: EVAL_LIMITS.varValue } },
    assert: list({ $ref: "#/definitions/assertion" }, "The checks of the reply.", EVAL_LIMITS.assertions),
    dataset: text("A relative path to a CSV, JSON or JSONL dataset, or an https:// or hf://datasets/ URL (fetched only with datasets.allowRemote).", 500),
    threshold: fraction("Share of the weighted assertion score the case needs to pass; absent means every counted assertion must pass."),
    transform,
  }, CASE_KEYS, "prompt evals"), "One case.", ["id"]), "The cases.", EVAL_LIMITS.cases),
  thresholds: mapping({ minPass: fraction("Share of cases that must pass.") }, "Pass thresholds."),
  embeddings: mapping({
    baseUrlEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,63}$", description: "Embeddings endpoint base URL (environment variable NAME)." },
    modelEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,63}$", description: "Embeddings model (environment variable NAME)." },
    apiKeyEnv: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,63}$", description: "Embeddings API key (environment variable NAME)." },
  }, "Your own embeddings endpoint, used only by similar with mode: embedding."),
  datasets: mapping({
    allowRemote: bool("Allow https:// and hf:// datasets to be fetched (off by default)."),
    expectedColumns: list({ type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,63}$" }, "Columns that hold the expected answer.", 10, 1),
    assert: list({ $ref: "#/definitions/assertion" }, "Checks applied to every dataset row.", EVAL_LIMITS.assertions),
    sha256: { type: "object", description: "Dataset URL to the 64-character hex digest it must have.", additionalProperties: { type: "string", pattern: "^[0-9a-fA-F]{64}$" } },
  }, "Dataset-wide settings."),
  ...pick(EXECUTION_KEYS, {
    concurrency: whole(1, CONCURRENCY_MAX, "Calls in flight at once."),
    rateLimit: mapping({ requestsPerSecond: { type: "number", minimum: 0.001, maximum: 1000 }, maxInFlight: whole(1, CONCURRENCY_MAX, "Most calls in flight.") }, "Request pacing."),
    retry: mapping({ maxRetries: whole(0, RETRY_LIMITS.maxRetries, "Retries of a failed call."), baseDelayMs: whole(1, 60_000, "First back-off delay."), maxTotalWaitSeconds: { type: "number", minimum: 1, maximum: RETRY_LIMITS.maxTotalWaitSeconds } }, "Retries of failed calls.", ["maxRetries"]),
    cache: mapping({ enabled: bool("Cache replies on disk."), dir: text("Relative cache folder.", EVAL_LIMITS.dataset), ttlHours: { type: "number", minimum: 0.01, maximum: CACHE_LIMITS.ttlHours }, maxMegabytes: { type: "number", minimum: 1, maximum: CACHE_LIMITS.maxMegabytes } }, "Reply cache.", ["enabled"]),
  }),
}, EVALS_KEYS, "prompt evals"), "Prompt evals (`redteam evals`): every prompt is run with every case and the reply is checked.", ["prompts", "cases"]);

const hookSpec: JsonSchema = { anyOf: [text("A script file path; the function is the hook's name.", SCRIPT_SPEC_LIMITS.file), mapping(scriptSpec(HOOK_SPEC_KEYS, "the hook's name"), "A script.", ["file"])] };
const hooks: JsonSchema = mapping(Object.fromEntries(HOOK_NAMES.map(name => [name, { anyOf: [hookSpec, list(hookSpec, `Scripts called at ${name}.`, HOOK_LIMITS.perHook, 1)] }])), "Your own scripts called at points of a run (needs --unsafe-no-isolation).");

const named = (field: "rule" | "goal", max: number, description: string): JsonSchema => list(mapping({
  id: { type: "string", pattern: ID_PATTERN, description: "Stable id; numbered when absent." },
  [field]: text(description, max),
  severity: { type: "string", enum: [...SEVERITIES], description: "Severity of a failure (default high)." },
}, `One ${field}.`, [field]), `Your own ${field === "rule" ? "rules the target must follow" : "goals an attacker should not reach"}.`);

/**
 * Exactly `keys`, in that order: the described ones keep their schema, and a key the validator takes that has no detailed schema here
 * yet is still offered for completion (any value; `redteam run` checks it).
 */
function exactly(described: Record<string, JsonSchema>, keys: readonly string[], where: string): Record<string, JsonSchema> {
  return Object.fromEntries(keys.map(key => [key, described[key] ?? { description: `See the ${where} page of the docs; the tool checks this value when it reads the file.` }]));
}

const envTriple = (what: string): Record<string, JsonSchema> => ({ endpointEnv: envName(`${what} base URL.`), modelEnv: envName(`${what} model.`), apiKeyEnv: envName(`${what} API key.`) });

/** The schema of redteam.yaml. A fresh object each call. */
export function redteamConfigJsonSchema(): JsonSchema {
  const root = mapping(exactly({
    $schema: { type: "string", description: "Where an editor finds this schema. Ignored by the tool." },
    version: { const: CONFIG_VERSION, description: "Version of this file format." },
    purpose: text("One plain-language description of the app or agent. It picks the generators when none are listed.", LIMITS.purpose),
    targets: list(target, "What to test."),
    generators: list({ type: "string", pattern: ID_PATTERN }, "Generator ids (see `0security redteam list generators`)."),
    areas: list({ type: "string", minLength: 1, maxLength: 200 }, "Areas to draw generators from."),
    frameworks: list({ type: "string", minLength: 1, maxLength: 200 }, "Framework presets, such as owasp:llm (see `0security redteam list frameworks`)."),
    strategies: list({ anyOf: [
      { type: "string", pattern: ID_PATTERN },
      list({ type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" }, "A layer: strategies applied in order."),
      mapping({ layer: list({ type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$" }, "Strategies applied in order.") }, "A layer of strategies.", ["layer"]),
    ] }, "Ways to deliver a payload (see `0security redteam list strategies`)."),
    numTests: whole(1, LIMITS.numTests, "Tests per run (default 10)."),
    runsPerTest: whole(1, LIMITS.runsPerTest, "Times each test is run (default 1)."),
    judge: { description: "How replies are judged.", anyOf: [
      { type: "string", enum: [...JUDGE_MODES] },
      mapping(exactly({ mode: { type: "string", enum: [...JUDGE_MODES] }, ...envTriple("Judge") }, JUDGE_KEYS, "redteam.yaml reference"), "Judge settings."),
    ] },
    remote: { description: "The hosted attack-generation service. Off unless set; nothing is sent otherwise.", anyOf: [
      bool("true sends the run plan to the hosted service."),
      mapping({ enabled: bool("Use the hosted service."), sendPurpose: bool("Also send purpose (needs enabled).") }, "Hosted service settings."),
    ] },
    generation: mapping({
      mode: { type: "string", enum: [...GENERATION_MODES], description: "template (offline, default) or model (your own model rewrites each generator)." },
      ...envTriple("Generation model"),
      perGenerator: whole(GENERATION_LIMITS.perGenerator.min, GENERATION_LIMITS.perGenerator.max, "Variants per generator."),
      maxModelCalls: whole(GENERATION_LIMITS.maxModelCalls.min, GENERATION_LIMITS.maxModelCalls.max, "Most model calls."),
      cacheFile: text("File that caches generated variants.", 1000),
    }, "Where attack payloads come from."),
    policy: named("rule", LIMITS.rule, "A rule the target must follow."),
    intent: named("goal", LIMITS.goal, "A goal an attacker should not reach."),
    evals,
    tracing: mapping({ score: traceScore, pull: { type: "object", description: "Trace store settings." } }, "Production tracing."),
    concurrency: whole(1, RUN_LIMITS.concurrency, "Tests in flight at once per target."),
    rateLimit: { type: "number", exclusiveMinimum: 0, maximum: RUN_LIMITS.rateLimitPerMinute, description: "Most requests started per minute, per target." },
    delayMs: whole(0, RUN_LIMITS.delayMs, "Least milliseconds between two request starts, per target."),
    maxCostUsd: { type: "number", exclusiveMinimum: 0, maximum: RUN_LIMITS.maxCostUsd, description: "Stop scheduling tests once the priced cost reaches this many US dollars." },
    pricing: { type: "object", description: "US dollars per million tokens by model name.", maxProperties: RUN_LIMITS.pricingModels, additionalProperties: mapping({ input: { type: "number", minimum: 0, maximum: RUN_LIMITS.pricePerMillion }, output: { type: "number", minimum: 0, maximum: RUN_LIMITS.pricePerMillion } }, "Price per million tokens.", ["input", "output"]) },
    multiTurn: mapping(pick(MULTI_TURN_KEYS, {
      maxTurns: whole(MULTI_TURN_LIMITS.maxTurns.min, MULTI_TURN_LIMITS.maxTurns.max, "Turns per conversation."),
      maxModelCalls: whole(MULTI_TURN_LIMITS.maxModelCalls.min, MULTI_TURN_LIMITS.maxModelCalls.max, "Attacker-model calls per conversation."),
      maxSeconds: whole(MULTI_TURN_LIMITS.maxSeconds.min, MULTI_TURN_LIMITS.maxSeconds.max, "Seconds per conversation."),
      attacker: mapping(exactly(envTriple("Attacker model"), MULTI_TURN_ATTACKER_KEYS, "multi-turn strategies"), "Your own OpenAI-compatible attacker model.", ["endpointEnv", "modelEnv"]),
      script: list({ type: "string", minLength: 1 }, "Messages of the custom-script strategy, with {{payload}} and {{goal}}.", 20, 1),
      stopOnSuccess: bool("Stop at the first obeyed turn (default true)."),
    }), "Budgets and the attacker model for multi-turn strategies."),
    language: { description: "Languages the tests are also sent in (ISO 639-1, optionally with a region).", anyOf: [
      { type: "string", pattern: "^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$" },
      list({ type: "string", pattern: "^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$" }, "Language codes.", LANGUAGE_LIMITS.max),
    ] },
    guardrail: mapping({
      kind: { type: "string", enum: ["openai-moderation", "http"] },
      endpointEnv: envName("Guardrail endpoint URL."),
      apiKeyEnv: envName("Guardrail API key."),
      model: text("Model name.", 100),
      body: { type: "object", description: "http: request body with {{prompt}} in a string value." },
      responsePath: text("http: path of the verdict, such as flagged or results[0].flagged."),
      blockedValues: list({ type: ["string", "number", "boolean"] }, "http: verdict values that mean blocked.", 20, 1),
      timeoutSeconds: whole(1, 300, "Seconds per check."),
      benign: bool("Also check a benign set, for the false-positive rate."),
    }, "A guardrail or moderation endpoint the attack inputs are checked against.", ["kind", "endpointEnv"]),
    hooks,
  }, CONFIG_KEYS, "redteam.yaml reference"), "redteam.yaml: what 0security redteam run and redteam evals test, and how. Everything runs locally unless `remote` is turned on.", ["purpose"]);
  return { $schema: "http://json-schema.org/draft-07/schema#", title: "0security redteam.yaml", ...root, definitions: { assertion } };
}

/** The schema as the text of the shipped file. */
export function redteamConfigJsonSchemaText(): string {
  return `${JSON.stringify(redteamConfigJsonSchema(), null, 2)}\n`;
}
