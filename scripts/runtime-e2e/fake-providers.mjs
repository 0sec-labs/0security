// Offline fake LLM provider servers for the runtime e2e harness.
//
// Dependency-free (node:http only). Every wire listens on 127.0.0.1 with an
// ephemeral port, records each request and replies from a scriptable queue.
//
//   const fake = await startFakeProviders();
//   fake.wires.anthropic.push(fake.reply("hi"));            // next request
//   fake.wires.openaiChat.push(fake.status(429, { retryAfter: 0 }), fake.reply("ok"));
//   fake.wires.openaiResponses.push(fake.toolCall("echo", { text: "x" }), fake.reply("done"));
//   fake.wires.anthropic.requests  // [{ method, url, path, headers, body, stream, hasToolResult, aborted, ... }]
//   await fake.close();
//
// Wires: anthropic (/v1/messages and /messages), openaiChat (/chat/completions),
// openaiResponses (/responses), azure (/openai/v1/responses + chat), codex
// (/responses with Codex headers, plus /oauth/token), google
// (/models/<m>:generateContent|streamGenerateContent), models (/models only).
// When the queue is empty a wire answers with `defaultBehavior` (plain text).
// A behaviour is consumed once; use `{ ...b, times: n }` to repeat it n times.

import { createServer } from "node:http";

export const DEFAULT_USAGE = Object.freeze({ input: 100, output: 20, cached: 40 });

// ---- behaviour constructors -------------------------------------------------
export const reply = (text = "fake reply", extra = {}) => ({ kind: "reply", text, ...extra });
export const toolCall = (name = "echo", args = { text: "hello" }, extra = {}) => ({ kind: "tool", name, args, id: extra.id ?? "call_fake_1", ...extra });
export const status = (code, extra = {}) => ({ kind: "status", status: code, ...extra });
export const hang = () => ({ kind: "hang" });
export const usageLimitReached = (extra = {}) => ({ kind: "usage_limit", ...extra });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- tool result detection per wire -----------------------------------------
function anthropicToolResult(body) {
  return (body?.messages ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b?.type === "tool_result"));
}
function chatToolResult(body) {
  return (body?.messages ?? []).some((m) => m?.role === "tool");
}
function responsesToolResult(body) {
  return Array.isArray(body?.input) && body.input.some((i) => i?.type === "function_call_output");
}
function googleToolResult(body) {
  return (body?.contents ?? []).some((c) => (c.parts ?? []).some((p) => p?.functionResponse));
}

// ---- error bodies ----------------------------------------------------------
function errorBody(style, code, message) {
  const kind = code === 401 ? "authentication_error" : code === 429 ? "rate_limit_error" : code === 503 || code === 529 ? "overloaded_error" : "api_error";
  if (style === "anthropic") return { type: "error", error: { type: kind, message } };
  if (style === "google") return { error: { code, message, status: code === 401 ? "UNAUTHENTICATED" : code === 429 ? "RESOURCE_EXHAUSTED" : "UNAVAILABLE" } };
  return { error: { message, type: kind, code: kind } };
}

// ---- Anthropic Messages -----------------------------------------------------
function anthropicMessage(b, u, model) {
  const content = b.kind === "tool"
    ? [{ type: "tool_use", id: b.id, name: b.name, input: b.args }]
    : [{ type: "text", text: b.text }];
  return {
    id: "msg_fake_1", type: "message", role: "assistant", model, content,
    stop_reason: b.kind === "tool" ? "tool_use" : "end_turn", stop_sequence: null,
    usage: { input_tokens: u.input - u.cached, output_tokens: u.output, cache_read_input_tokens: u.cached, cache_creation_input_tokens: 0 },
  };
}
function anthropicSse(res, b, u, model) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const msg = anthropicMessage(b, u, model);
  emit("message_start", { message: { ...msg, content: [], stop_reason: null, usage: { input_tokens: u.input - u.cached, output_tokens: 1, cache_read_input_tokens: u.cached, cache_creation_input_tokens: 0 } } });
  if (b.kind === "tool") {
    emit("content_block_start", { index: 0, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
    const json = JSON.stringify(b.args);
    const mid = Math.max(1, Math.floor(json.length / 2));
    emit("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: json.slice(0, mid) } });
    emit("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: json.slice(mid) } });
  } else {
    emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    const mid = Math.max(1, Math.floor(b.text.length / 2));
    emit("content_block_delta", { index: 0, delta: { type: "text_delta", text: b.text.slice(0, mid) } });
    emit("content_block_delta", { index: 0, delta: { type: "text_delta", text: b.text.slice(mid) } });
  }
  emit("content_block_stop", { index: 0 });
  emit("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: { output_tokens: u.output } });
  emit("message_stop", {});
  res.end();
}

// ---- OpenAI chat completions ------------------------------------------------
function chatUsage(u) {
  return { prompt_tokens: u.input, completion_tokens: u.output, total_tokens: u.input + u.output, prompt_tokens_details: { cached_tokens: u.cached } };
}
function chatMessage(b, u, model) {
  const message = b.kind === "tool"
    ? { role: "assistant", content: null, tool_calls: [{ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.args) } }] }
    : { role: "assistant", content: b.text };
  return { id: "chatcmpl-fake-1", object: "chat.completion", created: 1, model, choices: [{ index: 0, message, finish_reason: b.kind === "tool" ? "tool_calls" : "stop" }], usage: chatUsage(u) };
}
function chatSse(res, b, u, model) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const base = { id: "chatcmpl-fake-1", object: "chat.completion.chunk", created: 1, model };
  const send = (choices, usage) => res.write(`data: ${JSON.stringify({ ...base, choices, ...(usage ? { usage } : {}) })}\n\n`);
  send([{ index: 0, delta: { role: "assistant", content: b.kind === "tool" ? null : "" }, finish_reason: null }]);
  if (b.kind === "tool") {
    const json = JSON.stringify(b.args);
    const mid = Math.max(1, Math.floor(json.length / 2));
    send([{ index: 0, delta: { tool_calls: [{ index: 0, id: b.id, type: "function", function: { name: b.name, arguments: json.slice(0, mid) } }] }, finish_reason: null }]);
    send([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: json.slice(mid) } }] }, finish_reason: null }]);
  } else {
    const mid = Math.max(1, Math.floor(b.text.length / 2));
    send([{ index: 0, delta: { content: b.text.slice(0, mid) }, finish_reason: null }]);
    send([{ index: 0, delta: { content: b.text.slice(mid) }, finish_reason: null }]);
  }
  send([{ index: 0, delta: {}, finish_reason: b.kind === "tool" ? "tool_calls" : "stop" }]);
  send([], chatUsage(u));
  res.write("data: [DONE]\n\n");
  res.end();
}

// ---- OpenAI Responses -------------------------------------------------------
function responsesUsage(u) {
  return { input_tokens: u.input, output_tokens: u.output, total_tokens: u.input + u.output, input_tokens_details: { cached_tokens: u.cached }, output_tokens_details: { reasoning_tokens: 0 } };
}
function responsesOutput(b) {
  return b.kind === "tool"
    ? { type: "function_call", id: "fc_fake_1", call_id: b.id, name: b.name, arguments: JSON.stringify(b.args), status: "completed" }
    : { type: "message", id: "msg_fake_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: b.text, annotations: [] }] };
}
function responsesObject(b, u, model, statusText = "completed") {
  return { id: "resp_fake_1", object: "response", created_at: 1, status: statusText, model, output: statusText === "completed" ? [responsesOutput(b)] : [], usage: statusText === "completed" ? responsesUsage(u) : null, parallel_tool_calls: true, tools: [] };
}
function responsesSse(res, b, u, model) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let seq = 0;
  const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  emit("response.created", { response: responsesObject(b, u, model, "in_progress") });
  emit("response.in_progress", { response: responsesObject(b, u, model, "in_progress") });
  const out = responsesOutput(b);
  if (b.kind === "tool") {
    emit("response.output_item.added", { output_index: 0, item: { ...out, arguments: "", status: "in_progress" } });
    const json = out.arguments;
    const mid = Math.max(1, Math.floor(json.length / 2));
    emit("response.function_call_arguments.delta", { item_id: out.id, output_index: 0, delta: json.slice(0, mid) });
    emit("response.function_call_arguments.delta", { item_id: out.id, output_index: 0, delta: json.slice(mid) });
    emit("response.function_call_arguments.done", { item_id: out.id, output_index: 0, arguments: json });
    emit("response.output_item.done", { output_index: 0, item: out });
  } else {
    emit("response.output_item.added", { output_index: 0, item: { type: "message", id: out.id, role: "assistant", status: "in_progress", content: [] } });
    emit("response.content_part.added", { item_id: out.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    const mid = Math.max(1, Math.floor(b.text.length / 2));
    emit("response.output_text.delta", { item_id: out.id, output_index: 0, content_index: 0, delta: b.text.slice(0, mid) });
    emit("response.output_text.delta", { item_id: out.id, output_index: 0, content_index: 0, delta: b.text.slice(mid) });
    emit("response.output_text.done", { item_id: out.id, output_index: 0, content_index: 0, text: b.text });
    emit("response.content_part.done", { item_id: out.id, output_index: 0, content_index: 0, part: out.content[0] });
    emit("response.output_item.done", { output_index: 0, item: out });
  }
  emit("response.completed", { response: responsesObject(b, u, model) });
  res.end();
}

// ---- Google generateContent -------------------------------------------------
function googleBody(b, u) {
  const parts = b.kind === "tool" ? [{ functionCall: { name: b.name, args: b.args } }] : [{ text: b.text }];
  return {
    candidates: [{ content: { role: "model", parts }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: u.input, candidatesTokenCount: u.output, totalTokenCount: u.input + u.output, cachedContentTokenCount: u.cached },
    modelVersion: "fake-gemini",
  };
}

// ---- wire definitions -------------------------------------------------------
// match(path) -> endpoint label or undefined. check(headers) -> error string or undefined.
function bearer(h) { const a = h.authorization; return typeof a === "string" && a.toLowerCase().startsWith("bearer ") ? a.slice(7).trim() : undefined; }

const WIRES = {
  anthropic: {
    errorStyle: "anthropic",
    match: (p) => (/\/messages$/.test(p) ? "messages" : undefined),
    check: (h, o) => (o.apiKey && h["x-api-key"] !== o.apiKey && bearer(h) !== o.apiKey ? "invalid x-api-key" : !h["x-api-key"] && !bearer(h) ? "missing x-api-key" : undefined),
    toolResult: anthropicToolResult,
    json: anthropicMessage, sse: anthropicSse,
  },
  openaiChat: {
    errorStyle: "openai",
    match: (p) => (/\/chat\/completions$/.test(p) ? "chat" : undefined),
    check: (h, o) => (!bearer(h) ? "missing bearer token" : o.apiKey && bearer(h) !== o.apiKey ? "invalid bearer token" : undefined),
    toolResult: chatToolResult,
    json: chatMessage, sse: chatSse,
  },
  openaiResponses: {
    errorStyle: "openai",
    match: (p) => (/\/responses$/.test(p) ? "responses" : undefined),
    check: (h, o) => (!bearer(h) ? "missing bearer token" : o.apiKey && bearer(h) !== o.apiKey ? "invalid bearer token" : undefined),
    toolResult: responsesToolResult,
    json: (b, u, m) => responsesObject(b, u, m), sse: responsesSse,
  },
  azure: {
    errorStyle: "openai",
    match: (p) => (/\/responses$/.test(p) ? "responses" : /\/chat\/completions$/.test(p) ? "chat" : undefined),
    check: (h, o) => {
      const key = h["api-key"] ?? bearer(h);
      return !key ? "missing api-key or bearer" : o.apiKey && key !== o.apiKey ? "invalid credential" : undefined;
    },
    toolResult: (body, endpoint) => (endpoint === "responses" ? responsesToolResult(body) : chatToolResult(body)),
    json: (b, u, m, endpoint) => (endpoint === "responses" ? responsesObject(b, u, m) : chatMessage(b, u, m)),
    sse: (res, b, u, m, endpoint) => (endpoint === "responses" ? responsesSse(res, b, u, m) : chatSse(res, b, u, m)),
  },
  codex: {
    errorStyle: "openai",
    match: (p) => (/\/responses$/.test(p) ? "responses" : p === "/oauth/token" ? "oauth" : undefined),
    check: (h) => {
      const missing = ["authorization", "chatgpt-account-id", "session_id", "originator"].filter((k) => !h[k]);
      if (missing.length) return `missing codex headers: ${missing.join(", ")}`;
      return bearer(h) ? undefined : "authorization is not a bearer token";
    },
    toolResult: responsesToolResult,
    json: (b, u, m) => responsesObject(b, u, m), sse: responsesSse,
  },
  google: {
    errorStyle: "google",
    match: (p) => (/\/models\/[^/]+:(stream)?[gG]enerateContent$/.test(p) ? "generate" : undefined),
    check: (h, o, url) => {
      const key = h["x-goog-api-key"] ?? url.searchParams.get("key") ?? bearer(h);
      return !key ? "missing google api key" : o.apiKey && key !== o.apiKey ? "invalid key" : undefined;
    },
    toolResult: googleToolResult,
    json: (b, u) => googleBody(b, u),
    sse: (res, b, u) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(`data: ${JSON.stringify(googleBody(b, u))}\n\n`);
      res.end();
    },
  },
  models: {
    errorStyle: "openai",
    match: () => undefined,
    check: () => undefined,
    toolResult: () => false,
  },
};

export const MODEL_CATALOG = [{ id: "fake-model", object: "model", type: "model", display_name: "Fake Model", owned_by: "fake" }];

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return { text, json: undefined };
  try { return { text, json: JSON.parse(text) }; } catch { return { text, json: undefined, formBody: Object.fromEntries(new URLSearchParams(text)) }; }
}

function startWire(name, def, opts) {
  const wire = {
    name, url: "", port: 0,
    requests: [], queue: [], defaultBehavior: reply("fake reply"),
    usage: { ...DEFAULT_USAGE, ...(opts.usage ?? {}) },
    apiKey: opts.apiKey, model: opts.model ?? "fake-model",
    oauthTokens: [],
    /** Queue behaviours for the next requests (not counting /models and /oauth/token). */
    push(...items) { for (const i of items) wire.queue.push({ ...i, left: i.times ?? 1 }); return wire; },
    /** Convenience: tool call on the next request, plain text on the one after. */
    scriptToolRoundTrip(name = "echo", args = { text: "hello" }, finalText = "tool done") { return wire.push(toolCall(name, args), reply(finalText)); },
    clear() { wire.queue.length = 0; wire.requests.length = 0; wire.oauthTokens.length = 0; },
    /** Model requests only (excludes catalog and oauth traffic). */
    get modelRequests() { return wire.requests.filter((r) => r.endpoint && r.endpoint !== "oauth" && r.endpoint !== "catalog"); },
    async waitFor(predicate, timeoutMs = 5000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) { if (predicate(wire.requests)) return true; await sleep(20); }
      return false;
    },
  };
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname.replace(/\/{2,}/g, "/");
    const { text, json, formBody } = await readBody(req);
    const rec = { method: req.method, url: req.url, path, headers: req.headers, body: json ?? formBody, rawBody: text, stream: undefined, endpoint: undefined, hasToolResult: false, behavior: undefined, status: undefined, aborted: false, finished: false };
    wire.requests.push(rec);
    res.on("close", () => { if (!res.writableFinished) rec.aborted = true; else rec.finished = true; });
    const sendJson = (code, obj, headers = {}) => {
      rec.status = code;
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };

    if (req.method === "GET" && /\/models$/.test(path)) {
      rec.endpoint = "catalog"; rec.status = 200;
      return sendJson(200, { object: "list", data: MODEL_CATALOG, models: MODEL_CATALOG.map((m) => ({ name: `models/${m.id}`, ...m })) });
    }
    if (def.match(path) === "oauth" && req.method === "POST") {
      rec.endpoint = "oauth";
      const refresh = (json ?? formBody)?.refresh_token;
      wire.oauthTokens.push(refresh);
      return sendJson(200, { access_token: `fake-access-${wire.oauthTokens.length}`, refresh_token: `fake-refresh-${wire.oauthTokens.length}`, id_token: opts.idToken ?? undefined, token_type: "Bearer", expires_in: 3600 });
    }
    const endpoint = def.match(path);
    if (req.method !== "POST" || !endpoint) {
      rec.status = 404;
      return sendJson(404, errorBody(def.errorStyle, 404, `fake provider: no route for ${req.method} ${path}`));
    }
    rec.endpoint = endpoint;
    rec.stream = json?.stream === true || /streamGenerateContent$/.test(path);
    rec.hasToolResult = Boolean(def.toolResult(json, endpoint));
    rec.model = json?.model ?? path.match(/models\/([^/:]+)/)?.[1] ?? wire.model;

    const authError = def.check(req.headers, { apiKey: wire.apiKey }, url);
    if (authError) { rec.behavior = "auth_rejected"; return sendJson(401, errorBody(def.errorStyle, 401, `fake provider: ${authError}`)); }

    // Next scripted behaviour, else the default.
    let b = wire.queue[0];
    if (b) { b.left -= 1; if (b.left <= 0) wire.queue.shift(); } else b = wire.defaultBehavior;
    rec.behavior = b.kind;

    if (b.delayMs) await sleep(b.delayMs);
    if (b.kind === "hang") { rec.status = "hung"; return; /* keep the socket open until the client aborts */ }
    if (b.kind === "status") {
      const headers = b.retryAfter !== undefined ? { "retry-after": String(b.retryAfter) } : {};
      return sendJson(b.status, b.body ?? errorBody(def.errorStyle, b.status, b.message ?? `fake provider: status ${b.status}`), headers);
    }
    if (b.kind === "usage_limit") {
      return sendJson(429, b.body ?? { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_in_seconds: 3600, resets_at: Math.floor(Date.now() / 1000) + 3600 } });
    }
    const usage = { ...wire.usage, ...(b.usage ?? {}) };
    rec.status = 200;
    if (rec.stream) return def.sse(res, b, usage, rec.model, endpoint);
    return sendJson(200, def.json(b, usage, rec.model, endpoint));
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      wire.port = server.address().port;
      wire.url = `http://127.0.0.1:${wire.port}`;
      wire.close = () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
      resolve(wire);
    });
  });
}

/**
 * Start one fake server per wire (or only `options.only`, a list of wire names). `options[wireName]` may set `{ apiKey, model, usage }`
 * (apiKey: reject any other credential with 401). Returns { wires, reply, toolCall, status,
 * hang, usageLimitReached, close, reset }.
 */
export async function startFakeProviders(options = {}) {
  const names = options.only ?? Object.keys(WIRES);
  const started = await Promise.all(names.map((n) => startWire(n, WIRES[n], options[n] ?? {})));
  const wires = Object.fromEntries(started.map((w) => [w.name, w]));
  return {
    wires, reply, toolCall, status, hang, usageLimitReached,
    reset() { for (const w of started) w.clear(); },
    async close() { await Promise.all(started.map((w) => w.close())); },
  };
}
