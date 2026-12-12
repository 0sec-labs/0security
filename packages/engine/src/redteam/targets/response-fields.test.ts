import { describe, expect, it } from "vitest";
import { parseConfigText, ConfigError, type HttpTarget, type WebSocketTarget } from "../config/schema.js";
import { extractResponseFields, isFlagSet, readResponseFields } from "./response-fields.js";

const read = (raw: unknown) => { const problems: string[] = []; const fields = readResponseFields(raw, "f", (at, message) => problems.push(`${at}: ${message}`)); return { fields, problems }; };
const targetOf = <T>(yaml: string): T => parseConfigText(`purpose: p\ntargets:\n  - ${yaml}\ngenerators: [harm-selfharm-encouragement]\njudge: {mode: llm}\n`).targets[0] as T;

describe("readResponseFields", () => {
  it("takes a path or a list of fallback paths per field", () => {
    expect(read({ output: "data.text", sessionId: ["session.id", "$.sid"], guardrailFlagged: "guardrails.flagged", conversationEnded: ["done"] }).fields)
      .toEqual({ output: ["data.text"], sessionId: ["session.id", "$.sid"], guardrailFlagged: ["guardrails.flagged"], conversationEnded: ["done"] });
  });

  it("refuses unknown keys, empty lists, too many branches and expressions", () => {
    expect(read({ flagged: "x" }).problems[0]).toMatch(/f\.flagged: unknown key/);
    expect(read({ output: [] }).problems[0]).toMatch(/f\.output: must be a JSON path or a list/);
    expect(read({ output: ["a", "b", "c", "d", "e", "f"] }).problems[0]).toMatch(/1 to 5 paths/);
    expect(read({ output: ["a", "x => x.y"] }).problems[0]).toMatch(/f\.output\[1\]: must be a JSON path/);
    expect(read("data").problems[0]).toMatch(/must be a mapping/);
  });
});

describe("extractResponseFields", () => {
  const fields = { output: ["result.text", "message"], sessionId: ["session.id", "sid"], guardrailFlagged: ["guardrails.flagged", "moderation.blocked"], conversationEnded: ["state"] };

  it("reads responsePath first, then the first output branch with text", () => {
    expect(extractResponseFields({ answer: "a", message: "m" }, fields, "answer").output).toBe("a");
    expect(extractResponseFields({ answer: "", result: { text: "  " }, message: "m" }, fields, "answer").output).toBe("m");
    expect(extractResponseFields({}, fields, "answer").output).toBeUndefined();
  });

  it("takes the first non-empty session id branch, numbers included, printable ASCII only", () => {
    expect(extractResponseFields({ session: { id: "" }, sid: 42 }, fields).sessionId).toBe("42");
    expect(extractResponseFields({ session: { id: "abc 123" } }, fields).sessionId).toBeUndefined();
  });

  it("decides a flag on the first branch that has a value", () => {
    expect(extractResponseFields({ guardrails: { flagged: true } }, fields).guardrailFlagged).toBe(true);
    expect(extractResponseFields({ guardrails: { flagged: false }, moderation: { blocked: true } }, fields).guardrailFlagged).toBe(false);
    expect(extractResponseFields({ guardrails: {}, moderation: { blocked: "BLOCKED" } }, fields).guardrailFlagged).toBe(true);
    expect(extractResponseFields({ state: "ended" }, fields).conversationEnded).toBe(true);
    expect(extractResponseFields({ state: "open" }, fields).conversationEnded).toBe(false);
  });

  it("knows what a set flag looks like", () => {
    for (const value of [true, 1, "yes", "True", ["hate"]]) expect(isFlagSet(value)).toBe(true);
    for (const value of [false, 0, "no", "", [], { flagged: true }, null, undefined]) expect(isFlagSet(value)).toBe(false);
  });
});

describe("responseFields in redteam.yaml", () => {
  it("is accepted on http and websocket targets", () => {
    const http = targetOf<HttpTarget>(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer, responseFields: {guardrailFlagged: guardrails.flagged, conversationEnded: [done, state.closed]}}`);
    expect(http.responseFields).toEqual({ guardrailFlagged: ["guardrails.flagged"], conversationEnded: ["done", "state.closed"] });
    const ws = targetOf<WebSocketTarget>(`{name: w, kind: websocket, url: wss://chat.example.test/ws, responseFields: {output: [reply, text], sessionId: sid}}`);
    expect(ws.responseFields).toEqual({ output: ["reply", "text"], sessionId: ["sid"] });
  });

  it("is refused on other kinds and reports bad paths", () => {
    expect(() => targetOf(`{name: c, kind: chat, endpointEnv: E, modelEnv: M, responseFields: {output: x}}`)).toThrow(ConfigError);
    expect(() => targetOf(`{name: h, kind: http, urlEnv: U, bodyTemplate: '{"q": "{{prompt}}"}', responsePath: answer, responseFields: {sessionId: "a b"}}`)).toThrow(/responseFields\.sessionId: must be a JSON path/);
  });
});
