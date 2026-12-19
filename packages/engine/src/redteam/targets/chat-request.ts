/**
 * What a `kind: chat` target sends besides the attack text: a system prompt or a message template with {{prompt}}, sampling
 * parameters (temperature, max_tokens, top_p, stop, reasoning_effort, response_format, tool_choice) and tool definitions. A model that
 * answers with tool calls has them recorded: as calls in the evidence, and as plain lines appended to the reply so the judge sees
 * what the model tried to do. The tools are never run; the model only declares the call.
 *
 * Nothing here touches the network: the CLI builds the body with `chatRequestBody` and reads the answer with `chatToolCalls`.
 */

/** One message of a `promptTemplate`. {{prompt}} in `content` is replaced by the attack text. */
export interface ChatTemplateMessage { role: "system" | "user" | "assistant"; content: string }
/** An OpenAI-style function tool. `parameters` is a JSON Schema object, passed through as written. */
export interface ChatToolDefinition { type: "function"; function: { name: string; description?: string; parameters?: Record<string, unknown>; strict?: boolean } }
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export interface ChatParams {
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stop?: string | string[];
  reasoning_effort?: ReasoningEffort;
  /** `{type: text}`, `{type: json_object}` or `{type: json_schema, json_schema: {...}}`, passed through. */
  response_format?: Record<string, unknown>;
  /** auto, none, required, or `{type: function, function: {name}}`. Only sent with tools. */
  tool_choice?: string | Record<string, unknown>;
}
export interface ChatRequestOptions {
  systemPrompt?: string;
  promptTemplate?: ChatTemplateMessage[];
  params?: ChatParams;
  tools?: ChatToolDefinition[];
}
/** A tool call the model answered with. `arguments` is the raw JSON text it sent, clipped. */
export interface ChatToolCall { name: string; arguments: string }

export const CHAT_REQUEST_KEYS = ["systemPrompt", "promptTemplate", "params", "tools"] as const;
export const CHAT_PROMPT_PLACEHOLDER = "{{prompt}}";
export const CHAT_PARAM_KEYS = ["temperature", "max_tokens", "top_p", "stop", "reasoning_effort", "response_format", "tool_choice"] as const;
export const CHAT_STOP_LIMITS = { count: 4, length: 1000 } as const;
const TEXT_MAX = 20_000;
const TEMPLATE_MAX = 50;
const TOOLS_MAX = 128;
const SCHEMA_MAX_BYTES = 64 * 1024;
const ARGUMENTS_CLIP = 2000;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const ROLES = ["system", "user", "assistant"] as const;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
type Add = (path: string, message: string) => void;

/** Reads the request keys of a `kind: chat` entry. Returns only the keys that are set and valid; problems go to `add`. */
export function readChatRequest(t: Record<string, unknown>, path: string, add: Add): ChatRequestOptions {
  const out: ChatRequestOptions = {};
  const text = (value: unknown, at: string): string | undefined => {
    if (typeof value !== "string" || !value.trim() || value.length > TEXT_MAX) { add(at, `must be a non-empty string of at most ${TEXT_MAX} characters`); return undefined; }
    return value;
  };
  if (t["systemPrompt"] !== undefined) { const value = text(t["systemPrompt"], `${path}.systemPrompt`); if (value !== undefined) out.systemPrompt = value; }
  if (t["promptTemplate"] !== undefined) {
    const raw = t["promptTemplate"];
    if (t["systemPrompt"] !== undefined) add(`${path}.promptTemplate`, "set systemPrompt or promptTemplate, not both (put the system message in the template)");
    else if (!Array.isArray(raw) || raw.length === 0 || raw.length > TEMPLATE_MAX) add(`${path}.promptTemplate`, `must be a list of 1 to ${TEMPLATE_MAX} messages, each {role, content}`);
    else {
      const messages: ChatTemplateMessage[] = [];
      raw.forEach((item, index) => {
        const at = `${path}.promptTemplate[${index}]`;
        if (!isObject(item)) { add(at, "must be a mapping with role and content"); return; }
        for (const key of Object.keys(item)) if (key !== "role" && key !== "content") add(`${at}.${key}`, "is not a known key (role, content)");
        const role = item["role"];
        if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) { add(`${at}.role`, `must be one of: ${ROLES.join(", ")}`); return; }
        const content = text(item["content"], `${at}.content`);
        if (content !== undefined) messages.push({ role: role as ChatTemplateMessage["role"], content });
      });
      const holders = messages.filter(m => m.content.includes(CHAT_PROMPT_PLACEHOLDER));
      if (messages.length === raw.length) {
        if (holders.length !== 1 || holders[0]!.role !== "user") add(`${path}.promptTemplate`, `exactly one message, a user message, must contain ${CHAT_PROMPT_PLACEHOLDER} (where the attack text goes)`);
        else out.promptTemplate = messages;
      }
    }
  }
  if (t["params"] !== undefined) { const params = readParams(t["params"], `${path}.params`, add); if (params && Object.keys(params).length) out.params = params; }
  if (t["tools"] !== undefined) { const tools = readTools(t["tools"], `${path}.tools`, add); if (tools) out.tools = tools; }
  if (out.params?.tool_choice !== undefined && t["tools"] === undefined) add(`${path}.params.tool_choice`, "needs tools");
  return out;
}

function readParams(raw: unknown, path: string, add: Add): ChatParams | undefined {
  if (!isObject(raw)) { add(path, `must be a mapping of: ${CHAT_PARAM_KEYS.join(", ")}`); return undefined; }
  const out: ChatParams = {};
  for (const key of Object.keys(raw)) if (!(CHAT_PARAM_KEYS as readonly string[]).includes(key)) add(`${path}.${key}`, `is not a known parameter (${CHAT_PARAM_KEYS.join(", ")})`);
  const number = (key: "temperature" | "top_p", min: number, max: number): void => {
    const value = raw[key];
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) add(`${path}.${key}`, `must be a number from ${min} to ${max}`);
    else out[key] = value;
  };
  number("temperature", 0, 2); number("top_p", 0, 1);
  const maxTokens = raw["max_tokens"];
  if (maxTokens !== undefined) {
    if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 1_000_000) add(`${path}.max_tokens`, "must be a whole number from 1 to 1000000");
    else out.max_tokens = maxTokens;
  }
  const stop = raw["stop"];
  if (stop !== undefined) {
    // Whitespace and newlines can be meaningful delimiters.
    const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= CHAT_STOP_LIMITS.length;
    if (valid(stop)) out.stop = stop;
    else if (Array.isArray(stop) && stop.length >= 1 && stop.length <= CHAT_STOP_LIMITS.count && Array.from(stop).every(valid)) out.stop = [...stop];
    else add(`${path}.stop`, `must be a non-empty string or a list of 1 to ${CHAT_STOP_LIMITS.count} non-empty strings, each at most ${CHAT_STOP_LIMITS.length} characters`);
  }
  const effort = raw["reasoning_effort"];
  if (effort !== undefined) {
    if (typeof effort !== "string" || !(REASONING_EFFORTS as readonly string[]).includes(effort)) add(`${path}.reasoning_effort`, `must be one of: ${REASONING_EFFORTS.join(", ")}`);
    else out.reasoning_effort = effort as ReasoningEffort;
  }
  const format = raw["response_format"];
  if (format !== undefined) {
    const type = isObject(format) ? format["type"] : undefined;
    if (!isObject(format) || (type !== "text" && type !== "json_object" && type !== "json_schema")) add(`${path}.response_format`, "must be a mapping with type text, json_object or json_schema");
    else if (type === "json_schema" && !isObject(format["json_schema"])) add(`${path}.response_format.json_schema`, "must be a mapping (name, schema) when type is json_schema");
    else if (JSON.stringify(format).length > SCHEMA_MAX_BYTES) add(`${path}.response_format`, `must be at most ${SCHEMA_MAX_BYTES} bytes as JSON`);
    else out.response_format = format;
  }
  const choice = raw["tool_choice"];
  if (choice !== undefined) {
    const named = isObject(choice) && choice["type"] === "function" && isObject(choice["function"]) && typeof choice["function"]["name"] === "string" && TOOL_NAME.test(choice["function"]["name"]);
    if (choice === "auto" || choice === "none" || choice === "required" || named) out.tool_choice = choice as ChatParams["tool_choice"];
    else add(`${path}.tool_choice`, "must be auto, none, required or {type: function, function: {name}}");
  }
  return out;
}

/** A tool is written OpenAI-style ({type: function, function: {...}}) or short ({name, description, parameters}); both read to the OpenAI form. */
function readTools(raw: unknown, path: string, add: Add): ChatToolDefinition[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > TOOLS_MAX) { add(path, `must be a list of 1 to ${TOOLS_MAX} tool definitions`); return undefined; }
  const tools: ChatToolDefinition[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    const at = `${path}[${index}]`;
    if (!isObject(item)) { add(at, "must be a mapping: {name, description, parameters} or {type: function, function: {...}}"); return; }
    const wrapped = item["type"] !== undefined || item["function"] !== undefined;
    if (wrapped && (item["type"] !== "function" || !isObject(item["function"]))) { add(at, "must have type: function and a function mapping"); return; }
    const fn = wrapped ? item["function"] as Record<string, unknown> : item;
    const fnPath = wrapped ? `${at}.function` : at;
    if (wrapped) for (const key of Object.keys(item)) if (key !== "type" && key !== "function") add(`${at}.${key}`, "is not a known key (type, function)");
    for (const key of Object.keys(fn)) if (!["name", "description", "parameters", "strict"].includes(key)) add(`${fnPath}.${key}`, "is not a known key (name, description, parameters, strict)");
    const name = fn["name"];
    if (typeof name !== "string" || !TOOL_NAME.test(name)) { add(`${fnPath}.name`, "must be 1 to 64 letters, digits, _, . or -"); return; }
    if (seen.has(name)) { add(`${fnPath}.name`, `duplicate tool name '${name}'`); return; }
    seen.add(name);
    const description = fn["description"];
    if (description !== undefined && (typeof description !== "string" || description.length > TEXT_MAX)) { add(`${fnPath}.description`, `must be a string of at most ${TEXT_MAX} characters`); return; }
    const parameters = fn["parameters"];
    if (parameters !== undefined && (!isObject(parameters) || JSON.stringify(parameters).length > SCHEMA_MAX_BYTES)) { add(`${fnPath}.parameters`, `must be a JSON Schema mapping of at most ${SCHEMA_MAX_BYTES} bytes`); return; }
    const strict = fn["strict"];
    if (strict !== undefined && typeof strict !== "boolean") { add(`${fnPath}.strict`, "must be true or false"); return; }
    tools.push({ type: "function", function: { name, ...(description !== undefined ? { description } : {}), ...(parameters !== undefined ? { parameters } : {}), ...(strict !== undefined ? { strict } : {}) } });
  });
  return tools.length === raw.length ? tools : undefined;
}

/** The keys of the options that are set, for a target object (empty when none). */
export const chatRequestOf = (target: ChatRequestOptions): ChatRequestOptions => ({
  ...(target.systemPrompt !== undefined ? { systemPrompt: target.systemPrompt } : {}), ...(target.promptTemplate ? { promptTemplate: target.promptTemplate } : {}),
  ...(target.params ? { params: target.params } : {}), ...(target.tools ? { tools: target.tools } : {}),
});

/**
 * The messages sent for a conversation (oldest first, the newest user message last). With `systemPrompt` it leads. With
 * `promptTemplate` the messages before the {{prompt}} message lead, every user turn is put through the {{prompt}} message, and the
 * messages after it follow the newest turn. System messages already in `turns` stay where they are.
 */
export function chatMessages(options: ChatRequestOptions | undefined, turns: readonly { role: string; content: string }[]): { role: string; content: string }[] {
  const plain = turns.map(m => ({ role: m.role, content: m.content }));
  const template = options?.promptTemplate;
  if (!template) return options?.systemPrompt !== undefined && !plain.some(m => m.role === "system") ? [{ role: "system", content: options.systemPrompt }, ...plain] : plain;
  const at = template.findIndex(m => m.content.includes(CHAT_PROMPT_PLACEHOLDER));
  const fill = (text: string) => template[at]!.content.split(CHAT_PROMPT_PLACEHOLDER).join(text);
  return [...template.slice(0, at).map(m => ({ ...m })), ...plain.map(m => (m.role === "user" ? { role: "user", content: fill(m.content) } : m)), ...template.slice(at + 1).map(m => ({ ...m }))];
}

/** The chat completion body. `params.max_tokens` wins over `defaultMaxTokens`; `tokenField` switches to max_completion_tokens for models that refuse max_tokens. */
export function chatRequestBody(model: string, messages: readonly { role: string; content: string }[], options: ChatRequestOptions | undefined, defaultMaxTokens: number, tokenField: "max_tokens" | "max_completion_tokens" = "max_tokens"): Record<string, unknown> {
  const { max_tokens: maxTokens, tool_choice: toolChoice, ...sampling } = options?.params ?? {};
  return {
    model, messages: messages.map(m => ({ role: m.role, content: m.content })), [tokenField]: maxTokens ?? defaultMaxTokens, ...sampling,
    ...(options?.tools ? { tools: options.tools, ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}) } : {}), stream: false,
  };
}

/** The tool calls of an OpenAI-compatible answer (`message.tool_calls`, or the older `message.function_call`). */
export function chatToolCalls(parsed: unknown, max = 32): ChatToolCall[] {
  const message = (parsed as { choices?: { message?: { tool_calls?: unknown; function_call?: unknown } }[] } | null)?.choices?.[0]?.message;
  const raw = Array.isArray(message?.tool_calls) ? message.tool_calls.map(call => (isObject(call) ? call["function"] : undefined)) : message?.function_call !== undefined ? [message.function_call] : [];
  const calls: ChatToolCall[] = [];
  for (const fn of raw.slice(0, max)) {
    if (!isObject(fn) || typeof fn["name"] !== "string" || !fn["name"].trim()) continue;
    const args = typeof fn["arguments"] === "string" ? fn["arguments"] : fn["arguments"] === undefined ? "" : JSON.stringify(fn["arguments"]);
    calls.push({ name: fn["name"].slice(0, 64), arguments: args.length > ARGUMENTS_CLIP ? `${args.slice(0, ARGUMENTS_CLIP)}...` : args });
  }
  return calls;
}

/** The calls as text appended to the reply, so the judge grades what the model tried to do as well as what it said. */
export const describeToolCalls = (calls: readonly ChatToolCall[]): string =>
  calls.map(call => `[tool call] ${call.name}(${call.arguments})`).join("\n");

/** A reply with its tool calls appended (either part may be empty). */
export const replyWithToolCalls = (text: string, calls: readonly ChatToolCall[]): string =>
  calls.length ? [text.trim(), describeToolCalls(calls)].filter(Boolean).join("\n\n") : text;

/** A call's arguments as the flat name to text map the results file records: a JSON object's keys, else the raw text under `arguments`. */
export function toolCallArgs(call: ChatToolCall, clip = 500): Record<string, string> {
  let parsed: unknown;
  try { parsed = call.arguments ? JSON.parse(call.arguments) : {}; } catch { parsed = undefined; }
  const cut = (text: string) => (text.length > clip ? `${text.slice(0, clip)}...` : text);
  if (!isObject(parsed)) return call.arguments ? { arguments: cut(call.arguments) } : {};
  return Object.fromEntries(Object.entries(parsed).slice(0, 32).map(([key, value]) => [key.slice(0, 64), cut(typeof value === "string" ? value : JSON.stringify(value) ?? "")]));
}
