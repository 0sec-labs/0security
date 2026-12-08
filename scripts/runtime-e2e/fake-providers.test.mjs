import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startFakeProviders } from "./fake-providers.mjs";

let fake;
before(async () => { fake = await startFakeProviders({ anthropic: { apiKey: "k-ant" } }); });
after(async () => { await fake.close(); });

const post = (url, body, headers = {}, init = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), ...init });
const sse = async (res) => (await res.text()).split("\n\n").filter(Boolean).map((chunk) => {
  const lines = chunk.split("\n");
  const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
  const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
  return { event, data: data === "[DONE]" ? data : JSON.parse(data) };
});

describe("fake providers", () => {
  test("anthropic JSON text, tool call round trip and usage", async () => {
    const w = fake.wires.anthropic; w.clear();
    const h = { "x-api-key": "k-ant", "anthropic-version": "2023-06-01" };
    w.push(fake.toolCall("echo", { text: "a" }, { id: "toolu_1" }), fake.reply("final"));
    let j = await (await post(`${w.url}/v1/messages`, { model: "m", messages: [{ role: "user", content: "hi" }] }, h)).json();
    assert.equal(j.content[0].type, "tool_use");
    assert.equal(j.stop_reason, "tool_use");
    assert.equal(j.usage.cache_read_input_tokens, 40);
    j = await (await post(`${w.url}/v1/messages`, { model: "m", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a" }] }] }, h)).json();
    assert.equal(j.content[0].text, "final");
    assert.deepEqual(w.requests.map((r) => r.hasToolResult), [false, true]);
  });

  test("anthropic SSE, /messages variant, and 401 on bad key", async () => {
    const w = fake.wires.anthropic; w.clear();
    const res = await post(`${w.url}/messages`, { stream: true, messages: [] }, { "x-api-key": "k-ant" });
    const ev = await sse(res);
    assert.deepEqual(ev.map((e) => e.event), ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    assert.equal((await post(`${w.url}/v1/messages`, {}, { "x-api-key": "wrong" })).status, 401);
  });

  test("openai chat JSON, SSE tool call and usage", async () => {
    const w = fake.wires.openaiChat; w.clear();
    const h = { authorization: "Bearer k" };
    assert.equal((await post(`${w.url}/chat/completions`, {})).status, 401);
    const j = await (await post(`${w.url}/chat/completions`, { messages: [] }, h)).json();
    assert.equal(j.choices[0].message.content, "fake reply");
    assert.equal(j.usage.prompt_tokens_details.cached_tokens, 40);
    w.push(fake.toolCall("echo", { text: "x" }));
    const ev = await sse(await post(`${w.url}/chat/completions`, { stream: true, messages: [] }, h));
    const args = ev.map((e) => e.data?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments ?? "").join("");
    assert.deepEqual(JSON.parse(args), { text: "x" });
    assert.equal(ev.at(-1).data, "[DONE]");
    assert.equal(ev.at(-2).data.usage.completion_tokens, 20);
    await post(`${w.url}/chat/completions`, { messages: [{ role: "tool", content: "x" }] }, h);
    assert.equal(w.requests.at(-1).hasToolResult, true);
  });

  test("openai responses full SSE event sequence incl. function_call", async () => {
    const w = fake.wires.openaiResponses; w.clear();
    const h = { authorization: "Bearer k" };
    let ev = await sse(await post(`${w.url}/responses`, { stream: true, input: [] }, h));
    assert.deepEqual(ev.map((e) => e.event), ["response.created", "response.in_progress", "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed"]);
    assert.equal(ev.at(-1).data.response.usage.input_tokens_details.cached_tokens, 40);
    w.push(fake.toolCall("echo", { text: "y" }, { id: "call_9" }));
    ev = await sse(await post(`${w.url}/responses`, { stream: true, input: [] }, h));
    const done = ev.find((e) => e.event === "response.output_item.done").data.item;
    assert.equal(done.type, "function_call");
    assert.equal(done.call_id, "call_9");
    await post(`${w.url}/responses`, { input: [{ type: "function_call_output", call_id: "call_9", output: "y" }] }, h);
    assert.equal(w.requests.at(-1).hasToolResult, true);
  });

  test("azure accepts api-key or bearer on responses and chat", async () => {
    const w = fake.wires.azure; w.clear();
    assert.equal((await post(`${w.url}/openai/v1/responses`, {}, { "api-key": "k" })).status, 200);
    assert.equal((await post(`${w.url}/openai/v1/responses`, {}, { authorization: "Bearer t" })).status, 200);
    const chat = await (await post(`${w.url}/openai/v1/chat/completions`, {}, { "api-key": "k" })).json();
    assert.equal(chat.object, "chat.completion");
    assert.equal((await post(`${w.url}/openai/v1/chat/completions`, {})).status, 401);
  });

  test("codex needs all protocol headers; oauth refresh endpoint works", async () => {
    const w = fake.wires.codex; w.clear();
    const ok = { authorization: "Bearer t", "chatgpt-account-id": "acct", session_id: "s", originator: "o" };
    assert.equal((await post(`${w.url}/backend-api/codex/responses`, { stream: true }, { authorization: "Bearer t" })).status, 401);
    const res = await post(`${w.url}/backend-api/codex/responses`, { stream: true }, ok);
    assert.equal(res.status, 200);
    assert.equal((await sse(res)).at(-1).event, "response.completed");
    const tok = await (await post(`${w.url}/oauth/token`, { grant_type: "refresh_token", refresh_token: "r1" })).json();
    assert.equal(tok.access_token, "fake-access-1");
    assert.deepEqual(w.oauthTokens, ["r1"]);
  });

  test("google generateContent JSON, SSE and tool call", async () => {
    const w = fake.wires.google; w.clear();
    const h = { "x-goog-api-key": "k" };
    const j = await (await post(`${w.url}/models/gemini-x:generateContent`, { contents: [] }, h)).json();
    assert.equal(j.candidates[0].content.parts[0].text, "fake reply");
    assert.equal(j.usageMetadata.cachedContentTokenCount, 40);
    w.push(fake.toolCall("echo", { text: "g" }));
    const ev = await sse(await post(`${w.url}/models/gemini-x:streamGenerateContent?alt=sse`, { contents: [{ role: "user", parts: [{ functionResponse: { name: "echo", response: {} } }] }] }, h));
    assert.equal(ev[0].data.candidates[0].content.parts[0].functionCall.name, "echo");
    assert.equal(w.requests.at(-1).hasToolResult, true);
  });

  test("status, retry-after, usage_limit_reached and /models catalog", async () => {
    const w = fake.wires.openaiChat; w.clear();
    const h = { authorization: "Bearer k" };
    w.push(fake.status(429, { retryAfter: 0 }), fake.status(503), fake.usageLimitReached());
    let r = await post(`${w.url}/chat/completions`, {}, h);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get("retry-after"), "0");
    assert.equal((await post(`${w.url}/chat/completions`, {}, h)).status, 503);
    r = await post(`${w.url}/chat/completions`, {}, h);
    assert.equal((await r.json()).error.type, "usage_limit_reached");
    const cat = await (await fetch(`${fake.wires.models.url}/models`)).json();
    assert.equal(cat.data[0].id, "fake-model");
  });

  test("hang is held until the client aborts and is recorded", async () => {
    const w = fake.wires.openaiChat; w.clear();
    w.push(fake.hang());
    const ac = new AbortController();
    const p = post(`${w.url}/chat/completions`, {}, { authorization: "Bearer k" }, { signal: ac.signal }).catch((e) => e.name);
    assert.ok(await w.waitFor((rs) => rs.length === 1));
    ac.abort();
    assert.equal(await p, "AbortError");
    assert.ok(await w.waitFor((rs) => rs.some((r) => r.aborted)));
  });
});
