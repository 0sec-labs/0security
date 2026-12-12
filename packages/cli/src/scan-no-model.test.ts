import { describe, expect, it, vi } from "vitest";
import { modelUsable, noModelMessage, type ModelCheckEngine } from "./scan-no-model.js";

const planProfiles = vi.hoisted(() => vi.fn());
const executionProfile = vi.hoisted(() => vi.fn(() => "local"));
vi.mock("./state/chatgpt-plan-store.js", () => ({ listChatGptPlanProfiles: planProfiles }));
vi.mock("./console-execution.js", () => ({ consoleExecutionProfile: executionProfile }));

const engine = (valid: boolean, seen?: { env?: Record<string, string>; model?: string | undefined; provider?: string | undefined }): ModelCheckEngine => ({
  diagnose: (env, model, provider) => { if (seen) { seen.env = env; seen.model = model; seen.provider = provider; } return { valid }; },
});

describe("noModelMessage", () => {
  it("is short and names the two ways in", () => {
    const text = noModelMessage({ codex: false });
    expect(text.split("\n")).toHaveLength(3);
    expect(text).toContain("No model is connected");
    expect(text).toContain("export ANTHROPIC_API_KEY=");
    expect(text).toContain("0security models connect");
    expect(text).toContain("Settings → Models");
    expect(text).not.toContain("codex login");
  });
  it("adds codex login only when the Codex CLI is installed", () => {
    const text = noModelMessage({ codex: true });
    expect(text.split("\n")).toHaveLength(4);
    expect(text).toContain("codex login");
  });
  it("names the provider that was asked for", () => {
    expect(noModelMessage({ codex: false, provider: "openai" })).toContain("No credential found for provider openai");
  });
  it("speaks of leads when the pre-pass found some, in the singular and the plural", () => {
    expect(noModelMessage({ codex: false, leads: 1 })).toContain("That is 1 pre-pass lead, not verified");
    expect(noModelMessage({ codex: false, leads: 3 })).toContain("Those are 3 pre-pass leads, not verified");
    expect(noModelMessage({ codex: false, leads: 0 })).toContain("No model is connected");
  });
});

describe("modelUsable", () => {
  it("is true when the engine says a model can be reached, false when it says none can", async () => {
    expect(await modelUsable({}, {}, engine(true))).toBe(true);
    expect(await modelUsable({}, {}, engine(false))).toBe(false);
  });
  it("passes the model and the provider that were asked for, and drops unset variables", async () => {
    const seen: { env?: Record<string, string>; model?: string | undefined; provider?: string | undefined } = {};
    await modelUsable({ provider: "openai", model: "gpt-5" }, { HOME: "/h", GONE: undefined }, engine(false, seen));
    expect(seen.model).toBe("gpt-5");
    expect(seen.provider).toBe("openai");
    expect(seen.env).toEqual({ HOME: "/h" });
  });
  it.each([
    { profile: "local", sharing: true, expected: true },
    { profile: "local", sharing: false, expected: false },
    { profile: "smolvm", sharing: true, expected: false },
  ])("checks saved ChatGPT Plan sharing only for local execution ($profile, $sharing)", async ({ profile, sharing, expected }) => {
    executionProfile.mockReturnValue(profile);
    planProfiles.mockReset().mockReturnValue([{ active: true, status: "connected", sharing }]);
    expect(await modelUsable({ provider: "chatgpt-plan" }, { HOME: "/fixture-home" })).toBe(expected);
    expect(await modelUsable({}, { HOME: "/fixture-home", ZERO_SELECTED_PROVIDER: "chatgpt-plan" })).toBe(expected);
    if (profile === "local") expect(planProfiles).toHaveBeenLastCalledWith("/fixture-home");
    else expect(planProfiles).not.toHaveBeenCalled();
  });

  it("counts a missing credential that the engine reports by throwing as no model", async () => {
    for (const message of ["RuntimeConfig.provider=openai has no configured credentials", "No provider credential found. Run `0security models connect`"]) {
      const missing: ModelCheckEngine = { diagnose: () => { throw new Error(message); } };
      expect(await modelUsable({ provider: "openai" }, {}, missing)).toBe(false);
    }
  });
  it("counts a check that cannot decide as usable, so the scan reports the real problem", async () => {
    const broken: ModelCheckEngine = { diagnose: () => { throw new Error("conflicting provider pin"); } };
    expect(await modelUsable({}, {}, broken)).toBe(true);
  });
});
