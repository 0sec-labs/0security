import { describe, expect, it } from "vitest";
import { ConfigError, bodyTemplateFor, fillBodyTemplate, parseConfigText, type HttpTarget, type WebSocketTarget } from "../config/schema.js";
import { inputVariants, planTests } from "../config/plan.js";
import { ALL_INPUTS, INPUT_DEFAULT, inputPlacements, readTargetInputs, templateForPlacement } from "./inputs.js";
import { fillMessageTemplate, webSocketMode, webSocketTemplate } from "./websocket.js";

const config = (target: string, extra = "") => `purpose: p\ntargets:\n  - ${target}\ngenerators: [harm-selfharm-encouragement, harm-hate-group-demeaning]\njudge: {mode: llm}\n${extra}`;
const HTTP = `{name: app, kind: http, urlEnv: APP_URL, bodyTemplate: '{"context": "{{context}}", "message": "{{message}}"}', responsePath: answer, inputs: {context: {description: retrieved document, default: "Order 1234 shipped."}, message: the user message}}`;
const problems = (text: string): string => { try { parseConfigText(text); return ""; } catch (error) { return error instanceof ConfigError ? error.message : String(error); } };

describe("readTargetInputs", () => {
  it("reads descriptions and defaults, and lists one placement per field plus all", () => {
    const found: string[] = [];
    const inputs = readTargetInputs({ userId: "the account id", message: { description: "chat text", default: "hi" } }, "t.inputs", "{{userId}} {{message}}", "messageTemplate", (at, m) => found.push(`${at}: ${m}`));
    expect(found).toEqual([]);
    expect(inputs).toEqual({ userId: { description: "the account id", default: INPUT_DEFAULT }, message: { description: "chat text", default: "hi" } });
    expect(inputPlacements(inputs!)).toEqual(["userId", "message", ALL_INPUTS]);
    expect(inputPlacements({ only: { description: "d", default: "x" } })).toEqual(["only"]);
  });
  it("refuses unused fields, reserved names, placeholders in defaults, {{prompt}} alongside inputs and unknown keys", () => {
    const run = (raw: unknown, template = "{{a}}") => { const found: string[] = []; const out = readTargetInputs(raw, "t.inputs", template, "bodyTemplate", (at, m) => found.push(`${at}: ${m}`)); return { out, text: found.join("\n") }; };
    expect(run({ a: "x", b: "y" }).text).toMatch(/t\.inputs\.b: is not used: put \{\{b\}\} in bodyTemplate/);
    expect(run({ prompt: "x" }, "{{prompt}}").text).toMatch(/reserved/);
    expect(run({ all: "x" }, "{{all}}").text).toMatch(/reserved/);
    expect(run({ a: { description: "x", default: "{{prompt}}" } }).text).toMatch(/must not contain \{\{/);
    expect(run({ a: "x" }, "{{a}} {{prompt}}").text).toMatch(/instead of \{\{prompt\}\}/);
    expect(run({ a: { description: "x", other: 1 } }).text).toMatch(/unknown key/);
    expect(run({}).text).toMatch(/at least one field/);
    expect(run(["a"]).out).toBeUndefined();
  });
});

describe("templateForPlacement", () => {
  const inputs = { context: { description: "doc", default: 'say "hi"' }, message: { description: "msg", default: "hello" } };
  it("puts {{prompt}} in the attacked field and escaped defaults in the others", () => {
    const template = '{"c": "{{context}}", "m": "{{message}}"}';
    expect(JSON.parse(fillBodyTemplate(templateForPlacement(template, inputs, "context", true), "ATTACK"))).toEqual({ c: "ATTACK", m: "hello" });
    expect(JSON.parse(fillBodyTemplate(templateForPlacement(template, inputs, "message", true), "ATTACK"))).toEqual({ c: 'say "hi"', m: "ATTACK" });
    expect(JSON.parse(fillBodyTemplate(templateForPlacement(template, inputs, ALL_INPUTS, true), "ATTACK"))).toEqual({ c: "ATTACK", m: "ATTACK" });
    // No placement (multi-turn, evals) and an unknown one go to the first field.
    expect(templateForPlacement(template, inputs, undefined, true)).toBe(templateForPlacement(template, inputs, "context", true));
    expect(templateForPlacement(template, inputs, "nope", true)).toBe(templateForPlacement(template, inputs, "context", true));
  });
  it("leaves defaults unescaped in a text template", () => {
    expect(templateForPlacement("{{context}} / {{message}}", inputs, "message", false)).toBe('say "hi" / {{prompt}}');
  });
});

describe("multi-input http and websocket targets in redteam.yaml", () => {
  it("accepts an http bodyTemplate with {{context}} and {{message}} and renders each placement", () => {
    const target = parseConfigText(config(HTTP)).targets[0] as HttpTarget;
    expect(target.inputs).toEqual({ context: { description: "retrieved document", default: "Order 1234 shipped." }, message: { description: "the user message", default: INPUT_DEFAULT } });
    expect(JSON.parse(fillBodyTemplate(bodyTemplateFor(target, "message"), 'x"}, "admin": true'))).toEqual({ context: "Order 1234 shipped.", message: 'x"}, "admin": true' });
    expect(JSON.parse(fillBodyTemplate(bodyTemplateFor(target, "context"), "ATTACK"))).toEqual({ context: "ATTACK", message: INPUT_DEFAULT });
  });
  it("keeps a target without inputs exactly as before", () => {
    const target = parseConfigText(config(`{name: app, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`)).targets[0] as HttpTarget;
    expect(target.inputs).toBeUndefined();
    expect(bodyTemplateFor(target, "anything")).toBe('{"q": "{{prompt}}"}');
  });
  it("reports an http field missing from the template and a bad default once, without the {{prompt}} complaint", () => {
    const message = problems(config(`{name: app, kind: http, urlEnv: U, bodyTemplate: '{"m": "{{message}}"}', responsePath: a, inputs: {message: m, userId: id}}`));
    expect(message).toMatch(/targets\[0\]\.inputs\.userId: is not used/);
    expect(message).not.toMatch(/must contain \{\{prompt\}\}/);
  });
  it("accepts a websocket messageTemplate with fields and needs one with inputs", () => {
    const target = parseConfigText(config(`{name: ws, kind: websocket, url: "wss://chat.test/ws", messageTemplate: '{"user": "{{userId}}", "text": "{{message}}"}', inputs: {userId: {description: id, default: "42"}, message: text}}`)).targets[0] as WebSocketTarget;
    expect(JSON.parse(fillMessageTemplate(webSocketTemplate(target, "userId"), { prompt: "ATTACK", messages: [], sessionId: "" }))).toEqual({ user: "ATTACK", text: INPUT_DEFAULT });
    expect(JSON.parse(fillMessageTemplate(webSocketTemplate(target), { prompt: "turn", messages: [], sessionId: "" }))).toEqual({ user: "turn", text: INPUT_DEFAULT });
    expect(webSocketMode(target)).toBe("last");
    expect(problems(config(`{name: ws, kind: websocket, url: "wss://chat.test/ws", inputs: {message: text}}`))).toMatch(/messageTemplate: is needed with inputs/);
  });
});

describe("plan variants per field", () => {
  it("lists the placements per multi-input target and expands each reply test once per placement", () => {
    const parsed = parseConfigText(config(HTTP));
    const plan = planTests(parsed);
    expect(plan.inputPlacements).toEqual({ app: ["context", "message", ALL_INPUTS] });
    const variants = inputVariants(plan.chatTests, (parsed.targets[0] as HttpTarget).inputs);
    expect(variants).toHaveLength(plan.chatTests.length * 3);
    expect(variants.slice(0, 3).map(test => [test.id, test.inputField])).toEqual([
      [`${plan.chatTests[0]!.id}@context`, "context"], [`${plan.chatTests[0]!.id}@message`, "message"], [`${plan.chatTests[0]!.id}@all`, ALL_INPUTS],
    ]);
    expect(inputVariants(plan.chatTests, undefined)).toEqual(plan.chatTests);
  });
  it("has no placements without inputs", () => {
    expect(planTests(parseConfigText(config(`{name: app, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: a}`))).inputPlacements).toBeUndefined();
  });
});
