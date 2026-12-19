import { expect, test } from "vitest";
import { parseConfigText, runEvals } from "@0/engine";
import { sendChat } from "../redteam-chat-target.js";
import { gatewayMetadata, safeGateway } from "../redteam-evals-gateway.js";

const config = (fields: string) => parseConfigText(`
purpose: Test routing
targets: [{name: chat, kind: chat, endpointEnv: CHAT_URL, modelEnv: MODEL}]
judge: deterministic
evals:
  gatewayMetadata: [${fields}]
  prompts: [{id: prompt, template: hello}]
  cases: [{id: case, vars: {}, assert: [{type: equals, value: hello}]}]
`).evals!;

test("only selected metadata reaches evaluation cells, never raw headers or the requested alias", async () => {
  const evals = config("deployment, requestId, fallbacks, costUsd");
  const endpoint = { url: "https://fixture.invalid", model: "alias", apiKey: "secret-value" };
  const headers = { "x-request-id": "req-1", "x-response-cost-usd": "0.003", "x-fallback-count": "0", "set-cookie": "session=hidden" };
  const fetcher = async () => Response.json({ model: "actual", choices: [{ message: { content: "hello" } }] }, { headers });
  const send = () => sendChat(endpoint, "hello", 1000, fetcher, { gatewayMetadata: evals.gatewayMetadata });
  const { cells } = await runEvals({ evals, targets: [{ name: "chat", kind: "chat", send }] });
  expect(cells[0]).toMatchObject({ gateway: { deployment: "actual", requestId: "req-1", fallbacks: 0 }, costUsd: 0.003, costSource: "reported" });
  expect(JSON.stringify(cells)).not.toMatch(/hidden|alias|secret-value/);
  const plain = await sendChat(endpoint, "hello", 1000, fetcher);
  expect(plain).not.toHaveProperty("gateway");
  expect(plain).not.toHaveProperty("costUsd");
  expect(gatewayMetadata(["requestId"], new Headers(headers), { model: "actual" })).toEqual({ gateway: { requestId: "req-1" } });
  expect(gatewayMetadata(evals.gatewayMetadata, new Headers(), {})).toEqual({});
});

test("refuses arbitrary header names, duplicate options, credentials and oversized or invalid values", () => {
  expect(() => config("authorization")).toThrow(/gatewayMetadata/);
  expect(() => config("deployment, deployment")).toThrow(/gatewayMetadata/);
  const fields = config("deployment, requestId, fallbacks, costUsd").gatewayMetadata;
  const headers = new Headers({ "x-request-id": "req-opaque-key", "x-response-cost-usd": "1e999", "x-fallback-count": "2.4" });
  expect(gatewayMetadata(fields, headers, { model: "sk-test-secret-key" }, "opaque-key")).toEqual({});
  expect(safeGateway({ requestId: "a".repeat(129), deployment: "https://host/key", fallbacks: -1 })).toEqual({});
});

test("a repeated case across different deployments has no single observed deployment", async () => {
  const evals = config("deployment");
  let id = 0;
  const send = async () => ({ ok: true as const, reply: "hello", gateway: { deployment: String(++id) } });
  const { cells } = await runEvals({ evals, repeat: 2, targets: [{ name: "chat", kind: "chat", send }] });
  expect(cells[0]?.gateway).toBeUndefined();
  expect(cells[0]?.attempts?.map(a => a.gateway?.deployment)).toEqual(["1", "2"]);
});
