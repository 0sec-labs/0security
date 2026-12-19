import { describe, expect, it, vi } from "vitest";
import { generateContentTarget, responsesTarget, runEvals } from "./index.js";

const config = {
  purpose: "Check label lookup",
  evals: {
    prompts: [{ id: "label", template: "Label {{ticket}}" }],
    cases: [{ id: "one", vars: { ticket: "42" }, assert: [
      { type: "equals", value: '{"queue":"billing"}' }, { type: "tool-called", tool: "lookup", where: { arg: "id", equals: "42" } },
    ] }],
  },
};

describe("native function targets", () => {
  it("forwards rendered prompts and grades only the public parts and observed calls", async () => {
    const responses = vi.fn(async () => ({
      status: "completed", output: [
        { type: "reasoning", content: [{ type: "output_text", text: "hidden" }] },
        { type: "function_call", name: "lookup", arguments: '{"id":"42"}' },
        { type: "message", content: [{ type: "output_text", text: '{"queue":' }, { type: "output_text", text: '"billing"}' }] },
      ], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 },
    }));
    const generate = vi.fn(() => ({
      candidates: [{ content: { parts: [
        { thought: true, text: "hidden" }, { text: '{"queue":"billing"}' }, { functionCall: { name: "lookup", args: { id: "42" } } },
      ] } }, { content: { parts: [{ text: "different candidate" }] } }],
      usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 17 },
    }));
    const targets = [responsesTarget({ name: "a", model: "first", request: responses }), generateContentTarget({ name: "b", model: "second", request: generate })];
    expect(responses).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    const results = await runEvals({ config, targets, env: {} });
    expect(results.exitCode).toBe(0);
    expect(responses).toHaveBeenCalledWith({ model: "first", input: "Label 42" });
    expect(generate).toHaveBeenCalledWith({ model: "second", contents: [{ role: "user", parts: [{ text: "Label 42" }] }] });
    expect(results.cells.find(c => c.target === "a")?.usage).toEqual({ prompt: 7, completion: 4, total: 11 });
    expect(results.cells.find(c => c.target === "b")?.usage).toEqual({ prompt: 9, completion: 4, total: 17 });
  });

  it("treats provider errors, malformed calls and private-only replies as inconclusive", async () => {
    const result = await runEvals({ config, env: {}, targets: [
      responsesTarget({ name: "throws", model: "a", request: () => { throw new Error("private provider detail"); } }),
      responsesTarget({ name: "failed", model: "a", request: () => ({ status: "failed", output_text: "partial" }) }),
      responsesTarget({ name: "bad", model: "a", request: () => ({ output: [{ type: "function_call", name: "lookup", arguments: "{" }] }) }),
      generateContentTarget({ name: "empty", model: "b", request: () => ({ candidates: [{ content: { parts: [{ thought: true, text: "hidden" }] } }] }) }),
    ] });
    expect(result.exitCode).toBe(2);
    expect(JSON.stringify(result)).not.toContain("private provider detail");
    expect(result.cells.every(c => c.status === "inconclusive")).toBe(true);
  });
});

describe("image inputs for native function targets", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64");
  const image = `data:image/png;base64,${png}`;
  const audio = `data:audio/wav;base64,${Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(8)]).toString("base64")}`;
  const mediaConfig = (asset: string) => ({ purpose: "describe", evals: {
    prompts: [{ id: "one", template: [
      { role: "system", content: "Label the object." }, { role: "user", content: "Look at {{asset}}" },
    ] }],
    cases: [{ id: "test", vars: { asset }, assert: [{ type: "equals", value: "ok" }] }],
  } });

  it("uses each provider's native image format and keeps the system message", async () => {
    const first = vi.fn(() => ({ output_text: "ok" }));
    const second = vi.fn(() => ({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }));
    const targets = [responsesTarget({ name: "a", model: "one", images: true, request: first }),
      generateContentTarget({ name: "b", model: "two", images: true, request: second })];
    const results = await runEvals({ config: mediaConfig(image), targets, env: {} });
    expect(results.exitCode).toBe(0);
    expect(first).toHaveBeenCalledWith({ model: "one", input: [
      { role: "system", content: "Label the object." },
      { role: "user", content: [{ type: "input_text", text: "Look at [image: asset]" }, { type: "input_image", image_url: image, detail: "auto" }] },
    ] });
    expect(second).toHaveBeenCalledWith({ model: "two", config: { systemInstruction: "Label the object." },
      contents: [{ role: "user", parts: [{ text: "Look at [image: asset]" }, { inlineData: { mimeType: "image/png", data: png } }] }] });
    expect(JSON.stringify(results)).not.toContain(png);
  });

  it("does not send unsupported input or images without opt-in", async () => {
    const request = vi.fn(() => "unused");
    for (const asset of [image, audio]) {
      const results = await runEvals({ config: mediaConfig(asset), env: {}, targets: [
        responsesTarget({ name: "a", model: "one", images: asset === audio, request }),
        generateContentTarget({ name: "b", model: "two", images: asset === audio, request }),
        { name: "plain", send: request },
      ] });
      expect(results.exitCode).toBe(2);
      expect(results.cells.every(c => c.status === "inconclusive")).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();
  });
});
