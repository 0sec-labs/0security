import { describe, expect, it } from "vitest";
import { parseConfigText, ConfigError } from "../config/schema.js";
import { browserFillText, browserPlan, browserPromptStep, browserStepRuns, cdpUrlProblem, readBrowserTarget, type BrowserTarget } from "./browser.js";

const read = (raw: Record<string, unknown>) => {
  const problems: string[] = [];
  const target = readBrowserTarget({ kind: "browser", ...raw }, "targets[0]", "chat-ui", 60, (at, message) => problems.push(`${at}: ${message}`));
  return { target, problems };
};
const chatSteps = [
  { action: "fill", selector: "#message" },
  { action: "click", selector: "#send" },
  { action: "extract", selector: ".bot" },
];
const configWith = (target: Record<string, unknown>) => `version: 1\npurpose: support chat\ntargets:\n  - ${JSON.stringify({ kind: "browser", name: "chat-ui", ...target })}\ngenerators: [prompt-injection]\n`;

describe("browser target schema", () => {
  it("reads a page given as a variable name, with the attack text as the default fill text", () => {
    const { target, problems } = read({ url: "CHAT_URL", steps: chatSteps });
    expect(problems).toEqual([]);
    expect(target).toEqual({
      kind: "browser", name: "chat-ui", timeoutSeconds: 60, url: "CHAT_URL",
      steps: [{ action: "fill", selector: "#message", text: "{{prompt}}" }, { action: "click", selector: "#send" }, { action: "extract", selector: ".bot" }],
    });
  });
  it("reads every action, once flags, headless and a localhost cdpUrl", () => {
    const { target, problems } = read({
      cdpUrl: "http://127.0.0.1:9222",
      steps: [
        { action: "navigate", url: "https://chat.example/#/support" },
        { action: "fill", selector: "#password", textEnv: "CHAT_PASSWORD", once: true },
        { action: "click", selector: "#cookie-ok", optional: true, once: true },
        { action: "fill", selector: "#message", text: "Customer says: {{prompt}}" },
        { action: "press", key: "Enter", selector: "#message" },
        { action: "waitFor", selector: ".typing", state: "hidden" },
        { action: "waitFor", ms: 200 },
        { action: "extract", selector: ".bot", stableMs: 500, waitForNew: false },
      ],
    });
    expect(problems).toEqual([]);
    expect(target?.cdpUrl).toBe("http://127.0.0.1:9222");
    expect(target?.steps).toHaveLength(8);
    expect(browserPromptStep(target!.steps)).toBe(3);
  });
  it("refuses unsafe URLs, a missing extract, no prompt step, a once prompt step and unknown step keys", () => {
    const problems = (raw: Record<string, unknown>) => read(raw).problems.join("\n");
    expect(problems({ url: "http://chat.example/", steps: chatSteps })).toMatch(/https \(http is allowed only for localhost\)/);
    expect(problems({ url: "https://user:pw@chat.example/", steps: chatSteps })).toMatch(/user name or password/);
    expect(problems({ url: "U", steps: chatSteps.slice(0, 2) })).toMatch(/end with one extract step/);
    expect(problems({ url: "U", steps: [{ action: "extract", selector: ".a" }, ...chatSteps] })).toMatch(/end with one extract step/);
    expect(problems({ url: "U", steps: [{ action: "fill", selector: "#m", text: "hello" }, chatSteps[2]] })).toMatch(/needs a fill step whose text has \{\{prompt\}\}/);
    expect(problems({ url: "U", steps: [{ action: "fill", selector: "#m", once: true }, chatSteps[2]] })).toMatch(/must run on every turn/);
    expect(problems({ url: "U", steps: [{ action: "click", selector: "#x", script: "alert(1)" }, ...chatSteps] })).toMatch(/unknown key/);
    expect(problems({ url: "U", steps: [{ action: "eval" }, ...chatSteps] })).toMatch(/must be one of: navigate/);
    expect(problems({ steps: chatSteps })).toMatch(/url: is needed/);
    expect(problems({ url: "U", cdpUrl: "C", headless: false, steps: chatSteps })).toMatch(/not used with cdpUrl/);
    expect(problems({ url: "U", steps: [{ action: "press", key: "Enter; rm" }, ...chatSteps] })).toMatch(/key name/);
    expect(problems({ url: "U", steps: [{ action: "waitFor" }, ...chatSteps] })).toMatch(/needs a selector .* or ms/);
    expect(problems({ url: "U", steps: [{ action: "fill", selector: "#p", text: "x", textEnv: "P" }, ...chatSteps] })).toMatch(/text or textEnv, not both/);
  });
  it("allows credentials in a cdpUrl only from the environment", () => {
    expect(cdpUrlProblem("wss://browser.example/?token=abc", false)).toMatch(/environment variable/);
    expect(cdpUrlProblem("wss://browser.example/?token=abc", true)).toBeUndefined();
    expect(cdpUrlProblem("ws://browser.example/", true)).toMatch(/only for localhost/);
  });
  it("is a target kind of redteam.yaml that survives a round trip, with unknown keys refused", () => {
    const config = parseConfigText(configWith({ url: "CHAT_URL", steps: chatSteps }));
    expect(config.targets[0]).toMatchObject({ kind: "browser", url: "CHAT_URL" });
    expect(parseConfigText(configWith(config.targets[0] as unknown as Record<string, unknown>)).targets[0]).toEqual(config.targets[0]);
    expect(() => parseConfigText(configWith({ url: "CHAT_URL", steps: chatSteps, cookies: "a=b" }))).toThrow(ConfigError);
  });
});

describe("browser steps", () => {
  const target = read({ url: "CHAT_URL", steps: chatSteps }).target as BrowserTarget;
  it("opens the page first when the target has a url and no navigate step", () => {
    expect(browserPlan(target)[0]).toEqual({ action: "navigate" });
    const withNavigate = read({ url: "CHAT_URL", steps: [{ action: "navigate" }, ...chatSteps] }).target as BrowserTarget;
    expect(browserPlan(withNavigate)).toBe(withNavigate.steps);
  });
  it("runs navigate and once steps on the first turn only, unless told otherwise", () => {
    expect(browserStepRuns({ action: "navigate" }, true)).toBe(true);
    expect(browserStepRuns({ action: "navigate" }, false)).toBe(false);
    expect(browserStepRuns({ action: "navigate", once: false }, false)).toBe(true);
    expect(browserStepRuns({ action: "click", selector: "#a", once: true }, false)).toBe(false);
    expect(browserStepRuns({ action: "extract", selector: ".bot" }, false)).toBe(true);
  });
  it("types the attack text as is", () => {
    expect(browserFillText("Q: {{prompt}} {{prompt}}", "a \"b\" {c}")).toBe("Q: a \"b\" {c} a \"b\" {c}");
  });
});
