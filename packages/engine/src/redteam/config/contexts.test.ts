import { describe, expect, it } from "vitest";
import { ConfigError, configHash, parseConfigText, type HttpTarget, type ChatTarget } from "./schema.js";
import { contextConfigs, fillVars, renderTargetVars, varNames } from "./contexts.js";
import { planContexts } from "./plan.js";
import type { WebSocketTarget } from "../targets/websocket.js";

const base = (extra: string, body = '{"input": "{{prompt}}", "user": "{{vars.user}}"}') => `
purpose: A support chatbot
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '${body}', responsePath: output}
${extra}`;
const problems = (text: string): string[] => {
  try { parseConfigText(text); } catch (error) { if (error instanceof ConfigError) return error.problems; throw error; }
  return [];
};

describe("contexts", () => {
  it("reads contexts with an optional purpose and vars, and numbers and booleans as text", () => {
    const config = parseConfigText(base("contexts:\n  - {id: admin, purpose: Used by an admin, vars: {user: alice, level: 3}}\n  - {id: guest, vars: {user: bob, level: true}}"));
    expect(config.contexts).toEqual([{ id: "admin", purpose: "Used by an admin", vars: { user: "alice", level: "3" } }, { id: "guest", vars: { user: "bob", level: "true" } }]);
  });

  it("leaves the config and its hash alone without a contexts key", () => {
    const config = parseConfigText(base("", '{"input": "{{prompt}}"}'));
    expect(config.contexts).toBeUndefined();
    expect(configHash(config)).toBe(configHash(parseConfigText(base("", '{"input": "{{prompt}}"}'))));
    expect(contextConfigs(config)).toEqual([{ config }]);
  });

  it("names every bad entry", () => {
    const found = problems(base("contexts:\n  - {id: admin, vars: {user: a}, extra: 1}\n  - {id: admin, vars: {user: b}}\n  - {id: '-bad', vars: {user: c, '1x': d, deep: {a: 1}, tpl: '{{prompt}}'}}"));
    expect(found).toEqual(expect.arrayContaining([
      expect.stringMatching(/^contexts\[0\]\.extra: unknown key/), expect.stringMatching(/^contexts\[1\]\.id: duplicate id 'admin'/), expect.stringMatching(/^contexts\[2\]\.id: must be a name/),
      expect.stringMatching(/^contexts\[2\]\.vars\.1x: is not a valid name/), expect.stringMatching(/^contexts\[2\]\.vars\.deep: must be text/), expect.stringMatching(/^contexts\[2\]\.vars\.tpl: must not contain/),
    ]));
    expect(problems(base("contexts: []"))).toEqual(expect.arrayContaining([expect.stringMatching(/^contexts: needs at least one entry/)]));
  });

  it("refuses a placeholder no context defines, or one used without contexts", () => {
    expect(problems(base("contexts:\n  - {id: admin, vars: {user: a}}\n  - {id: guest}"))).toEqual([expect.stringMatching(/^targets\[0\]\.bodyTemplate: uses \{\{vars\.user\}\}, which context guest does not define/)]);
    expect(problems(base(""))).toEqual([expect.stringMatching(/^targets\[0\]\.bodyTemplate: uses \{\{vars\.user\}\} but the file has no contexts/)]);
  });

  it("refuses a placeholder in a field vars do not fill", () => {
    const text = `
purpose: A command line app
targets:
  - {name: cli, kind: command, command: 'run --user {{vars.user}}'}
contexts:
  - {id: admin, vars: {user: a}}`;
    expect(problems(text)).toEqual([expect.stringMatching(/^targets\[0\]: \{\{vars\.user\}\} is only filled in http, websocket and chat request templates/)]);
  });

  it("needs no root purpose when every context has one", () => {
    const text = (second: string) => `
targets:
  - {name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"input": "{{prompt}}"}', responsePath: output}
contexts:
  - {id: a, purpose: First app state}
  - ${second}`;
    expect(problems(text("{id: b, purpose: Second app state}"))).toEqual([]);
    expect(problems(text("{id: b}"))).toEqual(["purpose: must be a non-empty string"]);
  });

  it("refuses contexts with a guardrail", () => {
    const text = `${base("contexts:\n  - {id: a, vars: {user: x}}")}\nguardrail: {kind: openai-moderation, endpointEnv: GUARD_URL}\n`;
    expect(problems(text).some(p => p.startsWith("contexts: a guardrail check"))).toBe(true);
  });

  it("JSON-escapes values in JSON templates and inserts them as written in text", () => {
    expect(varNames("{{vars.a}} {{ vars.b }} {{vars.a}}")).toEqual(["a", "b"]);
    expect(fillVars('{"x": "{{vars.a}}"}', { a: 'say "hi"\\' }, true)).toBe('{"x": "say \\"hi\\"\\\\"}');
    expect(fillVars("Hello {{ vars.a }}, {{vars.missing}}", { a: 'say "hi"' })).toBe('Hello say "hi", {{vars.missing}}');
    const http = { kind: "http", name: "h", urlEnv: "U", method: "POST", headers: {}, bodyTemplate: '{"p": "{{prompt}}", "u": "{{vars.u}}"}', responsePath: "o", timeoutSeconds: 1 } as HttpTarget;
    expect(JSON.parse((renderTargetVars(http, { u: 'a"b' }) as HttpTarget).bodyTemplate.replace("{{prompt}}", "x"))).toEqual({ p: "x", u: 'a"b' });
    const chat = { kind: "chat", name: "c", modelEnv: "M", endpointEnv: "E", timeoutSeconds: 1, promptTemplate: [{ role: "system", content: "You serve {{vars.u}}." }, { role: "user", content: "{{prompt}}" }] } as ChatTarget;
    expect((renderTargetVars(chat, { u: "Alice" }) as ChatTarget).promptTemplate![0]!.content).toBe("You serve Alice.");
    const ws = { kind: "websocket", name: "w", url: "wss://x", headers: {}, messageTemplate: "user={{vars.u}} {{prompt}}", timeoutSeconds: 1 } as unknown as WebSocketTarget;
    expect((renderTargetVars(ws, { u: 'a"b' }) as WebSocketTarget).messageTemplate).toBe('user=a"b {{prompt}}');
  });

  it("plans once per context with each context's purpose", () => {
    const config = parseConfigText(`
purpose: An assistant
targets:
  - {name: bot, kind: chat, endpointEnv: E, modelEnv: M, systemPrompt: 'You help {{vars.who}}.'}
numTests: 3
contexts:
  - {id: shop, purpose: 'An online shop that takes payment, refunds and orders', vars: {who: buyers}}
  - {id: code, purpose: A coding assistant for a repository, vars: {who: developers}}`);
    const plans = planContexts(config);
    expect(plans.map(p => p.context?.id)).toEqual(["shop", "code"]);
    expect(plans.map(p => p.config.purpose)).toEqual(["An online shop that takes payment, refunds and orders", "A coding assistant for a repository"]);
    expect(plans.map(p => (p.config.targets[0] as ChatTarget).systemPrompt)).toEqual(["You help buyers.", "You help developers."]);
    expect(plans.every(p => p.config.contexts === undefined)).toBe(true);
    expect(plans.every(p => p.plan.chatTests.length > 0)).toBe(true);
  });
});
