import { describe, expect, it } from "vitest";
import { configHash, parseConfigText } from "./schema.js";
import { validateRedteamWebhooks } from "./webhooks.js";

const base = "purpose: A support bot.\ntargets:\n  - name: a\n    agent: node agent.js\n";

describe("webhooks in redteam.yaml", () => {
  it("is absent without the key", () => {
    expect(parseConfigText(base).webhooks).toBeUndefined();
  });

  it("reads entries and defaults to both run events", () => {
    const config = parseConfigText(`${base}webhooks:\n  - urlEnv: HOOK_URL\n    secretEnv: HOOK_SECRET\n  - urlEnv: B\n    secretEnv: C\n    events: [redteam.regression]\n    attempts: 2\n    timeoutSeconds: 5\n`);
    expect(config.webhooks).toEqual([
      { urlEnv: "HOOK_URL", secretEnv: "HOOK_SECRET", events: ["redteam.run_finished", "redteam.regression"] },
      { urlEnv: "B", secretEnv: "C", events: ["redteam.regression"], attempts: 2, timeoutSeconds: 5 },
    ]);
  });

  it("refuses literal URLs and secrets, unknown events and bad numbers", () => {
    const problems: string[] = [];
    expect(validateRedteamWebhooks([{ url: "https://x", secret: "s", urlEnv: "1BAD", events: ["finding.created", "nope"], attempts: 0 }], problems)).toBeUndefined();
    expect(problems.join("\n")).toMatch(/url: unknown key .*use urlEnv/);
    expect(problems.join("\n")).toMatch(/secret: unknown key .*use secretEnv/);
    expect(problems.join("\n")).toMatch(/urlEnv: must be an environment variable name/);
    expect(problems.join("\n")).toMatch(/secretEnv: must be an environment variable name/);
    expect(problems.join("\n")).toMatch(/finding\.created is not one of .*console/);
    expect(problems.join("\n")).toMatch(/nope is not one of/);
    expect(problems.join("\n")).toMatch(/attempts: must be a whole number from 1 to 8/);
    expect(() => parseConfigText(`${base}webhooks: {}\n`)).toThrow(/webhooks: must be a list/);
  });

  it("does not change the config hash: where results go is not how they are made", () => {
    expect(configHash(parseConfigText(`${base}webhooks:\n  - urlEnv: A\n    secretEnv: B\n`))).toBe(configHash(parseConfigText(base)));
  });
});
