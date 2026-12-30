import { afterEach, expect, it, vi } from "vitest";
import { checkLocal, localDoctorMain } from "./local-doctor.js";
import { managedPresent, setupLiteLLM, verifyLiteLLM } from "./managed-litellm.js";

vi.mock("./managed-litellm.js", () => ({
  version: "1.113.2", managedPresent: vi.fn(), setupLiteLLM: vi.fn(), verifyLiteLLM: vi.fn(),
}));
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); });

it("local setup provisions LiteLLM by default with no provider option", async () => {
  vi.stubEnv("ZERO_OFFLINE", "1");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(setupLiteLLM).mockResolvedValue({ ok: true, state: "ready", next: "", name: "LiteLLM", version: "1.113.2" });
  expect(await localDoctorMain(["--local", "--setup", "--json"])).toBe(0);
  expect(setupLiteLLM).toHaveBeenCalledExactlyOnceWith(true);
});

it("inventory and mixed options never install or start Python", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await localDoctorMain(["--offline", "--json"])).toBe(0);
  for (const flag of ["--guide", "--gateway", "--offline", "--direct"]) {
    expect(await localDoctorMain(["--local", "--setup", flag, "--json"])).toBe(2);
  }
  expect(setupLiteLLM).not.toHaveBeenCalled();
  expect(verifyLiteLLM).not.toHaveBeenCalled();
});

const base = "http://127.0.0.1:1234/v1";
it("missing managed environment returns actionable instructions without silently switching", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(managedPresent).mockReturnValue(false);
  expect(await localDoctorMain(["--local", "--endpoint", base, "--verify", "demo", "--json"])).toBe(1);
  expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({ ok: false, checks: [], next: expect.stringContaining("--setup") });
  expect(setupLiteLLM).not.toHaveBeenCalled();
});

it("checks catalog membership and never retries a failed managed request directly", async () => {
  const read = vi.fn(async () => ({ status: 200, data: { data: [{ id: "demo" }, { id: "demo:cloud" }] } }));
  vi.mocked(verifyLiteLLM).mockRejectedValue(new Error("private cause"));
  for (const model of ["not-listed", "demo:cloud", "demo"]) {
    const check = await checkLocal(base, model, read, true);
    expect(check.state).toBe(model === "not-listed" ? "missing" : "failed");
    expect(JSON.stringify(check)).not.toContain("private cause");
  }
  expect(verifyLiteLLM).toHaveBeenCalledExactlyOnceWith(base, "demo");
  expect(read.mock.calls).toEqual(Array(3).fill([base + "/models"]));
});

it.each([401, 403, 422])("preserves a managed HTTP %i instead of blaming setup", async status => {
  const read = vi.fn(async () => ({ status: 200, data: { data: [{ id: "demo" }] } }));
  vi.mocked(verifyLiteLLM).mockResolvedValue({ status, data: null });
  expect(await checkLocal(base, "demo", read, true)).toMatchObject({ status, state: status === 422 ? "failed" : "auth" });
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(["runtime", "deadline"])("separates managed %s errors", async reason => {
  vi.mocked(verifyLiteLLM).mockRejectedValue(new Error(reason));
  const read = async () => ({ status: 200, data: { data: [{ id: "demo" }] } });
  expect((await checkLocal(base, "demo", read, true)).state).toBe(reason === "runtime" ? "runtime" : "timeout");
});

it("reports an unexpected setup failure without leaking details or calling it a usage error", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(setupLiteLLM).mockRejectedValue(new Error("private-path"));
  expect(await localDoctorMain(["--local", "--setup", "--json"])).toBe(1);
  expect(log.mock.calls[0]![0]).not.toContain("private-path");
});
