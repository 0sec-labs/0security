import { describe, expect, it, vi } from "vitest";
import { offerInlineConnect, pickProvider, type ConnectPromptIo } from "./scan-connect-model.js";

function io(answers: { ask?: (string | undefined)[]; hidden?: (string | undefined)[]; connect?: boolean[]; canAsk?: boolean } = {}) {
  const lines: string[] = [];
  const asked = [...(answers.ask ?? [])];
  const hidden = [...(answers.hidden ?? [])];
  const results = [...(answers.connect ?? [])];
  const value: ConnectPromptIo & { lines: string[] } = {
    lines,
    canAsk: () => answers.canAsk ?? true,
    ask: vi.fn(async () => asked.shift()),
    askHidden: vi.fn(async () => hidden.shift()),
    err: line => { lines.push(line); },
    connect: vi.fn(async () => results.shift() ?? false),
  };
  return value;
}

describe("pickProvider", () => {
  it("takes a number, a provider id or a name, and Enter for the first", () => {
    expect(pickProvider("")).toBe("anthropic");
    expect(pickProvider("2")).toBe("openai");
    expect(pickProvider("OpenRouter")).toBe("openrouter");
    expect(pickProvider(" deepseek ")).toBe("deepseek");
    expect(pickProvider("9")).toBeUndefined();
    expect(pickProvider("bedrock")).toBeUndefined();
  });
});

describe("offerInlineConnect", () => {
  it("connects the chosen provider with the pasted key and says the scan starts", async () => {
    const t = io({ ask: ["2"], hidden: ["sk-test-key"], connect: [true] });
    expect(await offerInlineConnect({}, t)).toBe(true);
    expect(t.connect).toHaveBeenCalledWith("openai", "sk-test-key");
    expect(t.lines.join("\n")).toMatch(/Connected OpenAI\..*Starting the scan\./);
  });

  it("skips the menu when --provider names a provider that takes a key", async () => {
    const t = io({ hidden: ["sk-ant-x"], connect: [true] });
    expect(await offerInlineConnect({ provider: "anthropic" }, t)).toBe(true);
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.connect).toHaveBeenCalledWith("anthropic", "sk-ant-x");
  });

  it("asks nothing without a terminal, for a JSON report on stdout, or for a provider without an API key", async () => {
    for (const [options, canAsk] of [[{}, false], [{ jsonToStdout: true }, true], [{ provider: "bedrock" }, true]] as const) {
      const t = io({ canAsk });
      expect(await offerInlineConnect(options, t)).toBe(false);
      expect(t.ask).not.toHaveBeenCalled();
      expect(t.askHidden).not.toHaveBeenCalled();
    }
  });

  it("allows one retry for a refused key, then gives up", async () => {
    const t = io({ ask: ["1"], hidden: ["bad", "worse"], connect: [false, false] });
    expect(await offerInlineConnect({}, t)).toBe(false);
    expect(t.connect).toHaveBeenCalledTimes(2);
    const ok = io({ ask: ["1"], hidden: ["bad", "good"], connect: [false, true] });
    expect(await offerInlineConnect({}, ok)).toBe(true);
  });

  it("stops on cancel, an empty key or an unknown provider", async () => {
    expect(await offerInlineConnect({}, io({ ask: [undefined] }))).toBe(false);
    expect(await offerInlineConnect({}, io({ ask: ["1"], hidden: [""] }))).toBe(false);
    const unknown = io({ ask: ["mistral"] });
    expect(await offerInlineConnect({}, unknown)).toBe(false);
    expect(unknown.lines.join("\n")).toMatch(/"mistral" is not one of the listed providers/);
  });
});
