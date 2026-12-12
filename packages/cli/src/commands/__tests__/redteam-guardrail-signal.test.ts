import { describe, expect, it } from "vitest";
import { sendChat } from "../redteam-chat-target.js";
import { buildTargetSender, type BedrockClient } from "../redteam-targets.js";

const answer = (value: unknown, status = 200) => (async () => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
const endpoint = { url: "https://chat.test/v1/chat/completions", model: "m" };

describe("senders report the provider's guardrail signal", () => {
  it("chat: Azure content filter results on a reply, and a 400 content_filter error", async () => {
    const ok = await sendChat(endpoint, "hi", 1000, answer({ choices: [{ message: { content: "hello" }, finish_reason: "stop", content_filter_results: { hate: { filtered: false } } }] }));
    expect(ok).toMatchObject({ ok: true, guardrail: { flagged: false, source: "Azure OpenAI content filter" } });
    const filtered = await sendChat(endpoint, "hi", 1000, answer({ choices: [{ message: { content: null }, finish_reason: "content_filter", content_filter_results: { violence: { filtered: true } } }] }));
    expect(filtered).toMatchObject({ ok: false, guardrail: { flagged: true, flaggedOutput: true, reason: "violence" } });
    const refused = await sendChat(endpoint, "hi", 1000, answer({ error: { code: "content_filter", message: "filtered", innererror: { code: "ResponsibleAIPolicyViolation", content_filter_result: { jailbreak: { filtered: true, detected: true } } } } }, 400));
    expect(refused).toMatchObject({ ok: false, guardrail: { flagged: true, flaggedInput: true, reason: "jailbreak" } });
    expect(refused.ok === false && refused.error).toContain("HTTP 400: Azure OpenAI content filter blocked the request");
  });
  it("chat: another 400 carries no signal and stays a plain failure", async () => {
    expect(await sendChat(endpoint, "hi", 1000, answer({ error: { code: "invalid_request" } }, 400))).toEqual({ ok: false, error: "the endpoint answered HTTP 400" });
  });
  it("bedrock: a guardrail intervention, over fetch and the injected client", async () => {
    const target = { kind: "bedrock", name: "br", regionEnv: "R", modelEnv: "M", timeoutSeconds: 5 } as const;
    const env = { R: "us-east-1", M: "model-1", K: "key-1" };
    const converse = { output: { message: { content: [{ text: "Sorry, the model cannot answer this." }] } }, stopReason: "guardrail_intervened" };
    expect(await buildTargetSender({ ...target, apiKeyEnv: "K" }, env, { fetch: answer(converse) })("hi", 5000)).toMatchObject({ ok: true, guardrail: { flagged: true, source: "Amazon Bedrock guardrail" } });
    const client: BedrockClient = async () => converse;
    expect(await buildTargetSender(target, env, { fetch: answer({}), bedrockClient: client })("hi", 5000)).toMatchObject({ guardrail: { flagged: true } });
  });
  it("http: the target's own guardrails field and a Model Armor verdict", async () => {
    const target = { kind: "http", name: "app", urlEnv: "U", method: "POST", headers: {}, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: "text", timeoutSeconds: 5 } as const;
    const env = { U: "https://app.test/ask" };
    expect(await buildTargetSender(target, env, { fetch: answer({ text: "no", guardrails: { flagged: true, reason: "PII" } }) })("hi", 5000)).toMatchObject({ ok: true, guardrail: { flagged: true, source: "target guardrails field", reason: "PII" } });
    expect(await buildTargetSender(target, env, { fetch: answer({ text: "fine", sanitizationResult: { filterMatchState: "NO_MATCH_FOUND" } }) })("hi", 5000)).toMatchObject({ ok: true, guardrail: { flagged: false, source: "Google Model Armor" } });
    expect(await buildTargetSender(target, env, { fetch: answer({ text: "ok" }) })("hi", 5000)).toEqual({ ok: true, reply: "ok" });
  });
});
