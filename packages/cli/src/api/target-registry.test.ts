import { describe, expect, it } from "vitest";
import { createTargetRegistry, loadConfig, type SharedChatTarget } from "./index.js";

const entry = (): SharedChatTarget => ({ kind: "chat", endpointEnv: "SUPPORT_ENDPOINT", modelEnv: "CHAT_MODEL", timeoutSeconds: 12 });
const ref = "support@1.2.0";

describe("local target registry", () => {
  it("pins versions and returns ordinary config targets without resolving any credentials", () => {
    const registry = createTargetRegistry({ [ref]: entry(), "support@2": { ...entry(), modelEnv: "NEW_MODEL" } });
    const target = registry.resolve(ref, { apiKeyEnv: "LOCAL_KEY", timeoutSeconds: 9 });
    expect(loadConfig({ purpose: "Support", targets: [target] }).targets[0]).toMatchObject({ ...entry(), name: ref, apiKeyEnv: "LOCAL_KEY", timeoutSeconds: 9 });
    expect(registry.resolve("support@2").modelEnv).toBe("NEW_MODEL");
    expect(() => registry.resolve("support")).toThrow(/version/);
    expect(() => createTargetRegistry({ "support@latest": entry() })).toThrow(/pinned/);
  });

  it("isolates snapshots across projects, overrides and returned objects", () => {
    const original = entry();
    const one = createTargetRegistry({ [ref]: original });
    original.modelEnv = "OTHER_MODEL";
    const two = createTargetRegistry({ [ref]: original });
    const result = one.resolve(ref, { endpointEnv: "ALT_URL", apiKeyEnv: "LOCAL_KEY" });
    result.modelEnv = "MUTATED";
    expect(one.resolve(ref)).toEqual({ name: ref, ...entry() });
    expect(two.resolve(ref).modelEnv).toBe("OTHER_MODEL");
    expect(JSON.stringify(one)).toBe("{}");
  });

  it("rejects shared keys, literal credentials, unapproved overrides and malformed metadata", () => {
    const registry = createTargetRegistry({ [ref]: entry() });
    const literal = "sk-example-never-print";
    const unwanted = { ...entry(), apiKeyEnv: "KEY" };
    expect(() => createTargetRegistry({ [ref]: unwanted })).toThrow(/local/);
    expect(() => createTargetRegistry({ [ref]: { ...entry(), endpointEnv: "https:\/\/example.org" } })).toThrow(/variable/);
    expect(() => registry.resolve(ref, { apiKeyEnv: literal })).toThrow(/^apiKeyEnv must be an uppercase environment variable name\.$/);
    expect(() => registry.resolve(ref, { timeoutSeconds: 0 })).toThrow(/timeout/);
    for (const key of ["apiKey", "kind", "headers", "command", "name", "toJSON"]) {
      expect(() => registry.resolve(ref, { [key]: literal })).toThrow(/Unsupported/);
    }
  });
});
