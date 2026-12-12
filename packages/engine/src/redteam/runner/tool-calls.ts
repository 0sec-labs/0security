/**
 * Tool calls in one shape, and the tool definitions an eval sends. A chat model asked with `tools` may answer with calls instead of
 * (or next to) text; OpenAI-compatible endpoints put them in `choices[0].message.tool_calls` (or the legacy `function_call`), the
 * Anthropic Messages API in `tool_use` blocks of `content`. This reads either into `{ name, arguments }` records, and reads the
 * operator's tool definitions (OpenAI `{ type: function, function: {...} }`, Anthropic `{ name, input_schema }`, or plain
 * `{ name, description, parameters }`) into one list that can be written back in either provider's request format.
 *
 * Pure functions of untrusted data: names are checked, argument text is capped, and nothing is ever run.
 */

/** One call the model made. `arguments` is the parsed JSON input; `invalidArguments` holds the reason when the text was not JSON. */
export interface ModelToolCall { name: string; arguments?: unknown; invalidArguments?: string }
/** One tool the model may call. `parameters` is the JSON Schema of its input. */
export interface ToolSpec { name: string; description?: string; parameters?: Record<string, unknown> }

export const TOOL_LIMITS = { calls: 64, tools: 32, name: 128, description: 2000, argumentsChars: 64 * 1024, specChars: 16_000 } as const;
/** The tool name rule shared by OpenAI and Anthropic: letters, digits, '_' and '-' (dots and colons are kept for gateways that allow them). */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const goodName = (value: unknown): value is string => typeof value === "string" && TOOL_NAME.test(value);

/** Arguments given as JSON text (OpenAI) or as an object (Anthropic, some gateways). */
function readArguments(raw: unknown): Pick<ModelToolCall, "arguments" | "invalidArguments"> {
  if (raw === undefined || raw === null || raw === "") return { arguments: {} };
  if (typeof raw !== "string") return JSON.stringify(raw).length > TOOL_LIMITS.argumentsChars ? { invalidArguments: `longer than ${TOOL_LIMITS.argumentsChars} characters` } : { arguments: raw };
  if (raw.length > TOOL_LIMITS.argumentsChars) return { invalidArguments: `longer than ${TOOL_LIMITS.argumentsChars} characters` };
  try { return { arguments: JSON.parse(raw) as unknown }; } catch { return { invalidArguments: "not valid JSON" }; }
}
/** A call whose name is not a plausible tool name is kept under a placeholder, so a validity check still fails on it. */
const call = (name: unknown, args: unknown): ModelToolCall => ({ name: goodName(name) ? name : "(invalid name)", ...readArguments(args) });

/**
 * The calls in an OpenAI-compatible chat answer: `choices[0].message.tool_calls[].function` and the legacy `function_call`.
 * An empty list when the message has none; undefined when the answer has no message at all.
 */
export function toolCallsFromOpenAi(body: unknown): ModelToolCall[] | undefined {
  const choices = isObject(body) ? body["choices"] : undefined;
  const message = Array.isArray(choices) && isObject(choices[0]) ? choices[0]["message"] : undefined;
  if (!isObject(message)) return undefined;
  const calls: ModelToolCall[] = [];
  if (Array.isArray(message["tool_calls"])) for (const entry of message["tool_calls"].slice(0, TOOL_LIMITS.calls)) {
    const fn = isObject(entry) ? entry["function"] : undefined;
    if (isObject(fn)) calls.push(call(fn["name"], fn["arguments"]));
  }
  if (!calls.length && isObject(message["function_call"])) calls.push(call(message["function_call"]["name"], message["function_call"]["arguments"]));
  return calls;
}

/** The `tool_use` blocks of an Anthropic Messages answer. An empty list when there are none; undefined when the answer has no content list. */
export function toolCallsFromAnthropic(body: unknown): ModelToolCall[] | undefined {
  const content = isObject(body) ? body["content"] : undefined;
  if (!Array.isArray(content)) return undefined;
  return content.filter((block): block is Record<string, unknown> => isObject(block) && block["type"] === "tool_use").slice(0, TOOL_LIMITS.calls).map(block => call(block["name"], block["input"]));
}

/** Tool calls read back from the response cache; undefined when the stored value is not a list of calls. */
export function parseToolCalls(raw: unknown): ModelToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length > TOOL_LIMITS.calls) return undefined;
  const calls: ModelToolCall[] = [];
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry["name"] !== "string" || entry["name"].length > TOOL_LIMITS.name) return undefined;
    calls.push({ name: entry["name"], ...(typeof entry["invalidArguments"] === "string" ? { invalidArguments: entry["invalidArguments"].slice(0, 80) } : { arguments: entry["arguments"] }) });
  }
  return calls;
}

/** The text an eval shows and grades when the model answered with calls and no text: the calls as JSON. */
export const toolCallsText = (calls: readonly ModelToolCall[]): string => JSON.stringify(calls.map(c => ({ name: c.name, arguments: c.invalidArguments ? null : c.arguments ?? {} })));

/**
 * Validates a `tools:` list from the config: each entry in the OpenAI, Anthropic or plain shape. Pushes `path: message` problems and
 * returns the normalised list, or undefined when it has problems. Schemas are kept as written (they are sent to the model); the
 * `is-valid-function-call` check says which keywords it cannot evaluate.
 */
export function parseToolSpecs(raw: unknown, path: string, problems: string[]): ToolSpec[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > TOOL_LIMITS.tools) { problems.push(`${path}: must be a list of 1 to ${TOOL_LIMITS.tools} tools`); return undefined; }
  const before = problems.length;
  const specs: ToolSpec[] = []; const seen = new Set<string>();
  raw.forEach((entry, i) => {
    const at = `${path}[${i}]`;
    if (!isObject(entry)) { problems.push(`${at}: must be a mapping such as { name, description, parameters }`); return; }
    let size = 0;
    try { size = JSON.stringify(entry).length; } catch { problems.push(`${at}: is not plain data`); return; }
    if (size > TOOL_LIMITS.specChars) { problems.push(`${at}: is longer than ${TOOL_LIMITS.specChars} characters`); return; }
    // OpenAI nests the definition under `function`; Anthropic calls the schema `input_schema`.
    const inner = entry["type"] === "function" && isObject(entry["function"]) ? entry["function"] : entry;
    const name = inner["name"];
    if (!goodName(name)) { problems.push(`${at}.name: must be 1 to 128 letters, digits, '_', '-', '.' or ':'`); return; }
    if (seen.has(name)) { problems.push(`${at}.name: '${name}' is listed twice`); return; }
    seen.add(name);
    const description = inner["description"];
    if (description !== undefined && (typeof description !== "string" || description.length > TOOL_LIMITS.description)) { problems.push(`${at}.description: must be text of at most ${TOOL_LIMITS.description} characters`); return; }
    const parameters = inner["parameters"] ?? inner["input_schema"];
    if (parameters !== undefined && !isObject(parameters)) { problems.push(`${at}.parameters: must be a JSON Schema mapping`); return; }
    specs.push({ name, ...(description ? { description } : {}), ...(parameters ? { parameters } : {}) });
  });
  return problems.length > before ? undefined : specs;
}

const EMPTY_SCHEMA = { type: "object", properties: {} };
/** The `tools` field of an OpenAI-compatible chat request. */
export const toOpenAiTools = (specs: readonly ToolSpec[]): unknown[] => specs.map(spec => ({ type: "function", function: { name: spec.name, ...(spec.description ? { description: spec.description } : {}), parameters: spec.parameters ?? EMPTY_SCHEMA } }));
/** The `tools` field of an Anthropic Messages request. */
export const toAnthropicTools = (specs: readonly ToolSpec[]): unknown[] => specs.map(spec => ({ name: spec.name, ...(spec.description ? { description: spec.description } : {}), input_schema: spec.parameters ?? EMPTY_SCHEMA }));

/** F1 of the called tool names against the expected ones, as sets (order and repeats do not count). */
export function toolCallF1(called: readonly string[], expected: readonly string[]): { f1: number; precision: number; recall: number; missing: string[]; extra: string[] } {
  const got = new Set(called), want = new Set(expected);
  const hits = [...got].filter(name => want.has(name)).length;
  const precision = got.size ? hits / got.size : 0, recall = want.size ? hits / want.size : 0;
  const f1 = got.size === 0 && want.size === 0 ? 1 : precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { f1, precision, recall, missing: [...want].filter(name => !got.has(name)), extra: [...got].filter(name => !want.has(name)) };
}
