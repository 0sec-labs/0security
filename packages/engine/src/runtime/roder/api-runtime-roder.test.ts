import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiRuntime, isApiRuntime } from "../api-runtime.js";
import { createNativeApiRuntime, runtimeFromPrivateWorkerBinding } from "../native-api.js";
import { PiAiRuntime } from "../pi/runtime.js";
import { RoderRuntime } from "./runtime.js";

const origRuntimeEnv = process.env["ZERO_RUNTIME"];
const origTraceEnv = process.env["ZERO_RUNTIME_TRACE"];

afterEach(() => {
  if (origRuntimeEnv === undefined) delete process.env["ZERO_RUNTIME"];
  else process.env["ZERO_RUNTIME"] = origRuntimeEnv;
  if (origTraceEnv === undefined) delete process.env["ZERO_RUNTIME_TRACE"];
  else process.env["ZERO_RUNTIME_TRACE"] = origTraceEnv;
});

const baseConfig = {
  type: "api" as const,
  timeout: 5_000,
  provider: "openrouter" as const,
  apiKey: "sk-or-factory-0123456789",
  model: "z-ai/glm-5.3-flash",
  env: { ZERO_SUPPRESS_PROVIDER_STARTUP_LOG: "1" },
};

describe("ApiRuntime opt-in ZERO_RUNTIME=roder integration", () => {
  it("keeps default PiAiRuntime for unset/auto/pi/pi-ai/legacy", () => {
    delete process.env["ZERO_RUNTIME"];
    for (const value of [undefined, "auto", "pi", "pi-ai", "legacy"]) {
      const rt = createNativeApiRuntime({
        ...baseConfig,
        env: { ...baseConfig.env, ...(value ? { ZERO_RUNTIME: value } : {}) },
      });
      expect(rt.exportPrivateWorkerBinding().runtimeKind).toBe("pi-ai");
    }
  });

  it("constructs RoderRuntime ONLY when ZERO_RUNTIME=roder and round-trips worker bindings", async () => {
    delete process.env["ZERO_RUNTIME"];
    const roderRt = createNativeApiRuntime({
      ...baseConfig,
      env: { ...baseConfig.env, ZERO_RUNTIME: "roder" },
    });
    const piRt = createNativeApiRuntime(baseConfig);

    const roderBinding = roderRt.exportPrivateWorkerBinding();
    const piBinding = piRt.exportPrivateWorkerBinding();
    expect(roderBinding.runtimeKind).toBe("roder");
    expect(piBinding.runtimeKind).toBe("pi-ai");
    expect(roderRt.connectionIdentity()).toBe(piRt.connectionIdentity());

    const rehydratedRoder = runtimeFromPrivateWorkerBinding(JSON.parse(JSON.stringify(roderBinding)));
    expect(rehydratedRoder.exportPrivateWorkerBinding().runtimeKind).toBe("roder");
    expect(rehydratedRoder.connectionIdentity()).toBe(roderRt.connectionIdentity());
    expect(rehydratedRoder.resolvedModel()).toBe("z-ai/glm-5.3-flash");

    const forked = await roderRt.forkForSubagent(1_000);
    expect(forked.exportPrivateWorkerBinding().runtimeKind).toBe("roder");

    // Replacing selection via applyPrivateWorkerBinding switches underlying impl while keeping ApiRuntime identity.
    const sameFacade = piRt;
    sameFacade.applyPrivateWorkerBinding(roderBinding, { replaceSelection: true });
    expect(sameFacade.exportPrivateWorkerBinding().runtimeKind).toBe("roder");
  });

  it("recognizes ApiRuntime, PiAiRuntime, and RoderRuntime in isApiRuntime and honors ZERO_RUNTIME_TRACE", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      process.env["ZERO_RUNTIME_TRACE"] = "1";
      const apiRoder = new ApiRuntime({ ...baseConfig, env: { ...baseConfig.env, ZERO_RUNTIME: "roder" } });
      const rawPi = new PiAiRuntime(baseConfig);
      const rawRoder = new RoderRuntime(baseConfig);

      expect(isApiRuntime(apiRoder)).toBe(true);
      expect(isApiRuntime(rawPi)).toBe(true);
      expect(isApiRuntime(rawRoder)).toBe(true);
      expect(isApiRuntime({})).toBe(false);

      const traceLines = stderr.mock.calls.map((c) => String(c[0]));
      expect(traceLines.some((line) => line.includes("implementation=roder"))).toBe(true);
    } finally {
      stderr.mockRestore();
    }
  });
});
