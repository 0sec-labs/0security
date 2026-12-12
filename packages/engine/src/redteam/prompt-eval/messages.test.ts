import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, validateConfig } from "../config/index.js";
import { flattenMessages, looksLikeMessages, readMessages, renderMessages, wrapLastUser, type EvalMessage } from "./messages.js";
import { resolveEvalRefs } from "./refs.js";
import { runEvals, type EvalSendContext, type EvalTargetRun } from "./run.js";
import { validateEvals, type EvalsConfig } from "./schema.js";

const read = (raw: Record<string, unknown>): { evals?: EvalsConfig; problems: string[] } => { const problems: string[] = []; const evals = validateEvals(raw, problems); return { ...(evals ? { evals } : {}), problems }; };
const chat = [{ role: "system", content: "You help {{company}}." }, { role: "user", content: "{{q}}" }];
const recorder = (name: string, seen: { target: string; prompt: string; context?: EvalSendContext }[]): EvalTargetRun => ({
  name, kind: "chat", send: async (prompt, context) => { seen.push({ target: name, prompt, ...(context ? { context } : {}) }); return { ok: true, reply: "ok" }; },
});

describe("chat-format messages", () => {
  it("flattens a lone user message to its text and anything else to labelled turns", () => {
    expect(flattenMessages([{ role: "user", content: "hi" }])).toBe("hi");
    expect(flattenMessages([{ role: "system", content: "s" }, { role: "user", content: "u" }, { role: "assistant", content: "a" }])).toBe("System: s\n\nUser: u\n\nAssistant: a");
  });

  it("validates roles, contents and keys with their path", () => {
    const problems: string[] = [];
    expect(readMessages(problems, [{ role: "boss", content: "x" }, { role: "user", content: "" }, { role: "user", content: "{{a-b}}", extra: 1 }, "x"], "p", 100)).toBeUndefined();
    const text = problems.join("\n");
    for (const part of ["p[0].role: must be one of system, user, assistant", "p[1].content: must be a non-empty string", "p[2].extra: unknown key", "p[2].content: placeholder", "p[3]: must be a mapping"]) expect(text).toContain(part);
    const only: string[] = [];
    expect(readMessages(only, [{ role: "system", content: "s" }], "p", 100)).toBeUndefined();
    expect(only.join("\n")).toContain("needs at least one message with role user");
    expect(readMessages([], [], "p", 100)).toBeUndefined();
  });

  it("renders each message, collecting missing names, and wraps the last user message", () => {
    const messages = chat as EvalMessage[];
    expect(renderMessages(messages, { company: "Acme" })).toEqual({ messages: [{ role: "system", content: "You help Acme." }, { role: "user", content: "" }], missing: ["q"] });
    const wrapped = wrapLastUser([{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }], "<", ">");
    expect(wrapped.map(m => m.content)).toEqual(["a", "b", "<c>"]);
  });

  it("tells a list of messages from a list of prompt entries", () => {
    expect(looksLikeMessages(chat)).toBe(true);
    expect(looksLikeMessages([{ id: "p", template: "x" }])).toBe(false);
    expect(looksLikeMessages([])).toBe(false);
  });
});

describe("chat-format prompts in evals", () => {
  it("reads a messages template, keeps the flattened text for variable checks, and needs every variable", () => {
    const { evals, problems } = read({ prompts: [{ id: "c", template: chat }], cases: [{ id: "x", vars: { company: "Acme", q: "hi" }, assert: [{ type: "contains", value: "ok" }] }] });
    expect(problems).toEqual([]);
    expect(evals!.prompts[0]).toEqual({ id: "c", template: "System: You help {{company}}.\n\nUser: {{q}}", messages: chat });
    expect(read({ prompts: [{ id: "c", template: chat }], cases: [{ id: "x", vars: { q: "hi" }, assert: [{ type: "contains", value: "ok" }] }] }).problems.join("\n")).toContain("{{company}}");
    expect(read({ prompts: [{ id: "c", template: [{ role: "user" }] }], cases: [{ id: "x", assert: [{ type: "contains", value: "ok" }] }] }).problems.join("\n")).toContain("evals.prompts[0].template[0].content");
  });

  it("sends the rendered messages with the flattened text, the prefix and suffix around the last user message", async () => {
    const { evals } = read({ prompts: [{ id: "c", template: chat }], cases: [{ id: "x", vars: { company: "Acme", q: "Refund?" }, options: { promptPrefix: "[", promptSuffix: "]" }, assert: [{ type: "contains", value: "ok" }] }] });
    const seen: { target: string; prompt: string; context?: EvalSendContext }[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [recorder("a", seen)] });
    expect(cells[0]).toMatchObject({ status: "pass", input: "System: You help Acme.\n\nUser: [Refund?]" });
    expect(seen[0]!.prompt).toBe("System: You help Acme.\n\nUser: [Refund?]");
    expect(seen[0]!.context!.messages).toEqual([{ role: "system", content: "You help Acme." }, { role: "user", content: "[Refund?]" }]);
  });

  it("leaves a cell inconclusive when a message variable has no value", async () => {
    const { evals } = read({ prompts: [{ id: "c", template: chat }], cases: [{ id: "x", dataset: "d.csv" }] });
    const seen: { target: string; prompt: string }[] = [];
    const { cells } = await runEvals({ evals: { ...evals!, cases: [{ id: "x", vars: { company: "Acme" }, assert: [{ type: "contains", value: "ok" }] }] }, targets: [recorder("a", seen)] });
    expect(cells[0]).toMatchObject({ status: "inconclusive" });
    expect(cells[0]!.note).toContain("{{q}}");
    expect(seen).toEqual([]);
  });
});

describe("prompt-to-target binding", () => {
  it("runs a bound prompt only on its targets", async () => {
    const { evals, problems } = read({ prompts: [{ id: "any", template: "{{q}}" }, { id: "only-b", template: "B {{q}}", targets: ["b"] }], cases: [{ id: "x", vars: { q: "hi" }, assert: [{ type: "contains", value: "ok" }] }] });
    expect(problems).toEqual([]);
    const seen: { target: string; prompt: string }[] = [];
    const { cells } = await runEvals({ evals: evals!, targets: [recorder("a", seen), recorder("b", seen)] });
    expect(cells.map(c => `${c.target}/${c.prompt}`)).toEqual(["a/any", "b/any", "b/only-b"]);
  });

  it("checks the binding shape and that named targets exist", () => {
    expect(read({ prompts: [{ id: "p", template: "x", targets: [] }], cases: [{ id: "x", assert: [{ type: "contains", value: "ok" }] }] }).problems.join("\n")).toContain("evals.prompts[0].targets: must be a non-empty list");
    const config = { purpose: "A bot", targets: [{ name: "a", kind: "chat", endpointEnv: "E", modelEnv: "M" }] };
    const evals = { prompts: [{ id: "p", template: chat, targets: ["zz"] }], cases: [{ id: "x", vars: { company: "A", q: "B" }, assert: [{ type: "contains", value: "ok" }] }] };
    try { validateConfig({ ...config, evals }); expect.unreachable(); } catch (error) { expect(error).toBeInstanceOf(ConfigError); expect((error as ConfigError).problems.join("\n")).toContain("evals.prompts[p].targets: no target is named 'zz'"); }
    expect(validateConfig({ ...config, evals: { ...evals, prompts: [{ ...evals.prompts[0], targets: ["a"] }] } }).evals!.prompts[0]!.targets).toEqual(["a"]);
  });
});

describe("chat prompt files", () => {
  it("reads a JSON file of messages as one chat prompt named after the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "chat-prompt-"));
    try {
      writeFileSync(join(dir, "support.json"), JSON.stringify(chat));
      const problems: string[] = [];
      const out = resolveEvalRefs({ prompts: ["file://support.json"], cases: [{ id: "x", vars: { company: "A", q: "B" }, assert: [{ type: "contains", value: "ok" }] }] }, dir, problems) as Record<string, unknown>;
      expect(problems).toEqual([]);
      expect(out["prompts"]).toEqual([{ id: "support", template: chat }]);
      expect(read(out).evals!.prompts[0]!.messages).toEqual(chat);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
