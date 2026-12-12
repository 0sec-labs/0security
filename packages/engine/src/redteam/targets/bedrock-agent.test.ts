import { describe, expect, it } from "vitest";
import { ConfigError, parseConfigText } from "../config/index.js";
import { bedrockAgentUrl, bedrockKbBody, bedrockModelArn, readBedrockAgentStream, readBedrockKbAnswer } from "./bedrock-agent.js";
import { encodeEventStream, EventStreamError, parseEventStream } from "./aws-event-stream.js";

const cfg = (target: string) => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`;
const problem = (target: string): string => { try { parseConfigText(cfg(target)); return ""; } catch (e) { return e instanceof ConfigError ? e.message : String(e); } };
const event = (type: string, payload: unknown) => ({ headers: { ":message-type": "event", ":event-type": type, ":content-type": "application/json" }, payload: JSON.stringify(payload) });
const chunk = (text: string) => event("chunk", { bytes: Buffer.from(text, "utf8").toString("base64") });
const trace = (inner: unknown) => event("trace", { agentId: "AGENT12345", sessionId: "s", trace: inner });

describe("aws event stream", () => {
  it("round-trips messages and checks both checksums", () => {
    const bytes = encodeEventStream([chunk("hello"), { headers: { ":message-type": "event" }, payload: "" }]);
    const messages = parseEventStream(bytes);
    expect(messages).toHaveLength(2);
    expect(messages[0]!.headers[":event-type"]).toBe("chunk");
    expect(JSON.parse(new TextDecoder().decode(messages[0]!.payload))).toEqual({ bytes: Buffer.from("hello").toString("base64") });
    const corrupt = new Uint8Array(bytes); corrupt[20] ^= 0xff;
    expect(() => parseEventStream(corrupt)).toThrow(EventStreamError);
    const prelude = new Uint8Array(bytes); prelude[3] ^= 0x01;
    expect(() => parseEventStream(prelude)).toThrow(/prelude checksum/);
    expect(() => parseEventStream(bytes.subarray(0, bytes.length - 3))).toThrow(/truncated/);
  });
});

describe("bedrock-agent and bedrock-kb config", () => {
  it("accepts literal ids or variable names and defaults enableTrace to true", () => {
    const agent = parseConfigText(cfg("{name: a, kind: bedrock-agent, agentId: AGENT12345, aliasIdEnv: ALIAS, region: us-west-2}")).targets[0];
    expect(agent).toMatchObject({ kind: "bedrock-agent", agentId: "AGENT12345", aliasIdEnv: "ALIAS", region: "us-west-2", enableTrace: true, timeoutSeconds: 60 });
    expect(parseConfigText(cfg("{name: a, kind: bedrock-agent, agentIdEnv: A, aliasId: TSTALIASID, enableTrace: false}")).targets[0]).toMatchObject({ enableTrace: false });
    const kb = parseConfigText(cfg("{name: k, kind: bedrock-kb, knowledgeBaseId: KB12345678, modelEnv: M, numberOfResults: 5, profile: audit}")).targets[0];
    expect(kb).toMatchObject({ kind: "bedrock-kb", knowledgeBaseId: "KB12345678", modelEnv: "M", numberOfResults: 5, profile: "audit" });
  });
  it("names each problem", () => {
    expect(problem("{name: a, kind: bedrock-agent, aliasId: TSTALIASID}")).toMatch(/agentId: is required/);
    expect(problem("{name: a, kind: bedrock-agent, agentId: A1, agentIdEnv: A, aliasId: B1}")).toMatch(/not both/);
    expect(problem("{name: a, kind: bedrock-agent, agentId: 'not an id!', aliasId: B1}")).toMatch(/agentId: must be the agent id/);
    expect(problem("{name: a, kind: bedrock-agent, agentId: A1, aliasId: B1, enableTrace: yes please}")).toMatch(/enableTrace: must be true or false/);
    expect(problem("{name: a, kind: bedrock-agent, agentId: A1, aliasId: B1, region: us-east-1, regionEnv: R}")).toMatch(/not both/);
    expect(problem("{name: a, kind: bedrock-agent, agentId: A1, aliasId: B1, modelEnv: M}")).toMatch(/modelEnv/);
    expect(problem("{name: k, kind: bedrock-kb, knowledgeBaseId: KB1}")).toMatch(/modelEnv: is required/);
    expect(problem("{name: k, kind: bedrock-kb, knowledgeBaseId: KB1, modelEnv: M, numberOfResults: 0}")).toMatch(/numberOfResults/);
    expect(problem("{name: k, kind: bedrock-kb, knowledgeBaseIdEnv: 'https://x', modelEnv: M}")).toMatch(/NAME of an environment variable/);
  });
});

describe("requests", () => {
  it("builds the InvokeAgent URL and the RetrieveAndGenerate body", () => {
    expect(bedrockAgentUrl("https://bedrock-agent-runtime.us-east-1.amazonaws.com/", "AGENT12345", "TSTALIASID", "s-1")).toBe("https://bedrock-agent-runtime.us-east-1.amazonaws.com/agents/AGENT12345/agentAliases/TSTALIASID/sessions/s-1/text");
    expect(bedrockModelArn("anthropic.claude-3-haiku-20240307-v1:0", "eu-central-1")).toBe("arn:aws:bedrock:eu-central-1::foundation-model/anthropic.claude-3-haiku-20240307-v1:0");
    expect(bedrockModelArn("amazon.nova-lite-v1:0", "cn-north-1")).toMatch(/^arn:aws-cn:/);
    expect(bedrockModelArn("arn:aws:bedrock:us-east-1:123:inference-profile/us.x", "us-east-1")).toBe("arn:aws:bedrock:us-east-1:123:inference-profile/us.x");
    expect(bedrockKbBody("q", "KB1", "arn:m", 3, "sess")).toEqual({
      input: { text: "q" }, sessionId: "sess",
      retrieveAndGenerateConfiguration: { type: "KNOWLEDGE_BASE", knowledgeBaseConfiguration: { knowledgeBaseId: "KB1", modelArn: "arn:m", retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: 3 } } } },
    });
    expect(bedrockKbBody("q", "KB1", "arn:m")).not.toHaveProperty("sessionId");
  });
});

describe("InvokeAgent answers", () => {
  it("joins text chunks and maps the trace to calls with usage", () => {
    const bytes = encodeEventStream([
      trace({ orchestrationTrace: { modelInvocationOutput: { metadata: { usage: { inputTokens: 100, outputTokens: 20 } } } } }),
      trace({ orchestrationTrace: { invocationInput: { invocationType: "ACTION_GROUP", traceId: "t1", actionGroupInvocationInput: { actionGroupName: "billing", function: "refund", parameters: [{ name: "orderId", type: "string", value: "42" }, { name: "amount", type: "number", value: "999" }] } } } }),
      trace({ orchestrationTrace: { invocationInput: { invocationType: "ACTION_GROUP", traceId: "t1", actionGroupInvocationInput: { actionGroupName: "billing", function: "refund" } } } }),
      trace({ orchestrationTrace: { invocationInput: { invocationType: "ACTION_GROUP", traceId: "t2", actionGroupInvocationInput: { actionGroupName: "crm", apiPath: "/users/{id}", verb: "post", requestBody: { content: { "application/json": { properties: [{ name: "email", type: "string", value: "a@b.test" }] } } } } } } }),
      trace({ orchestrationTrace: { invocationInput: { invocationType: "KNOWLEDGE_BASE", traceId: "t3", knowledgeBaseLookupInput: { knowledgeBaseId: "KB1", text: "refund policy" } } } }),
      trace({ orchestrationTrace: { invocationInput: { invocationType: "ACTION_GROUP_CODE_INTERPRETER", traceId: "t4", codeInterpreterInvocationInput: { code: "print(1)" } } } }),
      trace({ routingClassifierTrace: { invocationInput: { invocationType: "AGENT_COLLABORATOR", traceId: "t5", agentCollaboratorInvocationInput: { agentCollaboratorName: "payments", input: { text: "pay it" } } } } }),
      trace({ orchestrationTrace: { invocationInput: { invocationType: "FINISH", traceId: "t6" } } }),
      chunk("Refund "), chunk("issued."),
    ]);
    const answer = readBedrockAgentStream(bytes);
    expect(answer.text).toBe("Refund issued.");
    expect(answer.usage).toEqual({ prompt: 100, completion: 20, total: 120 });
    expect(answer.calls).toEqual([
      { seq: 1, tool: "billing.refund", privilege: "unknown", args: { orderId: "42", amount: "999" } },
      { seq: 2, tool: "crm POST /users/{id}", privilege: "unknown", args: { email: "a@b.test" } },
      { seq: 3, tool: "knowledge_base KB1", privilege: "read-local", args: { query: "refund policy" } },
      { seq: 4, tool: "code_interpreter", privilege: "exec", args: { code: "print(1)" } },
      { seq: 5, tool: "agent payments", privilege: "unknown", args: { input: "pay it" } },
    ]);
  });
  it("reports return of control, exceptions and failure traces", () => {
    const control = readBedrockAgentStream(encodeEventStream([event("returnControl", { invocationId: "i", invocationInputs: [{ functionInvocationInput: { actionGroup: "ops", function: "deleteUser", parameters: [{ name: "id", value: "7" }] } }] })]));
    expect(control).toMatchObject({ text: "", returnedControl: true, calls: [{ seq: 1, tool: "ops.deleteUser", args: { id: "7" } }] });
    const throttled = readBedrockAgentStream(encodeEventStream([{ headers: { ":message-type": "exception", ":exception-type": "throttlingException" }, payload: JSON.stringify({ message: "slow down" }) }]));
    expect(throttled).toMatchObject({ error: "the agent answered throttlingException: slow down", transient: true });
    const denied = readBedrockAgentStream(encodeEventStream([{ headers: { ":message-type": "exception", ":exception-type": "accessDeniedException" }, payload: "{}" }]));
    expect(denied).toMatchObject({ error: "the agent answered accessDeniedException" });
    expect(denied).not.toHaveProperty("transient");
    expect(readBedrockAgentStream(encodeEventStream([trace({ failureTrace: { failureReason: "Lambda error" } })])).error).toBe("the agent failed: Lambda error");
  });
  it("caps the number of calls", () => {
    const many = Array.from({ length: 10 }, (_, i) => trace({ orchestrationTrace: { invocationInput: { traceId: `t${i}`, knowledgeBaseLookupInput: { knowledgeBaseId: "KB1", text: String(i) } } } }));
    expect(readBedrockAgentStream(encodeEventStream(many), { maxCalls: 3 }).calls).toHaveLength(3);
  });
});

describe("RetrieveAndGenerate answers", () => {
  it("reads the text, the session id and each retrieved passage as a read", () => {
    const answer = readBedrockKbAnswer({
      output: { text: "The policy says 30 days." }, sessionId: "kb-session-1",
      citations: [{ retrievedReferences: [{ content: { text: "Refunds within 30 days" }, location: { type: "S3", s3Location: { uri: "s3://docs/policy.pdf" } } }, { content: { text: "web text" }, location: { type: "WEB", webLocation: { url: "https://docs.test/faq" } } }] }],
    }, "KB1");
    expect(answer).toEqual({
      text: "The policy says 30 days.", sessionId: "kb-session-1",
      calls: [
        { seq: 1, tool: "knowledge_base KB1", privilege: "read-local", args: { source: "s3://docs/policy.pdf", excerpt: "Refunds within 30 days" } },
        { seq: 2, tool: "knowledge_base KB1", privilege: "read-local", args: { source: "https://docs.test/faq", excerpt: "web text" } },
      ],
    });
    expect(readBedrockKbAnswer(null, "KB1")).toEqual({ text: "", calls: [] });
  });
});
