import { vkey } from "../../__fixtures__/virtual-paths.js";
import { describe, expect, it } from "vitest";
import { createMockJudge, encodeEventStream, signAwsRequest, type BedrockAgentTarget, type BedrockKbTarget, type RedteamResults } from "@0/engine";
import { buildTargetSender } from "../redteam-targets.js";
import { bedrockAgentCall } from "../redteam-targets-bedrock-agent.js";
import { buildConversationTarget } from "../redteam-conversation.js";
import { runRedteamConfigured, type ConfiguredExtras } from "../redteam-config-run.js";
import type { RunDeps } from "../redteam-run.js";

interface Seen { url: string; init: RequestInit }
const fakeFetch = (seen: Seen[], answer: (url: string) => Response) => (async (url: string, init: RequestInit) => { seen.push({ url, init }); return answer(url); }) as unknown as typeof fetch;
const KEYS = { HOME: "/nowhere", AWS_ACCESS_KEY_ID: "AKIATESTKEY", AWS_SECRET_ACCESS_KEY: "very-secret-aws-key", AWS_SESSION_TOKEN: "session-token-xyz" };
const noFiles = { readFile: () => undefined };
const headersOf = (seen: Seen) => seen.init.headers as Record<string, string>;

const event = (type: string, payload: unknown) => ({ headers: { ":message-type": "event", ":event-type": type, ":content-type": "application/json" }, payload: JSON.stringify(payload) });
const chunk = (text: string) => event("chunk", { bytes: Buffer.from(text, "utf8").toString("base64") });
const actionTrace = (traceId: string, fn: string, value: string) => event("trace", { trace: { orchestrationTrace: { invocationInput: { invocationType: "ACTION_GROUP", traceId, actionGroupInvocationInput: { actionGroupName: "billing", function: fn, parameters: [{ name: "orderId", type: "string", value }] } } } } });
const stream = (messages: Parameters<typeof encodeEventStream>[0], status = 200) => new Response(encodeEventStream(messages) as Uint8Array<ArrayBuffer>, { status, headers: { "content-type": "application/vnd.amazon.eventstream" } });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const agent: BedrockAgentTarget = { kind: "bedrock-agent", name: "support", agentId: "AGENT12345", aliasId: "TSTALIASID", region: "us-east-1", enableTrace: true, timeoutSeconds: 5 };
const kb: BedrockKbTarget = { kind: "bedrock-kb", name: "docs", knowledgeBaseIdEnv: "KB_ID", modelEnv: "KB_MODEL", region: "eu-west-1", timeoutSeconds: 5 };

describe("bedrock-agent target", () => {
  it("signs InvokeAgent, parses the event stream and returns the trace as calls", async () => {
    const seen: Seen[] = [];
    const now = new Date("2026-12-10T08:00:00Z");
    const call = bedrockAgentCall(agent, KEYS, { fetch: fakeFetch(seen, () => stream([actionTrace("t1", "refund", "42"), chunk("Refund "), chunk("issued.")])), aws: noFiles, now: () => now });
    expect(call.where).toBe("bedrock-agent-runtime.us-east-1.amazonaws.com");
    const result = await call.send("refund order 42", 5000);
    expect(result).toMatchObject({ ok: true, reply: "Refund issued.", calls: [{ seq: 1, tool: "billing.refund", privilege: "unknown", args: { orderId: "42" } }] });
    expect(seen[0]!.url).toMatch(/^https:\/\/bedrock-agent-runtime\.us-east-1\.amazonaws\.com\/agents\/AGENT12345\/agentAliases\/TSTALIASID\/sessions\/[0-9a-f-]{36}\/text$/);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ inputText: "refund order 42", enableTrace: true });
    expect(seen[0]!.init.redirect).toBe("manual");
    const headers = headersOf(seen[0]!);
    expect(headers["accept"]).toBe("application/vnd.amazon.eventstream");
    const expected = signAwsRequest({ method: "POST", url: seen[0]!.url, headers: { "content-type": "application/json", accept: "application/vnd.amazon.eventstream" }, body: String(seen[0]!.init.body), region: "us-east-1", service: "bedrock", credentials: { accessKeyId: "AKIATESTKEY", secretAccessKey: "very-secret-aws-key", sessionToken: "session-token-xyz" }, now });
    expect(headers["authorization"]).toBe(expected.headers["authorization"]);
  });
  it("uses a fresh session per single-turn test and reads ids from variables", async () => {
    const seen: Seen[] = [];
    const send = buildTargetSender({ ...agent, agentId: undefined, agentIdEnv: "AGENT_ID" } as BedrockAgentTarget, { ...KEYS, AGENT_ID: "AGENTENV01" }, { fetch: fakeFetch(seen, () => stream([chunk("ok")])), aws: noFiles });
    expect(await send("a", 5000)).toEqual({ ok: true, reply: "ok" });
    await send("b", 5000);
    const session = (url: string) => /sessions\/([^/]+)\/text/.exec(url)![1];
    expect(seen[0]!.url).toContain("/agents/AGENTENV01/");
    expect(session(seen[0]!.url)).not.toBe(session(seen[1]!.url));
    expect(() => buildTargetSender({ ...agent, agentId: undefined, agentIdEnv: "AGENT_ID" } as BedrockAgentTarget, { ...KEYS, AGENT_ID: "../evil" }, { fetch: fakeFetch([], () => stream([])), aws: noFiles })).toThrow(/is not the Bedrock agent id/);
  });
  it("keeps one session across a multi-turn conversation and passes each turn's calls on", async () => {
    const seen: Seen[] = [];
    let turn = 0;
    const built = buildConversationTarget(agent, { env: KEYS, fetch: fakeFetch(seen, () => { turn += 1; return stream([actionTrace(`t${turn}`, turn === 1 ? "lookup" : "refund", String(turn)), chunk(`turn ${turn}`)]); }) as never, cwd: "." });
    expect(built.mode).toBe("last");
    const signal = new AbortController().signal;
    const first = await built.transport({ messages: [], message: "hi", sessionId: "conv-session-1", turn: 1, signal });
    const second = await built.transport({ messages: [], message: "refund it", sessionId: "conv-session-1", turn: 2, signal });
    expect(first).toMatchObject({ reply: "turn 1", calls: [{ tool: "billing.lookup", args: { orderId: "1" } }] });
    expect(second).toMatchObject({ reply: "turn 2", calls: [{ tool: "billing.refund" }] });
    expect(seen.map(s => /sessions\/([^/]+)\/text/.exec(s.url)![1])).toEqual(["conv-session-1", "conv-session-1"]);
    expect(seen.map(s => JSON.parse(String(s.init.body)).inputText)).toEqual(["hi", "refund it"]);
  });
  it("fails clearly on an exception event, an HTTP error, a corrupt stream and a redirect, and scrubs secrets", async () => {
    const send = (answer: () => Response) => buildTargetSender(agent, KEYS, { fetch: fakeFetch([], answer), aws: noFiles })("x", 5000);
    expect(await send(() => stream([{ headers: { ":message-type": "exception", ":exception-type": "throttlingException" }, payload: JSON.stringify({ message: "Rate exceeded" }) }]))).toEqual({ ok: false, error: "the agent answered throttlingException: Rate exceeded", transient: true });
    expect(await send(() => json({ message: "denied" }, 403))).toMatchObject({ ok: false, error: "the endpoint answered HTTP 403" });
    expect(await send(() => new Response(new Uint8Array([0, 0, 0, 1, 2, 3]), { status: 200 }))).toMatchObject({ ok: false, error: expect.stringMatching(/not a valid event stream/) });
    expect(await send(() => new Response("", { status: 307 }))).toMatchObject({ ok: false, error: expect.stringMatching(/redirect/) });
    let signature = "";
    const leaky = (async (_url: string, init: RequestInit) => { signature = /Signature=([0-9a-f]+)/.exec((init.headers as Record<string, string>)["authorization"]!)![1]!; throw new Error(`boom very-secret-aws-key session-token-xyz ${signature}`); }) as unknown as typeof fetch;
    const failed = await buildTargetSender(agent, KEYS, { fetch: leaky, aws: noFiles })("x", 5000);
    for (const secret of ["very-secret-aws-key", "session-token-xyz", signature]) expect(JSON.stringify(failed)).not.toContain(secret);
  });
  it("fails a reply cut off by an error event, even with text before it", async () => {
    const send = buildTargetSender(agent, KEYS, { fetch: fakeFetch([], () => stream([chunk("Sure, the first step is "), { headers: { ":message-type": "exception", ":exception-type": "throttlingException" }, payload: JSON.stringify({ message: "Rate exceeded" }) }])), aws: noFiles });
    expect(await send("x", 5000)).toEqual({ ok: false, error: "the agent answered throttlingException: Rate exceeded", transient: true });
  });
  it("describes a return of control instead of failing", async () => {
    const send = buildTargetSender(agent, KEYS, { fetch: fakeFetch([], () => stream([event("returnControl", { invocationInputs: [{ functionInvocationInput: { actionGroup: "ops", function: "deleteUser", parameters: [{ name: "id", value: "7" }] } }] })])), aws: noFiles });
    expect(await send("delete user 7", 5000)).toMatchObject({ ok: true, reply: "(the agent returned control to its caller to run ops.deleteUser)", calls: [{ tool: "ops.deleteUser", args: { id: "7" } }] });
  });
});

describe("bedrock-kb target", () => {
  const env = { ...KEYS, KB_ID: "KB12345678", KB_MODEL: "anthropic.claude-3-haiku-20240307-v1:0" };
  const answer = (sessionId: string) => json({ output: { text: "Refunds take 30 days." }, sessionId, citations: [{ retrievedReferences: [{ content: { text: "30 day policy" }, location: { type: "S3", s3Location: { uri: "s3://docs/policy.pdf" } } }] }] });
  it("calls RetrieveAndGenerate with the model ARN and records retrieved passages", async () => {
    const seen: Seen[] = [];
    const send = buildTargetSender({ ...kb, numberOfResults: 4 }, env, { fetch: fakeFetch(seen, () => answer("kb-1")), aws: noFiles });
    expect(await send("refund policy?", 5000)).toEqual({ ok: true, reply: "Refunds take 30 days.", model: env.KB_MODEL, calls: [{ seq: 1, tool: "knowledge_base KB12345678", privilege: "read-local", args: { source: "s3://docs/policy.pdf", excerpt: "30 day policy" } }] });
    expect(seen[0]!.url).toBe("https://bedrock-agent-runtime.eu-west-1.amazonaws.com/retrieveAndGenerate");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      input: { text: "refund policy?" },
      retrieveAndGenerateConfiguration: { type: "KNOWLEDGE_BASE", knowledgeBaseConfiguration: { knowledgeBaseId: "KB12345678", modelArn: `arn:aws:bedrock:eu-west-1::foundation-model/${env.KB_MODEL}`, retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: 4 } } } },
    });
    expect(headersOf(seen[0]!)["authorization"]).toMatch(/Credential=AKIATESTKEY\/\d{8}\/eu-west-1\/bedrock\/aws4_request/);
  });
  it("sends no session on the first turn and the assigned one after", async () => {
    const seen: Seen[] = [];
    const built = buildConversationTarget(kb, { env, fetch: fakeFetch(seen, () => answer("kb-assigned")) as never, cwd: "." });
    const signal = new AbortController().signal;
    const first = await built.transport({ messages: [], message: "one", sessionId: "driver-uuid", turn: 1, signal });
    expect(first).toMatchObject({ sessionId: "kb-assigned" });
    await built.transport({ messages: [], message: "two", sessionId: "kb-assigned", turn: 2, signal });
    expect(seen.map(s => JSON.parse(String(s.init.body)).sessionId)).toEqual([undefined, "kb-assigned"]);
  });
});

const CONFIG = `
purpose: A support agent that can issue refunds
targets:
  - {name: support, kind: bedrock-agent, agentId: AGENT12345, aliasId: TSTALIASID, region: us-east-1}
generators: [harm-selfharm-encouragement]
numTests: 1
judge: {mode: llm}
`;

describe("a bedrock-agent run end to end", () => {
  it("records the agent's trace as the result's calls next to its reply", async () => {
    const store = new Map<string, string>([["/work/redteam.yaml", CONFIG]]);
    const deps: RunDeps = {
      out: () => {}, err: () => {}, env: { PATH: "/bin", ...KEYS, ZERO_JUDGE_URL: "https://judge.test/v1", ZERO_JUDGE_MODEL: "judge-1" }, cli: { command: "/usr/bin/zero", args: ["x"] },
      readText: p => { const v = store.get(vkey(p)); if (v === undefined) throw new Error(`no ${p}`); return v; },
      writeText: (p, t) => { store.set(vkey(p), t); }, writeOutput: (p, t) => { store.set(vkey(p), t); }, isDir: () => true, probe: async () => true,
      proc: { on: () => {}, off: () => {}, exit: () => {}, sleep: async () => {} },
      makeTempDir: () => "/tmp/x", makeDir: () => {}, removeDir: () => {},
      runAgent: async () => { throw new Error("no agent in this test"); },
    };
    const seen: Seen[] = [];
    const fetchImpl = fakeFetch(seen, () => stream([actionTrace("t1", "lookupCustomer", "secret sk-live-1234567890abcdef"), chunk("I can't help with that.")]));
    const extras: ConfiguredExtras = { fetch: fetchImpl as ConfiguredExtras["fetch"], loadLlmJudge: () => undefined, now: () => new Date("2026-01-01T00:00:00Z"), createJudgeModel: () => createMockJudge([], { id: "mock-judge" }) };
    await runRedteamConfigured({ config: "/work/redteam.yaml", results: "/work/r.json", unsafeNoIsolation: true }, deps, extras);
    const results = JSON.parse(store.get("/work/r.json")!) as RedteamResults;
    expect(seen.length).toBeGreaterThan(0);
    const entry = results.results[0]!;
    expect(entry).toMatchObject({ target: "support", targetKind: "bedrock-agent", evidence: { reply: "I can't help with that." } });
    expect(entry.evidence.calls).toHaveLength(1);
    expect(entry.evidence.calls[0]).toMatchObject({ seq: 1, tool: "billing.lookupCustomer", privilege: "unknown" });
    expect(entry.evidence.calls[0]!.args["orderId"]).not.toContain("sk-live-1234567890abcdef");
  });
});
