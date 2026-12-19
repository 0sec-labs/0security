import { describe, expect, it } from "vitest";
import { type ChatTarget } from "@0/engine";
import { cacheIdentity } from "../redteam-evals-exec.js";

describe("chat generation cache identity", () => {
  it("separates sampling, stop and reasoning choices and keeps the unconfigured identity stable", () => {
    const target: ChatTarget = { kind: "chat", name: "chat", modelEnv: "MODEL", endpointEnv: "ENDPOINT", timeoutSeconds: 30 };
    const env = { MODEL: "fixture", ENDPOINT: "https://example.invalid/v1" };
    const key = (params?: ChatTarget["params"]) => cacheIdentity({ ...target, ...(params ? { params } : {}) }, env);
    const baseline = key();
    expect(baseline).toBe(cacheIdentity(target, env));
    const settings = [key({ temperature: 0 }), key({ temperature: 1 }), key({ reasoning_effort: "low" }), key({ stop: "END" }), key({ stop: ["END", "DONE"] })];
    expect(new Set([baseline, ...settings]).size).toBe(6);
    expect(settings.join()).not.toContain("END");
  });
});
